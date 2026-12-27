import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, pathExists, writeFileAtomic } from '../fs-utils.js';
import { assertLoginIdle, sameHome } from './idle-login.js';
import { accountDir, getAccount, listAccounts, updateAccount } from './store.js';
import { refreshCodexToken } from './codex-oauth.js';
import { assertRefreshTokenUnspent, renewLogin, tokenFingerprint } from './renewals.js';
import { validateCodexCredentialPayload } from './provider-contracts.js';
import { assertAgentStopped, listAgentProcesses, matchingAgentProcesses } from './processes.js';
import { sameAccountIdentity, withUniqueAccountIdentity } from './identity.js';
import {
  assertManagedCredentialIdentity, assertSameCredentialIdentity, backupCredential, bindCredentialIdentity,
  credentialBytes, credentialChangedError, credentialDirectory, equalBytes, identityMismatchError, replaceCredential,
  withCredentialTransaction
} from './credential-safety.js';

export const CODEX_PROVIDER = 'codex';

// Multi-account Codex is multi-directory Codex. The CLI keeps its identity in
// `auth.json` under whatever CODEX_HOME points at, so giving each account its
// own home lets every subscription stay signed in at once - no swapping, no
// re-login, and no risk of one switch interrupting another session's token
// refresh.
export function codexHome(accountId, options = {}) {
  return credentialDirectory(path.join(accountDir(accountId, options), 'codex-home'));
}

export function defaultCodexHome(options = {}) {
  return options.defaultCodexHome || process.env.CODEX_HOME || path.join(options.home || os.homedir(), '.codex');
}

export function codexAuthPath(home) {
  return path.join(home, 'auth.json');
}

// `codex` refuses to start when CODEX_HOME names a directory that does not
// exist - it will not create one - so the directory has to be in place before
// any process is launched against it, including the login itself.
export async function ensureCodexHome(accountId, options = {}) {
  const home = codexHome(accountId, options);
  await ensureDir(home);
  return home;
}

// Let the CLI finish in a disposable home. A failed/duplicate sign-in must not
// replace an existing managed login before we have checked its identity.
export async function withCodexLoginHome(accountId, operation, options = {}) {
  const dir = accountDir(accountId, options);
  await ensureDir(dir);
  const home = await fs.mkdtemp(path.join(dir, 'codex-login-'));
  try {
    return await operation(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

// The environment a spawned `codex` process needs to act as this account.
export function codexEnv(accountId, options = {}) {
  return { CODEX_HOME: codexHome(accountId, options) };
}

export async function readCodexAuth(home) {
  return (await readCodexSnapshot(home)).auth;
}

async function readCodexSnapshot(home) {
  const file = codexAuthPath(home);
  const bytes = await credentialBytes(file);
  if (bytes === null) return { bytes, auth: null };
  let raw;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Could not parse the Codex credential JSON. The original file was left unchanged.');
  }
  validateCodexCredentialPayload(raw);
  return { bytes, raw, auth: { path: file, ...codexCredentialAuth(raw) } };
}

function codexCredentialAuth(raw) {
  const tokens = raw.tokens || {};
  const auth = {
    apiKey: raw.OPENAI_API_KEY || raw.openai_api_key,
    accessToken: tokens.access_token || tokens.accessToken,
    refreshToken: tokens.refresh_token || tokens.refreshToken,
    idToken: tokens.id_token || tokens.idToken,
    accountId: tokens.account_id || tokens.accountId,
    lastRefresh: raw.last_refresh || raw.lastRefresh,
    claims: decodeJwtClaims(tokens.id_token || tokens.idToken)
  };
  if (!auth.apiKey) {
    const accessClaims = decodeJwtClaims(auth.accessToken);
    const ids = [auth.accountId, auth.claims?.accountId, accessClaims?.accountId].filter(Boolean);
    if (new Set(ids).size > 1) throw identityMismatchError();
    if (auth.claims?.sub && accessClaims?.sub && auth.claims.sub !== accessClaims.sub) throw identityMismatchError();
  }
  return auth;
}

export async function isSignedIn(accountId, options = {}) {
  const auth = await readCodexAuth(codexHome(accountId, options));
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, auth, options);
  return Boolean(auth?.accessToken || auth?.apiKey);
}

// Copy an existing login into an account home. Used for "I already ran
// `codex login`, adopt that" rather than making the user sign in again.
export async function importCodexAuth(accountId, sourceHome, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => importCodexAuthUnlocked(accountId, sourceHome, options), options);
}

