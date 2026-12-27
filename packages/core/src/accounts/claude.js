import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, pathExists, readJson } from '../fs-utils.js';
import { assertLoginIdle, sameHome } from './idle-login.js';
import { accountDir, listAccounts, updateAccount } from './store.js';
import { fetchClaudeProfile, refreshClaudeToken } from './claude-oauth.js';
import { isProviderContractError, validateClaudeCredentialPayload } from './provider-contracts.js';
import { assertAgentStopped } from './processes.js';
import { carryClaudeRetention } from './claude-settings.js';
import { assertRefreshTokenUnspent, isRefreshTokenSpent, renewLogin } from './renewals.js';
import { withUniqueAccountIdentity } from './identity.js';
import { claudeKeychainItem, isKeychainItem } from './claude-keychain.js';
import {
  assertManagedCredentialIdentity, assertSameCredentialIdentity, backupCredential, bindCredentialIdentity,
  credentialBackupsRoot, credentialBytes, credentialChangedError, credentialDirectory, equalBytes, removeCredential,
  replaceCredential, withCredentialTransaction
} from './credential-safety.js';

export const CLAUDE_PROVIDER = 'claude';
export const CLAUDE_PROACTIVE_REFRESH_MS = 4 * 60 * 60 * 1000;

// Same mechanism as Codex, different environment variable. Claude Code keeps
// its whole world - credential, config, project history - under
// CLAUDE_CONFIG_DIR, so one directory per account keeps every subscription
// signed in at once.
export function claudeHome(accountId, options = {}) {
  return credentialDirectory(path.join(accountDir(accountId, options), 'claude-home'));
}

export function defaultClaudeHome(options = {}) {
  return (
    options.defaultClaudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(options.home || os.homedir(), '.claude')
  );
}

export function claudeCredentialsPath(home) {
  return path.join(home, '.credentials.json');
}

// Where the login for `home` is kept. Everywhere but macOS that is the file.
// On macOS Claude Code keeps the stock home's login in the Keychain, and reads
// the file only when there is no Keychain item, so the item is the live login
// whenever it exists. With neither, a new login goes where Claude Code would
// put it. Turntrail's own account homes are always files.
export async function claudeCredentialLocation(home, options = {}) {
  return (await locateClaudeCredential(home, options)).file;
}

// The location and what it holds, from one read: on macOS every Keychain read
// starts a `security` process, so callers carry these bytes along rather than
// read the item again.
async function locateClaudeCredential(home, options) {
  const file = claudeCredentialsPath(home);
  const item = liveClaudeKeychainItem(home, options);
  if (!item) return { file, bytes: await credentialBytes(file) };
  const itemBytes = await item.read();
  if (itemBytes !== null) return { file: item, bytes: itemBytes };
  const fileBytes = await credentialBytes(file);
  return fileBytes === null ? { file: item, bytes: null } : { file, bytes: fileBytes };
}

// Only the real user's stock `~/.claude` has a known Keychain item. A
// CLAUDE_CONFIG_DIR, or a HOME pointed elsewhere (as the tests and the editor
// integration harness do), keeps the file. `options.claudeKeychain` supplies a
// stand-in item for tests, or `false` turns the Keychain off.
function liveClaudeKeychainItem(home, options) {
  if (options.claudeKeychain === false) return undefined;
  if ((options.platform || process.platform) !== 'darwin') return undefined;
  const resolved = path.resolve(home);
  if (resolved !== path.resolve(defaultClaudeHome(options))) return undefined;
  if (options.claudeKeychain && typeof options.claudeKeychain === 'object') return claudeKeychainItem(options.claudeKeychain);
  if (options.defaultClaudeHome || process.env.CLAUDE_CONFIG_DIR) return undefined;
  if (resolved !== path.join(os.userInfo().homedir, '.claude')) return undefined;
  return claudeKeychainItem(options);
}

// Claude Code stores its Keychain item as compact JSON, which `security` then
// hands back as plain text. Files keep Turntrail's indented form.
function storedCredentialBytes(location, credential) {
  return isKeychainItem(location)
    ? Buffer.from(JSON.stringify(credential))
    : Buffer.from(`${JSON.stringify(credential, null, 2)}\n`);
}

function storedLoginBytes(location, bytes) {
  if (!isKeychainItem(location)) return bytes;
  return storedCredentialBytes(location, JSON.parse(Buffer.from(bytes).toString('utf8')));
}

// Claude's config file is laid out asymmetrically, and getting this wrong means
// writing identity into a file nothing reads. With CLAUDE_CONFIG_DIR set, the
// config lives *inside* that directory. With the stock `~/.claude` home it sits
// beside it, at `~/.claude.json`. Verified on disk rather than assumed.
export function claudeConfigPath(home, options = {}) {
  const configured = options.defaultClaudeHome || process.env.CLAUDE_CONFIG_DIR;
  const stockHome = path.join(options.home || os.homedir(), '.claude');
  if (!configured && path.resolve(home) === path.resolve(stockHome)) {
    return path.join(options.home || os.homedir(), '.claude.json');
  }
  return path.join(home, '.claude.json');
}

export async function ensureClaudeHome(accountId, options = {}) {
  const home = claudeHome(accountId, options);
  await ensureDir(home);
  // Every launch as this account goes through here, and Claude reads its
  // settings from this directory alone. Carrying the user's chat retention in
  // keeps those chats from being swept after the 30-day default. It is a
  // protection, never a precondition, so a failure here blocks nothing.
  try {
    await carryClaudeRetention(accountId, options);
  } catch {
    // Retention is reported in the Accounts panel; the launch goes ahead.
  }
  return home;
}

// The environment a spawned `claude` needs to act as this account.
export function claudeEnv(accountId, options = {}) {
  return { CLAUDE_CONFIG_DIR: claudeHome(accountId, options) };
}

