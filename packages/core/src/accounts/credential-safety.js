import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withFileLock, writeFileAtomic } from '../fs-utils.js';
import { accountsRoot, getAccount, updateAccount } from './store.js';
import { isKeychainItem } from './claude-keychain.js';

const transactions = new AsyncLocalStorage();
const hash = (value) => createHash('sha256').update(value).digest('hex');
const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined;

export function credentialDirectory(dir) {
  try {
    const stat = fsSync.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Credential storage must use a real directory, not a symbolic link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return dir;
}

// A switch, its nested renewal, and its writes are one transaction. Separate
// top-level calls (including other editor windows) must acquire the same lock.
export async function withCredentialTransaction(provider, operation, options = {}) {
  const key = path.resolve(accountsRoot(options), `${provider}-credentials`);
  const held = transactions.getStore();
  if (held?.get(key)?.active) return operation();
  return withFileLock(key, async () => {
    const owner = { active: true };
    try {
      return await transactions.run(new Map([...(held || []), [key, owner]]), operation);
    } finally {
      owner.active = false;
    }
  }, {
    ...options,
    lockTimeoutMs: options.credentialLockTimeoutMs ?? 90_000,
    lockStaleMs: 5 * 60 * 1000
  });
}

export function credentialIdentity(provider, auth) {
  if (!auth) return {};
  if (provider === 'codex') {
    if (text(auth.apiKey)) return { kind: 'api-key', keyHash: hash(auth.apiKey) };
    return {
      kind: 'oauth',
      accountId: text(auth.accountId) || text(auth.claims?.accountId),
      userId: text(auth.claims?.sub),
      email: text(auth.claims?.email)?.toLowerCase()
    };
  }
  return {
    kind: 'oauth',
    accountId: text(auth.organizationUuid),
    userId: text(auth.profile?.accountUuid),
    email: text(auth.email)?.toLowerCase()
  };
}

function conflictingIdentity(left, right) {
  for (const key of ['kind', 'accountId', 'userId', 'keyHash']) {
    if (left?.[key] && right?.[key] && left[key] !== right[key]) return true;
  }
  // A known stable user id survives an email change. A legacy email-only
  // registry, however, must never silently adopt another person's credential.
  return Boolean(left?.email && right?.email && left.email !== right.email &&
    !(left.userId && right.userId && left.userId === right.userId));
}

export function identityMismatchError() {
  const error = new Error(
    'Credential identity mismatch: this saved login belongs to a different account. ' +
    'Turntrail blocked its use without refreshing or replacing it. Sign in again to the original account or recover its login from a backup; do not remove this account.'
  );
  error.code = 'ACCOUNT_IDENTITY_MISMATCH';
  return error;
}

export function assertSameCredentialIdentity(provider, expected, incoming) {
  if (conflictingIdentity(credentialIdentity(provider, expected), credentialIdentity(provider, incoming))) {
    throw identityMismatchError();
  }
}

export async function assertManagedCredentialIdentity(id, provider, auth, options = {}) {
  if (!auth) return;
  const account = await getAccount(id, options);
  if (!account || account.provider !== provider) throw new Error('The credential has no matching registered account.');
  const expected = account.credentialIdentity || { email: text(account.email)?.toLowerCase() };
  const incoming = credentialIdentity(provider, auth);
  if (conflictingIdentity(expected, incoming)) throw identityMismatchError();
  const userMatches = expected.userId && incoming.userId === expected.userId;
  const emailMatches = expected.email && incoming.email === expected.email;
  if (((expected.userId || expected.email) && !userMatches && !emailMatches) ||
      (expected.accountId && !incoming.accountId)) {
    const error = identityMismatchError();
    error.message = 'Turntrail cannot verify that this login belongs to the registered account. Nothing was refreshed or replaced. Use a login that includes its account identity; keep the existing account and backups.';
    throw error;
  }
}

export async function bindCredentialIdentity(id, provider, auth, options = {}) {
  await assertManagedCredentialIdentity(id, provider, auth, options);
  const identity = Object.fromEntries(Object.entries(credentialIdentity(provider, auth)).filter(([, value]) => value));
  const account = await getAccount(id, options);
  const bound = { ...account.credentialIdentity, ...identity };
  if (JSON.stringify(account.credentialIdentity) !== JSON.stringify(bound)) {
    await updateAccount(id, { credentialIdentity: bound }, options);
  }
}

// A credential lives in a file, or (for Claude Code on macOS) in a Keychain
// item that reads and writes whole values the same way.
export async function credentialBytes(file) {
  if (isKeychainItem(file)) return file.read();
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Credential storage must be a regular file, not a symbolic link.');
    return await fs.readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function backupCredential(file, options = {}, bytes) {
  const contents = bytes === undefined ? await credentialBytes(file) : bytes;
  if (contents === null) return undefined;
  const root = credentialDirectory(credentialBackupsRoot(options));
  const source = credentialSource(file);
  const folder = credentialDirectory(path.join(root, hash(source)));
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(path.join(folder, 'source.json'), `${JSON.stringify({ source })}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const backup = path.join(folder, `${hash(contents)}.json`);
  let handle;
  try {
    handle = await fs.open(backup, 'wx', 0o600);
    await handle.writeFile(contents);
    await handle.sync();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stored = await credentialBytes(backup);
    if (!stored?.equals(contents)) throw new Error('Credential backup verification failed; no credential was replaced.');
  } finally {
    await handle?.close();
  }
  return backup;
}

// The caller supplies an immutable, validated snapshot, never a path that can
// change identities between checking it and copying it to another account.
export async function replaceCredential(file, contents, options = {}, expected) {
  const before = await credentialBytes(file);
  if (expected !== undefined && !equalBytes(before, expected)) throw credentialChangedError();
  const bytes = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  if (equalBytes(before, bytes)) return;
  await backupCredential(file, options, before);
  await backupCredential(file, options, bytes);
  if (!equalBytes(await credentialBytes(file), before)) throw credentialChangedError();
  if (!isKeychainItem(file)) {
    await writeFileAtomic(file, bytes, { mode: 0o600 });
    return;
  }
  await file.write(bytes);
  // A Keychain write cannot be renamed into place, so read it back. Both the
  // old and the new value are already in credential-backups.
  if (!equalBytes(await credentialBytes(file), bytes)) {
    const error = new Error(`Turntrail wrote ${file.label} but reads back something else. The previous login is saved under ${credentialBackupsRoot(options)}.`);
    error.code = 'CREDENTIAL_READBACK_MISMATCH';
    throw error;
  }
}

export function credentialBackupsRoot(options = {}) {
  return path.join(accountsRoot(options), 'credential-backups');
}

export async function removeCredential(file, options = {}, expected) {
  const before = await credentialBytes(file);
  if (expected !== undefined && !equalBytes(before, expected)) throw credentialChangedError();
  if (before === null) return;
  await backupCredential(file, options, before);
  if (isKeychainItem(file)) await file.remove();
  else await fs.rm(file, { force: true });
}

function credentialSource(file) {
  return isKeychainItem(file) ? file.id : path.resolve(file);
}

export function equalBytes(left, right) {
  return left === null || right === null ? left === right : left.equals(right);
}

export function credentialChangedError() {
  const error = new Error('The login changed in another process during this operation. Turntrail stopped instead of overwriting it. Retry after the other account switch or sign-in has finished.');
  error.code = 'CREDENTIAL_CHANGED';
  return error;
}