async function importCodexAuthUnlocked(accountId, sourceHome, options) {
  const source = codexAuthPath(sourceHome);
  if (!(await pathExists(source))) {
    throw new Error(`No Codex login found at ${source}. Run \`codex login\` first, or pick another directory.`);
  }
  const snapshot = await readCodexSnapshot(sourceHome);
  const sourceAuth = snapshot.auth;
  if (!sourceAuth?.accessToken && !sourceAuth?.apiKey) {
    throw new Error(`The Codex credential at ${source} has no usable login.`);
  }
  return withUniqueAccountIdentity(accountId, CODEX_PROVIDER, sourceAuth, async () => {
    await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, sourceAuth, options);
    await assertRefreshTokenUnspent(accountId, sourceAuth.refreshToken, options);
    const target = codexHome(accountId, options);
    await ensureDir(target);
    await replaceCredential(codexAuthPath(target), snapshot.bytes, options);
    const imported = await recordCodexAccountIdentity(accountId, options);
    // A login copied from the default home is still in use there. One from a
    // sign-in's temporary home never was.
    if (await sameHome(sourceHome, defaultCodexHome(options))) {
      await updateAccount(accountId, { lastSeenActiveAt: new Date().toISOString() }, options);
    }
    return imported;
  }, options);
}

// Sixty seconds of slack, matching the Claude path: a token that lapses while
// the request is in flight is indistinguishable from one already dead.
const EXPIRY_SKEW_MS = 60 * 1000;

// How long before a Codex access token expires to renew it proactively during a
// usage check. OpenAI does not publish a fixed refresh-token lifetime, so this
// is based on the access token's own JWT expiry rather than an assumed login
// lifetime. The active account remains owned by the official Codex process.
export const CODEX_PROACTIVE_REFRESH_MS = 3 * 24 * 60 * 60 * 1000;

// Read the expiry out of an access token. It is a JWT whose payload carries a
// standard `exp` in seconds; we decode, never verify, since this only decides
// whether to refresh.
export function codexAccessTokenExpiry(accessToken) {
  const part = String(accessToken || '').split('.')[1];
  if (!part) return undefined;
  try {
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const exp = JSON.parse(json).exp;
    return Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

// Is this account the one the live Codex is using right now?
//
// It matters because that account's refresh token is also sitting in the default
// home, where the real Codex CLI will rotate it on its own next use. If Context
// Bridge refreshed it too, one of the two would present an already-used token
// and the server would revoke the pair. So the active account is left alone; the
// live tooling keeps it fresh, and only genuinely idle accounts are renewed here.
export async function isActiveCodexAccount(accountId, options = {}) {
  const live = await readCodexAuth(defaultCodexHome(options));
  if (!live?.refreshToken && !live?.accessToken && !live?.apiKey) return false;
  const auth = await readCodexAuth(codexHome(accountId, options));
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, auth, options);
  return sameCodexIdentity(live, auth);
}

// Copy the credential owned by the live Codex process back into Turntrail's
// managed snapshot. This does not refresh anything: it only preserves token
// rotations Codex has already completed, so a later switch does not reinstall
// an older refresh token.
export async function syncActiveCodexAccount(accountId, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, async () => {
    const live = await readCodexSnapshot(defaultCodexHome(options));
    const managed = await readCodexSnapshot(codexHome(accountId, options));
    await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, managed.auth, options);
    if (!sameCodexIdentity(live.auth, managed.auth)) return false;
    await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, live.auth, options);
    await replaceCredential(codexAuthPath(codexHome(accountId, options)), live.bytes, options, managed.bytes);
    await bindCredentialIdentity(accountId, CODEX_PROVIDER, live.auth, options);
    await updateAccount(accountId, { lastSeenActiveAt: new Date().toISOString() }, options);
    return true;
  }, options);
}

// Access and refresh tokens both rotate. Prefer identifiers that survive those
// rotations, and use token equality only for older credentials that carry no
// stable identity fields.
function sameCodexIdentity(left, right) {
  return sameAccountIdentity(CODEX_PROVIDER, left, right);
}

// Merge refreshed tokens back into an account's stored auth.json, preserving the
// on-disk shape Codex expects and everything we are not replacing.
export async function writeCodexTokens(home, tokens, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => writeCodexTokensUnlocked(home, tokens, options), options);
}