// Identity and credential live in two different files, so both are read. The
// credential alone cannot say who signed in: unlike Codex there is no JWT to
// decode, and the email is only ever recorded in the config.
export async function readClaudeAuth(home, options = {}) {
  if (liveClaudeKeychainItem(home, options)) return readClaudeKeychainAuth(home, options);
  const state = await readClaudeCredentialState(home, options);
  if (state.kind === 'missing') return null;
  const profile = await readClaudeProfile(home, options);
  if (!equalBytes(await credentialBytes(state.file), state.bytes)) throw credentialChangedError();
  return claudeAuthFromState(state, profile);
}

// The same consistency check, turned around. Reading the Keychain again would
// start a second `security` process on every read of the active account, so
// the config, a plain file, is read on both sides of the one Keychain read: a
// switch that rewrote it in between stops the read the same way.
async function readClaudeKeychainAuth(home, options) {
  const configFile = claudeConfigPath(home, options);
  const configBefore = await readConfigBytes(configFile);
  const state = await readClaudeCredentialState(home, options);
  if (state.kind === 'missing') return null;
  const configAfter = await readConfigBytes(configFile);
  if (!equalBytes(configAfter, configBefore)) throw credentialChangedError();
  return claudeAuthFromState(state, profileFromConfigBytes(configAfter));
}

// As readClaudeProfile: a config that is missing, unreadable or half-written
// means no profile, never an unreadable account.
async function readConfigBytes(file) {
  try { return await fs.readFile(file); } catch { return null; }
}

function profileFromConfigBytes(bytes) {
  if (bytes === null) return undefined;
  try { return JSON.parse(bytes.toString('utf8'))?.oauthAccount; } catch { return undefined; }
}

function claudeAuthFromState(state, profile) {
  const { file, raw } = state;
  const oauth = raw.claudeAiOauth || {};
  assertSameCredentialIdentity(CLAUDE_PROVIDER, { organizationUuid: raw.organizationUuid },
    { organizationUuid: profile?.organizationUuid });
  return {
    path: String(file),
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken,
    expiresAt: oauth.expiresAt,
    scopes: oauth.scopes,
    subscriptionType: oauth.subscriptionType,
    rateLimitTier: oauth.rateLimitTier,
    organizationUuid: raw.organizationUuid || profile?.organizationUuid,
    email: profile?.emailAddress,
    plan: claudePlan(oauth, profile),
    profile
  };
}

// Claude has shipped failure modes that leave the OAuth object present but its
// token strings blank. That state is repairable, unlike malformed JSON: no
// process can authenticate with it, and retaining it only forces another login.
async function readClaudeCredentialState(home, options = {}) {
  const { file, bytes } = await locateClaudeCredential(home, options);
  if (bytes === null) return { kind: 'missing', file, bytes };

  let raw;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Could not parse the Claude credential JSON. The original file was left unchanged.');
  }

  if (isBlankClaudeCredential(raw)) return { kind: 'blank', file, raw, bytes };
  validateClaudeCredentialPayload(raw);
  return { kind: raw.claudeAiOauth?.accessToken ? 'usable' : 'blank', file, raw, bytes };
}

async function claudeSnapshot(home, options, replacement = false) {
  // A separately validated replacement must also be able to repair malformed
  // old credential bytes. Preserve them without interpreting their identity.
  let state;
  if (replacement) {
    state = await locateClaudeCredential(home, options);
  } else {
    state = await readClaudeCredentialState(home, options);
  }
  const configFile = claudeConfigPath(home, options);
  const configBytes = await credentialBytes(configFile);
  const config = configBytes === null ? {} : parseClaudeConfig(configBytes);
  const snapshot = { ...state, configFile, configBytes, config,
    auth: replacement || state.kind === 'missing' ? null : claudeAuthFromState(state, config.oauthAccount) };
  await assertClaudeSnapshot(snapshot);
  return snapshot;
}

async function assertClaudeSnapshot(snapshot) {
  if (!equalBytes(await credentialBytes(snapshot.file), snapshot.bytes) ||
      !equalBytes(await credentialBytes(snapshot.configFile), snapshot.configBytes)) throw credentialChangedError();
}

function isBlankClaudeCredential(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.claudeAiOauth === undefined) return true;
  const oauth = raw.claudeAiOauth;
  return Boolean(
    oauth &&
      typeof oauth === 'object' &&
      !Array.isArray(oauth) &&
      !String(oauth.accessToken || '').trim() &&
      !String(oauth.refreshToken || '').trim()
  );
}

// The `oauthAccount` block Claude Code writes into its config: who is signed in,
// which organization, and on what plan.
export async function readClaudeProfile(home, options = {}) {
  const file = claudeConfigPath(home, options);
  if (!(await pathExists(file))) return undefined;
  try {
    const config = await readJson(file);
    return config?.oauthAccount;
  } catch {
    // A corrupt or half-written config must not make an account unreadable -
    // the credential is what actually matters.
    return undefined;
  }
}

function claudePlan(oauth, profile) {
  if (typeof oauth?.subscriptionType === 'string') return oauth.subscriptionType;
  const organizationType = profile?.organizationType;
  // `claude_pro` / `claude_max` name the plan with a redundant prefix.
  if (typeof organizationType === 'string') return organizationType.replace(/^claude[_-]/, '');
  return undefined;
}

export async function isClaudeSignedIn(accountId, options = {}) {
  const auth = await readClaudeAuth(claudeHome(accountId, options), options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
  return Boolean(auth?.accessToken);
}

// Adopt the login already sitting in the stock config directory.
export async function importClaudeAuth(accountId, sourceHome, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => importClaudeAuthUnlocked(accountId, sourceHome, options), options);
}

async function importClaudeAuthUnlocked(accountId, sourceHome, options) {
  const snapshot = await claudeSnapshot(sourceHome, options);
  const source = snapshot.file;
  if (snapshot.bytes === null) {
    throw new Error(`No Claude login found ${isKeychainItem(source) ? 'in' : 'at'} ${source}. Run \`claude\` and sign in first, or pick another directory.`);
  }
  const sourceAuth = snapshot.auth;
  if (!sourceAuth?.accessToken) throw new Error(`The Claude credential ${isKeychainItem(source) ? 'in' : 'at'} ${source} has no usable login.`);

  return withUniqueAccountIdentity(accountId, CLAUDE_PROVIDER, sourceAuth, async () => {
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, sourceAuth, options);
    await assertRefreshTokenUnspent(accountId, sourceAuth.refreshToken, options);
    const target = await ensureClaudeHome(accountId, options);
    await replaceClaudeLogin(await claudeSnapshot(target, options), snapshot.bytes, sourceAuth.profile, options);
    const imported = await recordClaudeAccountIdentity(accountId, options);
    // A login copied from the default home is still in use there. One from a
    // sign-in's temporary home never was.
    if (await sameHome(sourceHome, defaultClaudeHome(options))) {
      await updateAccount(accountId, { lastSeenActiveAt: new Date().toISOString() }, options);
    }
    return imported;
  }, options);
}

// Point the official Claude Code CLI and extension at this account.
//
// Two files, because Claude splits credential from identity: the token decides
// what works, the config decides which email the UI shows. Writing only the
// first leaves Claude Code displaying the previous account. Both are backed up
// before being replaced, and the config is patched at the `oauthAccount` key
// rather than overwritten - the rest of that file is project history and caches
// that have nothing to do with which account is in use.
export async function activateClaudeAccount(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => activateClaudeAccountUnlocked(accountId, options), options);
}

async function activateClaudeAccountUnlocked(accountId, options) {
  const source = claudeCredentialsPath(claudeHome(accountId, options));
  if (!(await pathExists(source))) {
    throw new Error(`Account "${accountId}" is not signed in yet.`);
  }

  const target = defaultClaudeHome(options);
  await ensureDir(target);
  const liveSnapshot = await claudeSnapshot(target, options);
  const targetCredentials = String(liveSnapshot.file);
  const selected = await readClaudeAuth(claudeHome(accountId, options), options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, selected, options);

  let outgoing;
  if (liveSnapshot.bytes !== null) {
    const accounts = await listAccounts({ ...options, provider: CLAUDE_PROVIDER });
    outgoing = await activeClaudeAccountId(accounts, options);
  }

  if (outgoing === accountId) {
    await assertClaudeSnapshot(liveSnapshot);
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, liveSnapshot.auth, options);
    await updateAccount(accountId, { lastUsedAt: new Date().toISOString() }, options);
    return { target: targetCredentials, alreadyActive: true };
  }
  await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: true });
  await assertClaudeSnapshot(liveSnapshot);
  const config = claudeConfigPath(target, options);

  // The official client refreshes the active credential in place. Capture that
  // live state before replacing it, otherwise switching away strands a stale
  // refresh token in the managed account.
  if (outgoing) {
    const saved = await claudeSnapshot(claudeHome(outgoing, options), options);
    await assertManagedCredentialIdentity(outgoing, CLAUDE_PROVIDER, saved.auth, options);
    await assertManagedCredentialIdentity(outgoing, CLAUDE_PROVIDER, liveSnapshot.auth, options);
    assertSameCredentialIdentity(CLAUDE_PROVIDER, saved.auth, liveSnapshot.auth);
    if (!(await liveLoginSpent(outgoing, liveSnapshot.auth, options))) {
      await replaceCredential(saved.file, liveSnapshot.bytes, options, saved.bytes);
    }
    if (liveSnapshot.auth?.profile) await writeClaudeProfile(saved.configFile, liveSnapshot.auth.profile, options);
    await updateAccount(outgoing, { lastSeenActiveAt: new Date().toISOString() }, options);
  }

  // Renew before touching the live home. If the incoming credential cannot be
  // renewed, leave the currently active account intact and ask for sign-in.
  const incoming = await ensureClaudeAccessToken(accountId, { ...options, allowActiveRefresh: true });
  if (!incoming?.accessToken) throw new Error(`Account "${accountId}" is not signed in yet.`);
  const expiresAt = Number(incoming.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt - EXPIRY_SKEW_MS <= Date.now()) {
    throw new Error(`Account "${accountId}" has expired and cannot be renewed. Sign in again.`);
  }
  await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: true });
  await assertClaudeSnapshot(liveSnapshot);
  const incomingSnapshot = await claudeSnapshot(claudeHome(accountId, options), options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, incomingSnapshot.auth, options);
  assertSameCredentialIdentity(CLAUDE_PROVIDER, incoming, incomingSnapshot.auth);
  const profile = incomingSnapshot.auth?.profile;

  let backup;
  if (liveSnapshot.bytes !== null) {
    backup = claudeCredentialsBackupPath(target);
    await replaceCredential(backup, liveSnapshot.bytes, options);
  }

  let configBackup;
  if (profile || liveSnapshot.config.oauthAccount) {
    if (liveSnapshot.configBytes !== null) {
      configBackup = claudeConfigBackupPath(config);
      await replaceCredential(configBackup, liveSnapshot.configBytes, options);
    }
  }
  await assertClaudeSnapshot(liveSnapshot);
  await replaceClaudeLogin(liveSnapshot, incomingSnapshot.bytes, profile, options);
  await bindCredentialIdentity(accountId, CLAUDE_PROVIDER, incomingSnapshot.auth, options);

  await updateAccount(accountId, { lastUsedAt: new Date().toISOString() }, options);
  return { target: targetCredentials, backup, configBackup };
}

export async function purgeActiveClaudeAccount(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => purgeActiveClaudeAccountUnlocked(accountId, options), options);
}