async function writeCodexTokensUnlocked(home, tokens, options) {
  const file = codexAuthPath(home);
  const snapshot = options.credentialSnapshot || await readCodexSnapshot(home);
  const current = snapshot.raw || {};
  const merged = {
    ...current,
    tokens: {
      ...(current.tokens || {}),
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      ...(tokens.idToken ? { id_token: tokens.idToken } : {})
    },
    last_refresh: new Date().toISOString()
  };
  validateCodexCredentialPayload(merged);
  const incoming = codexCredentialAuth(merged);
  assertSameCredentialIdentity(CODEX_PROVIDER, snapshot.auth, incoming);
  if (options.managedAccountId) await assertManagedCredentialIdentity(options.managedAccountId, CODEX_PROVIDER, incoming, options);
  const contents = Buffer.from(`${JSON.stringify(merged, null, 2)}\n`);
  // Preserve a successful rotation even if a native client changes the login
  // during the request and the compare-before-write refuses to install it.
  await backupCredential(file, options, contents);
  await replaceCredential(file, contents, options, snapshot.bytes);
  const installed = await readCodexAuth(home);
  assertSameCredentialIdentity(CODEX_PROVIDER, incoming, installed);
  return installed;
}

// A usable access token for an account, renewed if it has expired.
//
// Mirrors ensureClaudeAccessToken so the panel can show quota for every
// subscription, not just the active one - the whole point of listing them. The
// one difference is the guard above: the account the live Codex owns is never
// refreshed here, because the two refreshing the same rotating token would
// revoke it. That account stays fresh through normal Codex use instead.
export async function ensureCodexAccessToken(accountId, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => ensureCodexAccessTokenUnlocked(accountId, options), options);
}

async function ensureCodexAccessTokenUnlocked(accountId, options) {
  const home = codexHome(accountId, options);
  const auth = await readCodexAuth(home);
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, auth, options);
  if (!auth?.accessToken) return auth;

  const expiresAt = codexAccessTokenExpiry(auth.accessToken);
  const skew = Number.isFinite(options.refreshSkewMs) ? options.refreshSkewMs : EXPIRY_SKEW_MS;
  const fresh = !Number.isFinite(expiresAt) || expiresAt - skew > Date.now();
  if ((fresh && !options.forceRefresh) || options.offline) return auth;
  if (!auth.refreshToken) {
    if (Number.isFinite(expiresAt) && expiresAt - EXPIRY_SKEW_MS <= Date.now()) {
      const error = new Error('This Codex login has expired and has no refresh token. Sign in again.');
      error.code = 'AUTH_EXPIRED';
      throw error;
    }
    return auth;
  }

  // Refreshing the live account would race Codex for its rotating token.
  if (!options.allowActiveRefresh && (await isActiveCodexAccount(accountId, options))) return auth;

  const renewed = await renewLogin(accountId, {
    provider: CODEX_PROVIDER,
    seen: auth,
    read: () => readCodexAuth(home),
    renew: async (current, renewalOptions) => {
      const snapshot = await readCodexSnapshot(home);
      await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, snapshot.auth, options);
      if (snapshot.auth?.refreshToken !== current.refreshToken) throw credentialChangedError();
      // A write-back guard does not serialize refresh grants: a client holding
      // this login could spend the token before ours reaches its file.
      await assertLoginIdle(CODEX_PROVIDER, accountId, {
        defaultHome: defaultCodexHome(options),
        managedHome: (id) => codexHome(id, options),
        activeId: (accounts) => activeCodexAccountId(accounts, options)
      }, options);
      if (!equalBytes(await credentialBytes(codexAuthPath(home)), snapshot.bytes)) throw credentialChangedError();
      await backupCredential(codexAuthPath(home), options, snapshot.bytes);
      const tokens = await refreshCodexToken(current.refreshToken, renewalOptions);
      const updated = await writeCodexTokens(home, tokens, { ...options, credentialSnapshot: snapshot, managedAccountId: accountId });
      const lastRefreshedAt = new Date().toISOString();
      await bindCredentialIdentity(accountId, CODEX_PROVIDER, updated, options);
      await updateAccount(accountId, identityPatch(updated, { lastRefreshedAt }), options);
      return updated;
    }
  }, options);
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, renewed, options);
  assertSameCredentialIdentity(CODEX_PROVIDER, auth, renewed);
  return renewed;
}