async function purgeActiveClaudeAccountUnlocked(accountId, options) {
  const snapshot = await claudeSnapshot(defaultClaudeHome(options), options);
  if (!(await isActiveClaudeAccount(accountId, options))) return false;
  await assertAgentStopped(CLAUDE_PROVIDER, options);
  const target = defaultClaudeHome(options);
  const configPath = claudeConfigPath(target, options);
  const config = snapshot.configBytes === null ? undefined : snapshot.config;
  if (config) delete config.oauthAccount;
  await backupCredential(snapshot.file, options, snapshot.bytes);
  await assertClaudeSnapshot(snapshot);
  // Claude Code falls back to the file once no Keychain item is left, and
  // earlier Turntrail versions wrote that file on every macOS switch. Left
  // behind, it would sign Claude Code straight back in, perhaps as another
  // account. It goes first, backed up like the item, so that a failure part
  // way leaves Claude Code on the login being deleted rather than an older one.
  if (isKeychainItem(snapshot.file)) await removeCredential(claudeCredentialsPath(target), options);
  await removeCredential(snapshot.file, options, snapshot.bytes);
  if (config) await replaceCredential(configPath, `${JSON.stringify(config, null, 2)}\n`, options, snapshot.configBytes);
  return true;
}

export async function restoreClaudeBackup(options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => restoreClaudeBackupUnlocked(options), options);
}

async function restoreClaudeBackupUnlocked(options) {
  const target = defaultClaudeHome(options);
  const snapshot = await claudeSnapshot(target, options);
  const backup = await firstExistingPath([
    claudeCredentialsBackupPath(target),
    legacyClaudeCredentialsBackupPath(target)
  ]);
  if (!backup) throw new Error('No Turntrail backup to restore.');
  const bytes = await credentialBytes(backup);
  let credential;
  try { credential = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('The Claude backup is not valid JSON. Nothing was restored.'); }
  validateClaudeCredentialPayload(credential);

  const config = claudeConfigPath(target, options);
  const configBackup = await firstExistingPath([
    claudeConfigBackupPath(config),
    legacyClaudeConfigBackupPath(config)
  ]);
  const configBytes = configBackup ? await credentialBytes(configBackup) : null;
  if (configBytes !== null) {
    const profile = parseClaudeConfig(configBytes).oauthAccount;
    assertSameCredentialIdentity(CLAUDE_PROVIDER, { organizationUuid: credential.organizationUuid },
      { organizationUuid: profile?.organizationUuid });
  }
  await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: true });
  await assertClaudeSnapshot(snapshot);
  // Restore only the identity, never an old copy of unrelated project settings.
  await replaceClaudeLogin(snapshot, bytes, configBytes === null ? undefined : parseClaudeConfig(configBytes).oauthAccount, options);

  // An undo is a switch too: idle accounts are judged by when the live login
  // last changed (see idle-login.js). Without this record they stay blocked, so
  // failing to work out whose login it is does not fail the undo.
  const restoredId = await activeClaudeAccountId(await listAccounts({ ...options, provider: CLAUDE_PROVIDER }), options).catch(() => undefined);
  if (restoredId) await updateAccount(restoredId, { lastUsedAt: new Date().toISOString() }, options);
  return { restored: String(snapshot.file) };
}

function claudeCredentialsBackupPath(home) {
  return path.join(home, '.credentials.turntrail-backup.json');
}

function claudeConfigBackupPath(config) {
  return `${config}.turntrail-backup`;
}

function legacyClaudeCredentialsBackupPath(home) {
  return path.join(home, '.credentials.context-bridge-backup.json');
}

function legacyClaudeConfigBackupPath(config) {
  return `${config}.context-bridge-backup`;
}

async function firstExistingPath(candidates) {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

// Which registered account the official Claude tooling is using. Tokens rotate,
// so profile identity is the fallback after direct token matches.
export async function activeClaudeAccountId(accounts, options = {}) {
  const current = await readClaudeAuth(defaultClaudeHome(options), options);
  if (!current?.accessToken) return undefined;

  for (const account of accounts) {
    let auth;
    try {
      auth = await readClaudeAuth(claudeHome(account.id, options), options);
      await assertManagedCredentialIdentity(account.id, CLAUDE_PROVIDER, auth, options);
    } catch (error) {
      if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') continue;
      throw error;
    }
    if (sameClaudeIdentity(current, auth)) return account.id;
  }
  return undefined;
}

// Determine which managed account may safely own the live Claude credential
// during maintenance. A usable live token wins. If Claude has erased or blanked
// it, a retained live profile can still identify the account. With no identity
// at all, repair is safe only when exactly one managed Claude login exists.
export async function claudeMaintenanceAccountId(accounts, options = {}) {
  const claudeAccounts = (accounts || []).filter((account) => account.provider === CLAUDE_PROVIDER);
  const liveState = await readClaudeCredentialState(defaultClaudeHome(options), options);

  if (liveState.kind === 'usable') return activeClaudeAccountId(claudeAccounts, options);

  const signedIn = [];
  for (const account of claudeAccounts) {
    let auth;
    try {
      auth = await readClaudeAuth(claudeHome(account.id, options), options);
      await assertManagedCredentialIdentity(account.id, CLAUDE_PROVIDER, auth, options);
    }
    catch (error) { if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') continue; throw error; }
    if (auth?.accessToken && auth?.refreshToken) signedIn.push({ account, auth });
  }

  const liveProfile = await readClaudeProfile(defaultClaudeHome(options), options);
  if (liveProfile) {
    const matches = signedIn.filter(({ auth }) => sameClaudeProfile(liveProfile, auth.profile));
    if (matches.length === 1) return matches[0].account.id;
    if (matches.length > 1) return undefined;
  }

  return signedIn.length === 1 ? signedIn[0].account.id : undefined;
}

// Keep the official Claude Code credential and Turntrail's managed copy on the
// same refresh-token generation while Claude is stopped. The live file is
// written first after a refresh because Anthropic invalidates the old refresh
// token; a failure between writes must leave the official client usable.
export async function maintainIdleClaudeLogin(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => maintainIdleClaudeLoginUnlocked(accountId, options), options);
}

async function maintainIdleClaudeLoginUnlocked(accountId, options) {
  await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: false });

  const managedHome = claudeHome(accountId, options);
  const managedState = await claudeSnapshot(managedHome, options);
  const managed = managedState.auth;
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, managed, options);
  if (managedState.kind !== 'usable' || !managed?.accessToken || !managed?.refreshToken) {
    return { active: false, refreshed: false, repaired: false, synchronized: false };
  }

  const liveHome = defaultClaudeHome(options);
  const liveState = await claudeSnapshot(liveHome, options);
  const live = liveState.kind === 'usable' ? liveState.auth : null;
  if (live && !sameClaudeIdentity(live, managed)) {
    return { active: false, refreshed: false, repaired: false, synchronized: false };
  }
  if (live) await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, live, options);

  // A failed Claude refresh can leave the live file one generation behind
  // while Turntrail still holds a newer credential. Prefer the copy with the
  // later access-token expiry; ties remain owned by the official live file.
  const managedIsNewer = Boolean(
    live &&
      credentialsDiffer(liveState.raw, managedState.raw) &&
      credentialExpiry(managed) > credentialExpiry(live)
  );
  const sourceState = !live || managedIsNewer ? managedState : liveState;
  const source = !live || managedIsNewer ? managed : live;
  const refreshSkewMs = Number.isFinite(options.claudeRefreshSkewMs)
    ? Math.max(0, options.claudeRefreshSkewMs)
    : CLAUDE_PROACTIVE_REFRESH_MS;
  const expiresAt = Number(source.expiresAt);
  const due = options.forceRefresh || (Number.isFinite(expiresAt) && expiresAt - refreshSkewMs <= Date.now());
  let credential = sourceState.raw;
  let refreshed = false;
  let liveWriteError;
  let managedWriteError;

  // Renewing spends the refresh token Claude Code holds, so first make sure the
  // renewed login can be written back to it. One that cannot is left for Claude
  // Code to renew itself, which it does whenever it runs.
  const renewalBlocked = due && !loginFits(liveState.file, credential, RENEWAL_GROWTH_BYTES) ? CLAUDE_KEYCHAIN_TOO_LARGE : undefined;

  if (due && !renewalBlocked) {
    // Re-check immediately before consuming a single-use refresh token. This
    // narrows the unavoidable gap between OS process inspection and the token
    // request without ever racing a Claude process that is already visible.
    await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: false });
    await renewLogin(accountId, {
      provider: CLAUDE_PROVIDER,
      seen: source,
      read: async () => source,
      renew: async (current, renewalOptions) => {
        await assertAgentStopped(CLAUDE_PROVIDER, { ...options, allowGuarded: false });
        await assertClaudeSnapshot(managedState);
        await assertClaudeSnapshot(liveState);
        await backupCredential(managedState.file, options, managedState.bytes);
        await backupCredential(liveState.file, options, liveState.bytes);
        const tokens = await refreshClaudeToken(current.refreshToken, renewalOptions);
        credential = claudeCredentialWithTokens(credential, tokens);
        await backupCredential(liveState.file, options, storedCredentialBytes(liveState.file, credential));
        // Saved before the renewal is recorded as done.
        try {
          await assertClaudeSnapshot(liveState);
          await writeClaudeCredentialFile(liveState.file, credential, options, liveState.bytes);
        } catch (error) {
          // The old refresh token is spent now, so the new login must not be
          // left only in a backup. Turntrail's copy keeps it, and the next
          // pass, finding that copy newer, writes it back to Claude Code. A
          // half-written item would stop that pass, so it is put back first.
          liveWriteError = error;
          if (error?.code === 'CREDENTIAL_READBACK_MISMATCH') {
            await rollBackClaudeLogin(liveState, storedCredentialBytes(liveState.file, credential), error, options);
          }
          // Failing here as well must not record the renewal as failed: the
          // old token is spent whether or not the new one could be saved.
          try {
            await writeClaudeCredentialFile(managedState.file, credential, options, managedState.bytes);
          } catch (copyError) {
            managedWriteError = copyError;
          }
        }
        refreshed = true;
        return tokens;
      }
    }, options);
  }

  if (liveWriteError) {
    let kept = 'The renewed login is kept in Turntrail\'s copy of the account, and the next maintenance pass writes it back.';
    if (liveWriteError.code === 'CLAUDE_KEYCHAIN_TOO_LARGE') {
      kept = 'The renewed login is kept in Turntrail\'s copy of the account. Claude Code may ask you to sign in again.';
    }
    if (managedWriteError) {
      kept = `Turntrail's own copy could not be written either (${managedWriteError.message}). The renewed login is ` +
        `saved under ${credentialBackupsRoot(options)}; recover it from there, or sign in again.`;
    }
    const error = new Error(
      `Turntrail renewed this Claude login but could not write it to ${liveState.file}: ${liveWriteError.message} ${kept}`
    );
    error.code = liveWriteError.code;
    throw error;
  }

  // Turntrail's copy is the newer one, or the only one, and the Keychain cannot
  // take it. Trying on every pass would only fail every time.
  if (!refreshed && sourceState !== liveState && !loginFits(liveState.file, credential)) {
    return {
      active: Boolean(live), refreshed: false, repaired: false, synchronized: false,
      renewalBlocked: CLAUDE_KEYCHAIN_TOO_LARGE
    };
  }

  const repaired = !live;
  // Claude Code's own login needs writing only when the credential did not come
  // from it; rewriting it with what it already holds changes nothing.
  if (!refreshed && sourceState !== liveState) {
    await assertClaudeSnapshot(liveState);
    await writeClaudeCredentialFile(liveState.file, credential, options, liveState.bytes);
  }

  const profile = managed.profile;
  if (repaired && profile) {
    await writeClaudeProfile(claudeConfigPath(liveHome, options), profile, options);
  }

  // A crash here is recoverable: the live credential is authoritative and the
  // next maintenance pass copies it back into the managed account.
  await assertClaudeSnapshot(managedState);
  await writeClaudeCredentialFile(managedState.file, credential, options, managedState.bytes);
  await bindCredentialIdentity(accountId, CLAUDE_PROVIDER, managed, options);
  return {
    active: true,
    refreshed,
    repaired,
    synchronized: credentialsDiffer(managedState.raw, credential),
    ...(renewalBlocked && { renewalBlocked })
  };
}