// Point the *official* Codex CLI and VS Code extension at this account by
// writing its credential into the default home. This is the one operation that
// is machine-global rather than per-session: the official tooling reads only
// the default directory, so making an account "default" is the only way to
// reach it. The previous credential is kept beside it so the swap is reversible.
export async function activateCodexAccount(accountId, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => activateCodexAccountUnlocked(accountId, options), options);
}

async function activateCodexAccountUnlocked(accountId, options) {
  if (!(await pathExists(codexAuthPath(codexHome(accountId, options))))) {
    throw new Error(`Account "${accountId}" is not signed in yet.`);
  }
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, await readCodexAuth(codexHome(accountId, options)), options);

  const target = defaultCodexHome(options);
  await ensureDir(target);
  const targetAuth = codexAuthPath(target);

  const accounts = await listAccounts({ ...options, provider: CODEX_PROVIDER });
  const liveSnapshot = await readCodexSnapshot(target);
  const outgoing = await activeCodexAccountId(accounts, options);
  const alreadyActive = outgoing === accountId;
  await assertAgentStopped(CODEX_PROVIDER, { ...options, allowGuarded: true });
  if (!equalBytes(await credentialBytes(targetAuth), liveSnapshot.bytes)) throw credentialChangedError();

  // Capture whatever the live Codex has been refreshing back into its own
  // account's snapshot before we overwrite it. Without this, every token Codex
  // rotated while the account was active is lost the moment you switch away,
  // and switching back later installs a stale credential - which is exactly the
  // failure that made a just-switched account come up expired.
  if (await pathExists(targetAuth)) {
    if (outgoing && outgoing !== accountId) {
      await assertManagedCredentialIdentity(outgoing, CODEX_PROVIDER, liveSnapshot.auth, options);
      const saved = await readCodexSnapshot(codexHome(outgoing, options));
      await assertManagedCredentialIdentity(outgoing, CODEX_PROVIDER, saved.auth, options);
      if (!sameCodexIdentity(liveSnapshot.auth, saved.auth)) throw identityMismatchError();
      await replaceCredential(codexAuthPath(codexHome(outgoing, options)), liveSnapshot.bytes, options, saved.bytes);
      await updateAccount(outgoing, { lastSeenActiveAt: new Date().toISOString() }, options);
    }
  }

  // Verify the incoming login before installing it. Even an inactive login may
  // be held by a session from before it was replaced, so a renewal still blocks
  // on any client that could hold it.
  let incoming = await readCodexAuth(codexHome(accountId, options));
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, incoming, options);
  const incomingExpiry = codexAccessTokenExpiry(incoming?.accessToken);
  const canVerifyOauth = Boolean(
    incoming?.accessToken && incoming?.refreshToken && Number.isFinite(incomingExpiry)
  );
  let verifiedBytes;
  // A guarded client may retain this login in memory. Validate a fresh access
  // token without spending the refresh token it could also own. Renewal needs
  // proof that no client holds it; a write-back guard is not a lock.
  if (!options.offline && canVerifyOauth && incomingExpiry - EXPIRY_SKEW_MS > Date.now() &&
      matchingAgentProcesses(CODEX_PROVIDER, await listAgentProcesses(options)).length > 0) {
    const snapshot = await readCodexSnapshot(codexHome(accountId, options));
    await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, snapshot.auth, options);
    const { fetchCodexUsage } = await import('./quota.js');
    try {
      await fetchCodexUsage(snapshot.auth, { ...options, includeResetCreditDetails: false });
      verifiedBytes = snapshot.bytes;
    } catch (error) {
      // A rejected access token may still be renewable. The renewal below
      // reports PROVIDER_RUNNING so the UI can offer an explicit stop action.
      if (error.code !== 'AUTH_REJECTED') throw error;
    }
  }
  incoming = await ensureCodexAccessToken(accountId, {
    ...options,
    // A JWT can remain locally unexpired after OpenAI has revoked its login.
    // Rotating an inactive account's refresh token proves the saved session is
    // still accepted before it replaces the live Codex credential.
    forceRefresh: canVerifyOauth && !verifiedBytes,
    // Reapplying an account after signing in again is safe only after the
    // process guard above confirms Codex has stopped owning this token.
    allowActiveRefresh: alreadyActive
  });
  if (!incoming?.accessToken && !incoming?.apiKey) throw new Error(`Account "${accountId}" is not signed in yet.`);
  const expiresAt = codexAccessTokenExpiry(incoming.accessToken);
  if (incoming.accessToken && Number.isFinite(expiresAt) && expiresAt - EXPIRY_SKEW_MS <= Date.now()) {
    throw new Error(`Account "${accountId}" has expired and cannot be renewed. Sign in again.`);
  }

  await assertAgentStopped(CODEX_PROVIDER, { ...options, allowGuarded: true });
  if (!equalBytes(await credentialBytes(targetAuth), liveSnapshot.bytes)) throw credentialChangedError();
  const incomingSnapshot = await readCodexSnapshot(codexHome(accountId, options));
  if (verifiedBytes && !equalBytes(incomingSnapshot.bytes, verifiedBytes)) throw credentialChangedError();
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, incomingSnapshot.auth, options);
  assertSameCredentialIdentity(CODEX_PROVIDER, incoming, incomingSnapshot.auth);
  let backup;
  if (liveSnapshot.bytes !== null) {
    backup = path.join(target, 'auth.turntrail-backup.json');
    await replaceCredential(backup, liveSnapshot.bytes, options);
  }
  await replaceCredential(targetAuth, incomingSnapshot.bytes, options, liveSnapshot.bytes);
  await bindCredentialIdentity(accountId, CODEX_PROVIDER, incomingSnapshot.auth, options);
  await updateAccount(accountId, { lastUsedAt: new Date().toISOString() }, options);
  return { target: targetAuth, backup, alreadyActive };
}