export const CLAUDE_KEYCHAIN_TOO_LARGE = 'claude-keychain-too-large';

// Room for a renewed login to come back longer than the one it replaces:
// different tokens, an added scope. Hundreds of bytes past anything observed.
const RENEWAL_GROWTH_BYTES = 256;

function loginFits(location, credential, margin = 0) {
  if (!isKeychainItem(location)) return true;
  return location.fits(storedCredentialBytes(location, credential).length + margin);
}

function sameClaudeProfile(left, right) {
  if (!left || !right) return false;
  const leftEmail = String(left.emailAddress || '').trim().toLowerCase();
  const rightEmail = String(right.emailAddress || '').trim().toLowerCase();
  if (!leftEmail || leftEmail !== rightEmail) return false;
  const leftOrganization = left.organizationUuid;
  const rightOrganization = right.organizationUuid;
  return !leftOrganization || !rightOrganization || leftOrganization === rightOrganization;
}

function claudeCredentialWithTokens(credential, tokens) {
  const oauth = credential?.claudeAiOauth || {};
  return removeUndefined({
    ...credential,
    claudeAiOauth: removeUndefined({
      ...oauth,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      tokenType: tokens.tokenType || oauth.tokenType
    })
  });
}

function credentialsDiffer(left, right) {
  const leftOauth = left?.claudeAiOauth || {};
  const rightOauth = right?.claudeAiOauth || {};
  return leftOauth.accessToken !== rightOauth.accessToken || leftOauth.refreshToken !== rightOauth.refreshToken;
}

function credentialExpiry(auth) {
  const expiresAt = Number(auth?.expiresAt);
  return Number.isFinite(expiresAt) ? expiresAt : 0;
}

// `location` is the file or Keychain item a snapshot was taken from, never
// worked out again, so a write lands exactly where the check was made.
async function writeClaudeCredentialFile(location, credential, options = {}, expected) {
  validateClaudeCredentialPayload(credential);
  await replaceCredential(location, storedCredentialBytes(location, credential), options, expected);
}

// Files cannot be renamed as one atomic unit. Validate and archive the pair
// first, then roll back our credential write if the config write fails. Never
// roll back over a newer native-client write; both generations remain archived.
async function replaceClaudeLogin(snapshot, bytes, profile, options) {
  const config = { ...snapshot.config };
  if (profile) config.oauthAccount = profile;
  else delete config.oauthAccount;
  const configBytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
  const stored = storedLoginBytes(snapshot.file, bytes);
  await assertClaudeSnapshot(snapshot);
  await backupCredential(snapshot.file, options, snapshot.bytes);
  await backupCredential(snapshot.configFile, options, snapshot.configBytes);
  try {
    await replaceCredential(snapshot.file, stored, options, snapshot.bytes);
    await replaceCredential(snapshot.configFile, configBytes, options, snapshot.configBytes);
  } catch (error) {
    await rollBackClaudeLogin(snapshot, stored, error, options);
    throw error;
  }
}

// Put the previous login back if this operation is what replaced it: either
// the write landed, or a Keychain write read back as something other than
// what was sent. Anything else in its place is another writer's, and stays.
// Whatever is there is backed up before it is replaced. A rollback that fails
// is added to the original error rather than hiding it.
async function rollBackClaudeLogin(snapshot, stored, error, options) {
  try {
    const current = await credentialBytes(snapshot.file);
    if (equalBytes(current, snapshot.bytes)) return;
    if (!equalBytes(current, stored) && error?.code !== 'CREDENTIAL_READBACK_MISMATCH') return;
    if (snapshot.bytes === null) await removeCredential(snapshot.file, options, current);
    else await replaceCredential(snapshot.file, snapshot.bytes, options, current);
  } catch (rollbackError) {
    error.message += ` Turntrail could not put the previous login back either (${rollbackError.message}); ` +
      `it is saved under ${credentialBackupsRoot(options)}.`;
  }
}

export async function refreshClaudeAccountIdentity(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => refreshClaudeAccountIdentityUnlocked(accountId, options), options);
}

async function refreshClaudeAccountIdentityUnlocked(accountId, options) {
  const auth = await readClaudeAuth(claudeHome(accountId, options), options);
  if (!auth?.accessToken) return null;
  return withUniqueAccountIdentity(accountId, CLAUDE_PROVIDER, auth,
    () => recordClaudeAccountIdentity(accountId, options), options);
}

async function recordClaudeAccountIdentity(accountId, options) {
  const auth = await readClaudeAuth(claudeHome(accountId, options), options);
  if (!auth?.accessToken) return null;
  await bindCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
  await updateAccount(
    accountId,
    { email: auth.email, plan: auth.plan, signedInAt: new Date().toISOString() },
    options
  );
  return auth;
}

// Adopt a login copied from another machine.
//
// Accepts the whole `.credentials.json` or just the `claudeAiOauth` object
// inside it, because both are things people reasonably copy. As with Codex, the
// rejection message names the actual problem: pasting the wrong file, a
// fragment, or a bare token are otherwise indistinguishable from "it failed".
export function parseClaudeAuthText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Paste the contents of a .credentials.json file.');

  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    const hint = /^[A-Za-z0-9._-]+$/.test(trimmed)
      ? ' That looks like a bare token, but Claude needs the refresh token too: paste the whole .credentials.json file.'
      : '';
    throw new Error(`That is not valid JSON.${hint}`);
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A .credentials.json holds a JSON object.');
  }

  // The bare `claudeAiOauth` object, lifted out of the file.
  if (!value.claudeAiOauth && typeof value.accessToken === 'string') {
    return { claudeAiOauth: value };
  }
  if (typeof value.claudeAiOauth?.accessToken !== 'string') {
    throw new Error(
      'This is JSON, but not a Claude credential: it has no claudeAiOauth.accessToken. ' +
        'On the signed-in machine the file is ~/.claude/.credentials.json.'
    );
  }
  return value;
}

export async function importClaudeAuthText(accountId, text, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => importClaudeAuthTextUnlocked(accountId, text, options), options);
}

async function importClaudeAuthTextUnlocked(accountId, text, options) {
  const value = parseClaudeAuthText(text);
  validateClaudeCredentialPayload(value);
  assertSameCredentialIdentity(CLAUDE_PROVIDER, { organizationUuid: value.organizationUuid },
    { organizationUuid: options.profile?.organizationUuid });
  const auth = {
    ...value.claudeAiOauth,
    organizationUuid: value.organizationUuid || options.profile?.organizationUuid,
    email: options.profile?.emailAddress,
    profile: options.profile
  };
  return withUniqueAccountIdentity(accountId, CLAUDE_PROVIDER, auth, async () => {
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
    await assertRefreshTokenUnspent(accountId, auth.refreshToken, options);
    return saveClaudeAuthText(accountId, value, options);
  }, options);
}

async function saveClaudeAuthText(accountId, value, options) {
  const home = await ensureClaudeHome(accountId, options);
  const snapshot = await claudeSnapshot(home, options, Boolean(options.profile));
  if (options.expectedCredentialBytes !== undefined && !equalBytes(snapshot.bytes, options.expectedCredentialBytes)) {
    throw credentialChangedError();
  }

  // A pasted credential carries no email - that lives in the config file, which
  // is not what was pasted - so record what the credential does say about the
  // plan and leave the account labelled by its name until Claude fills the rest
  // in on first use.
  await replaceClaudeLogin(snapshot, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), options.profile || snapshot.auth?.profile, options);
  return recordClaudeAccountIdentity(accountId, options);
}

// Store the result of a completed OAuth sign-in.
//
// Written in exactly the shape Claude Code writes, so that activating this
// account later produces a credential the official CLI and extension accept
// without knowing Turntrail was involved.
export async function writeClaudeCredential(accountId, tokens, profile, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => writeClaudeCredentialUnlocked(accountId, tokens, profile, options), options);
}

async function writeClaudeCredentialUnlocked(accountId, tokens, profile, options) {
  if (!tokens?.accessToken) throw new Error('Sign-in returned no access token.');
  const auth = { ...tokens, email: profile?.emailAddress, organizationUuid: profile?.organizationUuid, profile };
  return withUniqueAccountIdentity(accountId, CLAUDE_PROVIDER, auth, async () => {
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
    return saveClaudeCredential(accountId, tokens, profile, options);
  }, options);
}

async function saveClaudeCredential(accountId, tokens, profile, options) {
  const home = await ensureClaudeHome(accountId, options);

  const credential = {
    claudeAiOauth: {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      subscriptionType: profile?.plan,
      rateLimitTier: profile?.organizationRateLimitTier
    },
    organizationUuid: profile?.organizationUuid
  };

  await replaceClaudeLogin(await claudeSnapshot(home, options, Boolean(profile)),
    Buffer.from(`${JSON.stringify(removeUndefined(credential), null, 2)}\n`),
    profile ? claudeProfileRecord(profile) : undefined, options);
  return recordClaudeAccountIdentity(accountId, options);
}

// `plan` is ours, for labelling; everything else mirrors what Claude Code puts
// in `oauthAccount`, so the file stays recognisable to the official client.
function claudeProfileRecord(profile) {
  const { plan, ...record } = profile;
  return removeUndefined(record);
}

function removeUndefined(value) {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [
        key,
        item && typeof item === 'object' && !Array.isArray(item) ? removeUndefined(item) : item
      ])
  );
}

// Sixty seconds of slack: a token that expires while the request is in flight
// is indistinguishable from one that was already dead.
const EXPIRY_SKEW_MS = 60 * 1000;

// Is this account the one Claude Code is currently signed in as?
//
// It matters for the same reason it does on the Codex side: the active account's
// token lives in the default home, where the official client refreshes it and
// Anthropic rotates the refresh token on each use. If Turntrail refreshed
// its own copy too, one of the two would then hold a rotated-out token and get
// "invalid_grant". Tokens drift precisely in that case, so the match falls back
// to identity - email and organization, which do not rotate.
export async function isActiveClaudeAccount(accountId, options = {}) {
  return Boolean(await activeClaudeLogin(accountId, options));
}

// The live login when this account is the one in use, else null: the answer
// and the login it was read from, so a caller never reads it a second time.
async function activeClaudeLogin(accountId, options) {
  const live = await readClaudeAuth(defaultClaudeHome(options), options);
  if (!live?.accessToken && !live?.refreshToken) return null;
  const auth = await readClaudeAuth(claudeHome(accountId, options), options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
  return sameClaudeIdentity(live, auth) ? live : null;
}

// Preserve refresh-token rotations performed by the live Claude Code process
// without competing with it for the same rotating token.
export async function syncActiveClaudeAccount(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, async () => {
    const live = await claudeSnapshot(defaultClaudeHome(options), options);
    const managed = await claudeSnapshot(claudeHome(accountId, options), options);
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, managed.auth, options);
    if (live.kind !== 'usable' || !sameClaudeIdentity(live.auth, managed.auth)) return false;
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, live.auth, options);
    await assertClaudeSnapshot(managed);
    const spent = await liveLoginSpent(accountId, live.auth, options);
    if (!spent) {
      await replaceCredential(managed.file, live.bytes, options, managed.bytes);
      await bindCredentialIdentity(accountId, CLAUDE_PROVIDER, live.auth, options);
    }
    await updateAccount(accountId, { lastSeenActiveAt: new Date().toISOString() }, options);
    return !spent;
  }, options);
}

// Claude Code's copy is normally the newest, because it renews in place. Not
// after a renewal by Turntrail that could not be written back to it: then its
// refresh token is spent, only Turntrail's copy holds the new one, and copying
// the live login over that would lose the account.
async function liveLoginSpent(accountId, live, options) {
  return isRefreshTokenSpent(accountId, live?.refreshToken, options);
}