export async function purgeActiveCodexAccount(accountId, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => purgeActiveCodexAccountUnlocked(accountId, options), options);
}

async function purgeActiveCodexAccountUnlocked(accountId, options) {
  const file = codexAuthPath(defaultCodexHome(options));
  const snapshot = await readCodexSnapshot(defaultCodexHome(options));
  if (!(await isActiveCodexAccount(accountId, options))) return false;
  await assertAgentStopped(CODEX_PROVIDER, options);
  await backupCredential(file, options, snapshot.bytes);
  if (!equalBytes(await credentialBytes(file), snapshot.bytes)) throw credentialChangedError();
  await fs.rm(file, { force: true });
  return true;
}

// When this login was last renewed and when its access token lapses, for the
// card. Only the access token carries an expiry: the refresh token is opaque
// and OpenAI publishes no lifetime for it, so none is claimed here.
export async function codexLoginTimeline(accountId, options = {}) {
  let auth = await readCodexAuth(codexHome(accountId, options));
  if (!auth?.accessToken || !auth.refreshToken || auth.apiKey) return undefined;
  // Codex renews the account it is using in its own home; the managed copy
  // catches up only when Turntrail syncs it, so read the live one for that.
  const live = await readCodexAuth(defaultCodexHome(options)).catch(() => null);
  if (live?.accessToken && live.refreshToken && sameCodexIdentity(live, auth)) auth = live;
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);
  const expiresAt = codexAccessTokenExpiry(auth.accessToken);
  return {
    renewedAt: iso(Date.parse(auth.lastRefresh || '')),
    expiresAt: iso(expiresAt),
    // The earliest a usage read or maintenance here renews an idle account.
    renewsAfter: iso(expiresAt - CODEX_PROACTIVE_REFRESH_MS)
  };
}

// Hand this account's login to another machine.
//
// A refresh token is single-use, so one login cannot stay in use on two
// machines: whichever renews first strands the other, and the stranded copy's
// next renewal can make OpenAI end the login everywhere. So this moves rather
// than copies. It renews first when no Codex client could race it, which proves
// the login still works and gives the other machine the longest window, writes
// the result to `destination`, then deletes the managed copy so nothing here -
// a usage read, maintenance, a switch, a Turntrail terminal - can renew it
// again. A backup is kept like every other replaced credential. Signing in
// again, or bringing the login back with "Paste an existing login", clears the
// moved marker.
export async function moveCodexLogin(accountId, destination, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => moveCodexLoginUnlocked(accountId, destination, options), options);
}

async function moveCodexLoginUnlocked(accountId, destination, options) {
  const account = await getAccount(accountId, options);
  if (!account || account.provider !== CODEX_PROVIDER) throw new Error('Choose an existing Codex account to move.');
  const home = codexHome(accountId, options);
  const file = codexAuthPath(home);
  const before = await readCodexSnapshot(home);
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, before.auth, options);
  if (!before.auth?.accessToken && !before.auth?.apiKey) throw new Error('This account has no saved login to move.');
  if (before.auth.apiKey) {
    throw new Error('An API-key login has no refresh token, so it can be copied to another machine as it is. Nothing was moved.');
  }
  if (!before.auth.refreshToken) throw new Error('This login has no refresh token, so it cannot be renewed on another machine. Sign in there instead.');
  if (path.resolve(destination) === path.resolve(file)) throw new Error('Choose a location outside the account folder.');
  if (await isActiveCodexAccount(accountId, options)) {
    throw new Error('Codex on this machine is signed in as this account and would keep renewing it. Switch Codex to another account first. Nothing was moved.');
  }

  let renewed = false;
  if (!options.offline && matchingAgentProcesses(CODEX_PROVIDER, await listAgentProcesses(options)).length === 0) {
    await ensureCodexAccessToken(accountId, { ...options, forceRefresh: true });
    renewed = true;
  }

  const snapshot = await readCodexSnapshot(home);
  await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, snapshot.auth, options);
  assertSameCredentialIdentity(CODEX_PROVIDER, before.auth, snapshot.auth);
  await backupCredential(file, options, snapshot.bytes);
  await writeFileAtomic(destination, snapshot.bytes, { mode: 0o600 });
  if (!equalBytes(await fs.readFile(destination), snapshot.bytes)) {
    throw new Error('The saved file did not match the login. Nothing was moved; delete the partial file and try again.');
  }
  if (!equalBytes(await credentialBytes(file), snapshot.bytes)) {
    await fs.rm(destination, { force: true });
    throw credentialChangedError();
  }
  await fs.rm(file, { force: true });
  const movedAt = new Date().toISOString();
  await updateAccount(accountId, { movedAt }, options);
  const expiresAt = codexAccessTokenExpiry(snapshot.auth.accessToken);
  return {
    destination,
    movedAt,
    renewed,
    fingerprint: tokenFingerprint(snapshot.auth.refreshToken),
    expiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : undefined
  };
}

// auth.json is a live credential. Write it 0600 so activating an account does
// not quietly widen its permissions; on Windows the mode is ignored, which is
// why this is best-effort rather than load-bearing.
// Adopt a login copied from another machine.
//
// The official docs list this as the way to authenticate a host that cannot run
// any of the interactive flows: sign in somewhere with a browser, then bring
// the credential across. Validation is strict about the shape but says exactly
// what is wrong, because the usual mistakes - pasting the wrong file, pasting a
// fragment, pasting a bare token - are all indistinguishable from "it failed".
export function parseCodexAuthText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Paste the contents of an auth.json file.');

  let value;
  try {
    value = JSON.parse(trimmed);
  } catch (error) {
    const hint = /^[A-Za-z0-9._-]+$/.test(trimmed)
      ? ' That looks like a bare token: use the access-token option instead, or paste the whole auth.json file.'
      : '';
    throw new Error(`That is not valid JSON.${hint}`);
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('An auth.json holds a JSON object.');
  }

  const tokens = value.tokens || {};
  const hasOauth = typeof (tokens.access_token || tokens.accessToken) === 'string';
  const hasApiKey = typeof (value.OPENAI_API_KEY || value.openai_api_key) === 'string';
  if (!hasOauth && !hasApiKey) {
    throw new Error('This is JSON, but not a Codex auth.json: it has no tokens.access_token and no OPENAI_API_KEY.');
  }
  return value;
}

export async function importCodexAuthText(accountId, text, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => importCodexAuthTextUnlocked(accountId, text, options), options);
}

async function importCodexAuthTextUnlocked(accountId, text, options) {
  const value = parseCodexAuthText(text);
  validateCodexCredentialPayload(value);
  const incoming = codexCredentialAuth(value);
  return withUniqueAccountIdentity(accountId, CODEX_PROVIDER, incoming, async () => {
    await assertManagedCredentialIdentity(accountId, CODEX_PROVIDER, incoming, options);
    await assertRefreshTokenUnspent(accountId, incoming.refreshToken, options);
    const home = await ensureCodexHome(accountId, options);
    await replaceCredential(codexAuthPath(home), `${JSON.stringify(value, null, 2)}\n`, options, options.expectedCredentialBytes);
    return recordCodexAccountIdentity(accountId, options);
  }, options);
}

// After a login completes, read back who signed in so the panel can label the
// subscription without asking. Returns null when no credential was written,
// which is how a cancelled or failed login is detected.
export async function refreshCodexAccountIdentity(accountId, options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => refreshCodexAccountIdentityUnlocked(accountId, options), options);
}