function sameClaudeIdentity(left, right) {
  if (!left || !right) return false;
  try { assertSameCredentialIdentity(CLAUDE_PROVIDER, left, right); }
  catch (error) { if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') return false; throw error; }
  if (left.refreshToken && right.refreshToken && left.refreshToken === right.refreshToken) return true;
  if (left.accessToken && right.accessToken && left.accessToken === right.accessToken) return true;
  const sameEmail = left.email && right.email && left.email.toLowerCase() === right.email.toLowerCase();
  if (!sameEmail) return false;
  // When both know their org, require it to match too; otherwise the email is
  // the best identity we have.
  if (left.organizationUuid && right.organizationUuid) return left.organizationUuid === right.organizationUuid;
  return true;
}

// A usable access token for this account, renewed if it has expired.
//
// Claude Code refreshes its own credential in place, but only for the account
// it is currently using. Every other account's token would simply go stale -
// and a stale token means the panel can never show that subscription's quota,
// which is most of the point of listing it. So Turntrail renews them.
export async function ensureClaudeAccessToken(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => ensureClaudeAccessTokenUnlocked(accountId, options), options);
}

async function ensureClaudeAccessTokenUnlocked(accountId, options) {
  const auth = await readClaudeAuth(claudeHome(accountId, options), options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, auth, options);
  if (!auth?.accessToken) return null;

  // For the active account, read the credential the official client keeps fresh
  // in the default home instead of refreshing our snapshot. Refreshing it here
  // would race Claude Code for the rotating refresh token and leave one side
  // holding a dead one - the cause of "invalid_grant" on the account in use.
  const live = options.offline || options.allowActiveRefresh ? null : await activeClaudeLogin(accountId, options);
  if (live) {
    await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, live, options);
    assertSameCredentialIdentity(CLAUDE_PROVIDER, auth, live);
    if (live?.accessToken) return live;
  }

  const expiresAt = Number(auth.expiresAt);
  const fresh = !Number.isFinite(expiresAt) || expiresAt - EXPIRY_SKEW_MS > Date.now();
  if ((fresh && !options.forceRefresh) || options.offline) return auth;
  if (!auth.refreshToken) return auth;

  const renewed = await renewLogin(accountId, {
    provider: CLAUDE_PROVIDER,
    seen: auth,
    read: () => readClaudeAuth(claudeHome(accountId, options), options),
    renew: async (current, renewalOptions) => {
      const snapshot = await claudeSnapshot(claudeHome(accountId, options), options);
      await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, snapshot.auth, options);
      if (snapshot.auth?.refreshToken !== current.refreshToken) throw credentialChangedError();
      await assertLoginIdle(CLAUDE_PROVIDER, accountId, {
        defaultHome: defaultClaudeHome(options),
        managedHome: (id) => claudeHome(id, options),
        activeId: (accounts) => activeClaudeAccountId(accounts, options)
      }, options);
      await assertClaudeSnapshot(snapshot);
      await backupCredential(snapshot.file, options, snapshot.bytes);
      const tokens = await refreshClaudeToken(current.refreshToken, renewalOptions);
      const credential = claudeCredentialWithTokens(snapshot.raw, tokens);
      await backupCredential(snapshot.file, options, Buffer.from(`${JSON.stringify(credential, null, 2)}\n`));
      await assertClaudeSnapshot(snapshot);
      await writeClaudeCredentialFile(snapshot.file, credential, options, snapshot.bytes);
      await bindCredentialIdentity(accountId, CLAUDE_PROVIDER, snapshot.auth, options);
      return readClaudeAuth(claudeHome(accountId, options), options);
    }
  }, options);
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, renewed, options);
  assertSameCredentialIdentity(CLAUDE_PROVIDER, auth, renewed);
  return renewed;
}

// Fill in an account's identity from the API when the credential arrived
// without one - a pasted credential carries tokens but no email.
export async function backfillClaudeProfile(accountId, options = {}) {
  return withCredentialTransaction(CLAUDE_PROVIDER, () => backfillClaudeProfileUnlocked(accountId, options), options);
}

async function backfillClaudeProfileUnlocked(accountId, options) {
  const auth = await ensureClaudeAccessToken(accountId, options);
  if (!auth?.accessToken) return null;
  if (auth.email) return auth;

  let profile;
  try {
    profile = await fetchClaudeProfile(auth.accessToken, options);
  } catch (error) {
    if (isProviderContractError(error)) throw error;
  }
  if (!profile) return auth;
  const identified = { ...auth, email: profile.emailAddress, organizationUuid: profile.organizationUuid, profile };
  await assertManagedCredentialIdentity(accountId, CLAUDE_PROVIDER, identified, options);
  assertSameCredentialIdentity(CLAUDE_PROVIDER, auth, identified);
  return withUniqueAccountIdentity(accountId, CLAUDE_PROVIDER, identified, async () => {
    const current = await readClaudeAuth(claudeHome(accountId, options), options);
    if (current?.accessToken !== auth.accessToken) throw credentialChangedError();
    await writeClaudeProfile(claudeConfigPath(claudeHome(accountId, options), options), claudeProfileRecord(profile), options);
    return recordClaudeAccountIdentity(accountId, options);
  }, options);
}

// Patch a single key. Claude's config carries project history and caches that
// have nothing to do with which account is in use, so the file is read, one key
// replaced, and written back rather than rewritten from scratch.
async function writeClaudeProfile(file, profile, options = {}) {
  const bytes = await credentialBytes(file);
  const config = bytes === null ? {} : parseClaudeConfig(bytes);
  config.oauthAccount = profile;
  await replaceCredential(file, `${JSON.stringify(config, null, 2)}\n`, options, bytes);
}

function parseClaudeConfig(bytes) {
  let config;
  try {
    config = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Could not parse the Claude config JSON. Turntrail left it unchanged.');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('The Claude config must be a JSON object. Turntrail left it unchanged.');
  }
  return config;
}