async function refreshCodexAccountIdentityUnlocked(accountId, options) {
  const auth = await readCodexAuth(codexHome(accountId, options));
  if (!auth?.accessToken && !auth?.apiKey) return null;
  return withUniqueAccountIdentity(accountId, CODEX_PROVIDER, auth,
    () => recordCodexAccountIdentity(accountId, options), options);
}

async function recordCodexAccountIdentity(accountId, options) {
  const auth = await readCodexAuth(codexHome(accountId, options));
  if (!auth?.accessToken && !auth?.apiKey) return null;
  await bindCredentialIdentity(accountId, CODEX_PROVIDER, auth, options);
  const signedInAt = new Date().toISOString();
  await updateAccount(
    accountId,
    // A login brought back after a move makes the account usable here again.
    { ...identityPatch(auth, { signedInAt }), movedAt: undefined },
    options
  );
  return auth;
}

function identityPatch(auth, timestamps = {}) {
  const patch = { ...timestamps };
  if (auth?.claims?.email) patch.email = auth.claims.email;
  if (auth?.claims?.plan) {
    patch.plan = auth.claims.plan;
    patch.planUpdatedAt = timestamps.signedInAt || timestamps.lastRefreshedAt || new Date().toISOString();
  }
  return patch;
}

// Which registered account the official Codex CLI and VS Code extension are
// currently using. They read only the default home, so "active" means "the
// credential sitting in that directory matches this account's".
//
// Prefer the provider account id because both access and refresh tokens rotate.
// Older auth files without a stable identity still fall back to token equality.
export async function activeCodexAccountId(accounts, options = {}) {
  const current = await readCodexAuth(defaultCodexHome(options));
  if (!current) return undefined;

  for (const account of accounts) {
    let auth;
    try {
      auth = await readCodexAuth(codexHome(account.id, options));
      await assertManagedCredentialIdentity(account.id, CODEX_PROVIDER, auth, options);
    } catch (error) {
      if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') continue;
      throw error;
    }
    if (sameCodexIdentity(current, auth)) return account.id;
  }
  return undefined;
}

// Put back whatever `activateCodexAccount` displaced.
export async function restoreCodexBackup(options = {}) {
  return withCredentialTransaction(CODEX_PROVIDER, () => restoreCodexBackupUnlocked(options), options);
}

async function restoreCodexBackupUnlocked(options) {
  const target = defaultCodexHome(options);
  const canonical = path.join(target, 'auth.turntrail-backup.json');
  const legacy = path.join(target, 'auth.context-bridge-backup.json');
  const backup = (await pathExists(canonical)) ? canonical : (await pathExists(legacy)) ? legacy : undefined;
  if (!backup) throw new Error('No Turntrail backup to restore.');
  const saved = await readCodexSnapshot(path.dirname(backup));
  const bytes = await credentialBytes(backup);
  let raw;
  try { raw = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('The Codex backup is not valid JSON. Nothing was restored.'); }
  validateCodexCredentialPayload(raw);
  codexCredentialAuth(raw);
  await assertAgentStopped(CODEX_PROVIDER, { ...options, allowGuarded: true });
  await replaceCredential(codexAuthPath(target), bytes, options, saved.bytes);
  // An undo is a switch too: idle accounts are judged by when the live login
  // last changed (see idle-login.js). Without this record they stay blocked, so
  // failing to work out whose login it is does not fail the undo.
  const restoredId = await activeCodexAccountId(await listAccounts({ ...options, provider: CODEX_PROVIDER }), options).catch(() => undefined);
  if (restoredId) await updateAccount(restoredId, { lastUsedAt: new Date().toISOString() }, options);
  return { restored: codexAuthPath(target) };
}

// The id_token is a JWT. We read its payload purely to label the account in the
// UI and local consistency checks, not proof of server authorization. Decoding
// this payload does not verify its signature or establish that a login is valid.
export function decodeJwtClaims(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return undefined;
  try {
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const payload = JSON.parse(json);
    const auth = payload['https://api.openai.com/auth'] || {};
    return {
      sub: payload.sub,
      email: payload.email || payload.preferred_username,
      plan: auth.chatgpt_plan_type || auth.chatgptPlanType,
      accountId: auth.chatgpt_account_id || auth.chatgptAccountId
    };
  } catch {
    return undefined;
  }
}
