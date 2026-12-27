import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  accountsRoot,
  activateClaudeAccount,
  claudeConfigPath,
  claudeCredentialLocation,
  claudeCredentialsPath,
  claudeHome,
  createAccount,
  defaultClaudeHome,
  ensureClaudeAccessToken,
  importClaudeAuth,
  isActiveClaudeAccount,
  maintainAccounts,
  purgeActiveClaudeAccount,
  readClaudeAuth,
  readRenewals,
  syncActiveClaudeAccount,
  tokenFingerprint
} from '../src/index.js';
import { claudeKeychainItem, decodePassword, SECURITY_STDIN_LINE_LIMIT } from '../src/accounts/claude-keychain.js';

delete process.env.CLAUDE_CONFIG_DIR;

const SERVICE = 'Claude Code-credentials';
const PROFILE = { oauthAccount: { emailAddress: 'mac@example.com', organizationUuid: 'org_mac' } };

// A stand-in for /usr/bin/security that keeps items in memory and answers the
// way the real one does: exit 44 for a missing item, a printable ASCII
// password as text and any other as hex, commands to `-i` on stdin.
function fakeSecurity({ failReads, failWrites = 0, garbleWrites = 0 } = {}) {
  const items = new Map();
  const failures = { writes: failWrites, garbles: garbleWrites, latencyMs: 0 };
  const calls = [];
  const key = (service, account) => `${service}\u0000${account}`;
  const flag = (args, name) => args[args.indexOf(name) + 1];
  async function runSecurity(args, input) {
    calls.push({ args: [...args], input });
    if (args[0] === 'find-generic-password') {
      const value = items.get(key(flag(args, '-s'), flag(args, '-a')));
      if (failures.latencyMs) await new Promise((resolve) => setTimeout(resolve, failures.latencyMs));
      if (failReads) return { code: failReads, stdout: Buffer.alloc(0) };
      if (!value) return { code: 44, stdout: Buffer.alloc(0) };
      const printable = [...value].every((byte) => byte >= 0x20 && byte <= 0x7e);
      return { code: 0, stdout: Buffer.from(`${printable ? value.toString('latin1') : value.toString('hex')}\n`, 'latin1') };
    }
    if (args[0] === '-i') {
      const match = /^add-generic-password -U -a "([^"]*)" -s "([^"]*)" -X "([0-9a-f]*)"\n$/.exec(input);
      if (!match) return { code: 1, stdout: Buffer.alloc(0) };
      if (failures.writes > 0) { failures.writes -= 1; return { code: 1, stdout: Buffer.alloc(0) }; }
      const value = Buffer.from(match[3], 'hex');
      // A write that lands as something other than what was sent.
      if (failures.garbles > 0) { failures.garbles -= 1; items.set(key(match[2], match[1]), value.subarray(0, 10)); }
      else items.set(key(match[2], match[1]), value);
      return { code: 0, stdout: Buffer.alloc(0) };
    }
    if (args[0] === 'delete-generic-password') {
      return { code: items.delete(key(flag(args, '-s'), flag(args, '-a'))) ? 0 : 44, stdout: Buffer.alloc(0) };
    }
    return { code: 2, stdout: Buffer.alloc(0) };
  }
  return {
    calls,
    failures,
    reads: () => calls.filter(({ args }) => args[0] === 'find-generic-password').length,
    writes: () => calls.filter(({ args }) => args[0] === '-i').length,
    keychain: { runSecurity, claudeKeychainAccount: 'tester' },
    get: () => items.get(key(SERVICE, 'tester')) || null,
    set: (value) => items.set(key(SERVICE, 'tester'), Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)))
  };
}

async function sandbox(security) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-keychain-'));
  return { home, agentProcesses: [], platform: 'darwin', claudeKeychain: security.keychain };
}

function credential(accessToken, refreshToken, expiresAt = Date.now() + 8 * 3600 * 1000, { topLevel, ...extras } = {}) {
  return {
    claudeAiOauth: { accessToken, refreshToken, expiresAt, scopes: ['user:inference'], subscriptionType: 'max', ...extras },
    ...topLevel
  };
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function response(payload) {
  return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(payload), json: async () => payload };
}

function secretsOnCommandLine(security, ...secrets) {
  return security.calls.some(({ args }) => args.some((arg) => secrets.some((secret) => arg.includes(secret))));
}

test('on macOS the login Claude Code keeps in the Keychain is adopted, and the item is only read', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  security.set(credential('access.mac', 'refresh.mac'));
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options), PROFILE);

  const account = await createAccount({ label: 'Mac', provider: 'claude' }, options);
  const auth = await importClaudeAuth(account.id, defaultClaudeHome(options), options);

  assert.equal(auth.accessToken, 'access.mac');
  assert.equal(auth.email, 'mac@example.com');
  const copy = JSON.parse(await fs.readFile(claudeCredentialsPath(claudeHome(account.id, options)), 'utf8'));
  assert.equal(copy.claudeAiOauth.refreshToken, 'refresh.mac', 'the managed copy is a file, as everywhere else');
  assert.equal(JSON.parse(security.get()).claudeAiOauth.accessToken, 'access.mac', 'adopting copies, never moves');
  assert.ok(security.calls.every(({ args }) => args[0] === 'find-generic-password'), 'adopting never writes the Keychain');
});

test('the adopted account is the one in use, and its quota token is read from the Keychain, not renewed', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  security.set(credential('access.old', 'refresh.mac'));
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options), PROFILE);
  const account = await createAccount({ label: 'Mac', provider: 'claude' }, options);
  await importClaudeAuth(account.id, defaultClaudeHome(options), options);
  // Claude Code renews its login in place after the copy was taken.
  security.set(credential('access.renewed', 'refresh.rotated'));

  assert.equal(await isActiveClaudeAccount(account.id, options), true);
  const auth = await ensureClaudeAccessToken(account.id, {
    ...options,
    fetch: () => { throw new Error('must not renew the login Claude Code is using'); }
  });
  assert.equal(auth.accessToken, 'access.renewed');
});

test('a Keychain that cannot be read stops Turntrail instead of counting as signed out', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  security.set(credential('access.mac', 'refresh.mac', Date.now() - 1000));
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options), PROFILE);
  const account = await createAccount({ label: 'Mac', provider: 'claude' }, options);
  await importClaudeAuth(account.id, defaultClaudeHome(options), options);

  // Locked, or access refused: anything but "no such item".
  const locked = fakeSecurity({ failReads: 51 });
  let renewed = false;
  await assert.rejects(
    ensureClaudeAccessToken(account.id, {
      ...options,
      claudeKeychain: locked.keychain,
      fetch: async () => { renewed = true; return response({}); }
    }),
    (error) => error.code === 'CLAUDE_KEYCHAIN_FAILED' && !/refresh\.mac|access\.mac/.test(error.message)
  );
  assert.equal(renewed, false, 'renewing here would spend the refresh token Claude Code holds');
});

test('idle maintenance writes the renewed login back to the Keychain, on stdin, in Claude Code\'s own form', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  const old = credential('access.old', 'refresh.old', Date.now() + 2 * 3600 * 1000, {
    refreshTokenExpiresAt: 1_900_000_000_000,
    topLevel: { trustedDeviceToken: 'device.keep' }
  });
  security.set(old);
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options), PROFILE);
  const account = await createAccount({ label: 'Mac', provider: 'claude' }, options);
  await importClaudeAuth(account.id, defaultClaudeHome(options), options);

  const maintenance = await maintainAccounts({
    ...options,
    fetch: async (url) => url.includes('/oauth/token')
      ? response({ access_token: 'access.new', refresh_token: 'refresh.new', expires_in: 28_800, scope: 'user:inference' })
      : response({ five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3600_000).toISOString() } })
  });

  assert.equal(maintenance.results[0].refreshed, true);
  const stored = security.get().toString('utf8');
  assert.equal(stored, JSON.stringify(JSON.parse(stored)), 'compact JSON, which `security` hands back as text');
  const live = JSON.parse(stored);
  assert.equal(live.claudeAiOauth.refreshToken, 'refresh.new');
  assert.equal(live.claudeAiOauth.refreshTokenExpiresAt, 1_900_000_000_000, 'unknown provider fields survive');
  assert.equal(live.trustedDeviceToken, 'device.keep', 'other Claude Code fields in the item survive');
  assert.equal((await readClaudeAuth(claudeHome(account.id, options), options)).refreshToken, 'refresh.new');
  assert.equal(await fs.stat(claudeCredentialsPath(defaultClaudeHome(options))).catch(() => null), null,
    'no file is left beside the Keychain item');
  assert.equal(secretsOnCommandLine(security, 'refresh.old', 'refresh.new', 'access.new'), false, 'secrets go to stdin only');
});

test('switching on macOS writes the incoming login to the Keychain and keeps the outgoing one', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  security.set(credential('access.personal', 'refresh.personal'));
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options),
    { oauthAccount: { emailAddress: 'me@example.com', organizationUuid: 'org_me' }, machineID: 'abc' });
  const personal = await createAccount({ label: 'Personal', provider: 'claude' }, options);
  await importClaudeAuth(personal.id, defaultClaudeHome(options), options);

  const work = await createAccount({ label: 'Work', provider: 'claude' }, options);
  await writeJson(claudeCredentialsPath(claudeHome(work.id, options)), credential('access.work', 'refresh.work'));
  await writeJson(claudeConfigPath(claudeHome(work.id, options), options),
    { oauthAccount: { emailAddress: 'work@example.com', organizationUuid: 'org_work' } });
  // Claude Code renewed the personal login before the switch.
  security.set(credential('access.personal2', 'refresh.personal2'));

  const result = await activateClaudeAccount(work.id, options);

  assert.equal(JSON.parse(security.get()).claudeAiOauth.accessToken, 'access.work');
  assert.match(result.target, /Keychain/);
  const config = JSON.parse(await fs.readFile(claudeConfigPath(defaultClaudeHome(options), options), 'utf8'));
  assert.equal(config.oauthAccount.emailAddress, 'work@example.com');
  assert.equal(config.machineID, 'abc');
  const saved = await readClaudeAuth(claudeHome(personal.id, options), options);
  assert.equal(saved.refreshToken, 'refresh.personal2', 'the outgoing account keeps the login Claude Code last renewed');
  assert.equal(secretsOnCommandLine(security, 'refresh.work', 'refresh.personal2'), false);
});

test('without a Keychain item, the macOS login is still read from the file', async () => {
  const security = fakeSecurity();
  const options = await sandbox(security);
  await writeJson(claudeCredentialsPath(defaultClaudeHome(options)), credential('access.file', 'refresh.file'));

  assert.equal(await claudeCredentialLocation(defaultClaudeHome(options), options), claudeCredentialsPath(defaultClaudeHome(options)));
  assert.equal((await readClaudeAuth(defaultClaudeHome(options), options)).accessToken, 'access.file');
});

test('the real Keychain is consulted only for the real stock home', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-keychain-'));
  const options = { home, platform: 'darwin' };
  // A HOME pointed elsewhere, as in tests and the editor harness.
  assert.equal(await claudeCredentialLocation(defaultClaudeHome(options), options), claudeCredentialsPath(defaultClaudeHome(options)));
  // Turntrail's own account homes are files on every platform.
  const managed = path.join(home, 'accounts', 'a', 'claude-home');
  assert.equal(await claudeCredentialLocation(managed, options), claudeCredentialsPath(managed));
  // CLAUDE_CONFIG_DIR names a different item, which is not guessed.
  const configured = { platform: 'darwin', defaultClaudeHome: path.join(os.userInfo().homedir, '.claude') };
  assert.equal(await claudeCredentialLocation(configured.defaultClaudeHome, configured), claudeCredentialsPath(configured.defaultClaudeHome));
  // And nowhere but macOS.
  const linux = { platform: 'linux' };
  assert.equal(await claudeCredentialLocation(defaultClaudeHome(linux), linux), claudeCredentialsPath(defaultClaudeHome(linux)));
});

test('a login too long for one `security -i` line is refused, never cut short or put on the command line', async () => {
  const security = fakeSecurity();
  const item = claudeKeychainItem(security.keychain);
  security.set(credential('access.keep', 'refresh.keep'));
  const before = security.get();

  await assert.rejects(item.write(Buffer.alloc(SECURITY_STDIN_LINE_LIMIT, 'a')), /too large/);
  assert.deepEqual(security.get(), before);
  assert.equal(security.calls.some(({ args }) => args[0] === '-i'), false);
});

test('`security -w` output is decoded whether it printed text or hex', () => {
  assert.equal(decodePassword(Buffer.from('{"a":"b"}\n')).toString('utf8'), '{"a":"b"}');
  // A newline or a non-ASCII byte makes `security` print hex instead.
  assert.equal(decodePassword(Buffer.from('7b0a20202261223a202262220a7d0a\n')).toString('utf8'), '{\n  "a": "b"\n}\n');
  assert.equal(decodePassword(Buffer.from('7b22c3a9223a22c3bc227d\n')).toString('utf8'), '{"é":"ü"}');
});

// Claude Code keeps MCP server logins in the same item, and with many of them
// the item outgrows one `security -i` line; Claude Code then writes it on its
// command line, which Turntrail never does.
function oversized(accessToken, refreshToken, expiresAt) {
  const mcpOAuth = {};
  for (let index = 0; index < 16; index += 1) {
    mcpOAuth[`server-${index}`] = { serverName: `server-${index}`, accessToken: 'm'.repeat(120), expiresAt: 1 };
  }
  return credential(accessToken, refreshToken, expiresAt, { topLevel: { mcpOAuth } });
}

function usageFetch(onToken) {
  return async (url) => {
    if (url.includes('/oauth/token')) return onToken();
    return response({ five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3600_000).toISOString() } });
  };
}

async function adopted(security, login, profile = PROFILE) {
  const options = await sandbox(security);
  security.set(login);
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options), profile);
  const account = await createAccount({ label: 'Mac', provider: 'claude' }, options);
  await importClaudeAuth(account.id, defaultClaudeHome(options), options);
  security.calls.length = 0;
  return { options, account };
}

test('idle maintenance never spends the refresh token of a Keychain login it could not write back', async () => {
  const security = fakeSecurity();
  const { options } = await adopted(security, oversized('access.big', 'refresh.big', Date.now() + 2 * 3600 * 1000));
  const before = security.get();
  let tokenRequests = 0;

  const maintenance = await maintainAccounts({
    ...options,
    fetch: usageFetch(() => { tokenRequests += 1; return response({}); })
  });

  assert.equal(tokenRequests, 0, 'Claude Code renews this login itself');
  assert.equal(maintenance.results[0].status, 'checked');
  assert.equal(maintenance.results[0].renewalBlocked, 'claude-keychain-too-large');
  assert.equal(security.writes(), 0);
  assert.deepEqual(security.get(), before);
});

test('an expired Keychain login too large to write back is reported stale, with the reason, and not renewed', async () => {
  const security = fakeSecurity();
  const { options } = await adopted(security, oversized('access.big', 'refresh.big', Date.now() - 1000));
  let tokenRequests = 0;

  const maintenance = await maintainAccounts({
    ...options,
    fetch: async (url) => {
      if (url.includes('/oauth/token')) { tokenRequests += 1; return response({}); }
      return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => '', json: async () => ({}) };
    }
  });

  assert.equal(tokenRequests, 0);
  assert.equal(maintenance.results[0].status, 'stale');
  assert.match(maintenance.results[0].error, /too large.*Start Claude Code/s);
});

test('a renewed login that cannot be written to the Keychain is kept in Turntrail\'s copy and written back next pass', async () => {
  const security = fakeSecurity();
  const { options, account } = await adopted(security, credential('access.old', 'refresh.old', Date.now() + 2 * 3600 * 1000));
  let tokenRequests = 0;
  const fetch = usageFetch(() => {
    tokenRequests += 1;
    return response({ access_token: 'access.new', refresh_token: 'refresh.new', expires_in: 28_800, scope: 'user:inference' });
  });
  security.failures.writes = 1;

  const first = await maintainAccounts({ ...options, fetch });

  assert.equal(first.results[0].status, 'failed');
  assert.match(first.results[0].error, /kept in Turntrail's copy/);
  assert.doesNotMatch(first.results[0].error, /refresh\.new|access\.new/);
  assert.equal(JSON.parse(security.get()).claudeAiOauth.refreshToken, 'refresh.old');
  assert.equal((await readClaudeAuth(claudeHome(account.id, options), options)).refreshToken, 'refresh.new',
    'the renewed login is never only in a backup');
  const renewals = await readRenewals(account.id, options);
  assert.equal(renewals.at(-1).outcome, 'renewed');
  assert.equal(renewals.at(-1).to, tokenFingerprint('refresh.new'));

  const second = await maintainAccounts({ ...options, fetch });

  assert.equal(second.results[0].status, 'checked');
  assert.equal(tokenRequests, 1, 'the spent token is not presented again');
  assert.equal(JSON.parse(security.get()).claudeAiOauth.refreshToken, 'refresh.new');
});

test('deleting the active macOS login also removes an older file login Claude Code would fall back to', async () => {
  const security = fakeSecurity();
  const { options, account } = await adopted(security, credential('access.mac', 'refresh.mac'));
  // Written by an earlier Turntrail switch, for some other account.
  await writeJson(claudeCredentialsPath(defaultClaudeHome(options)), credential('access.stale', 'refresh.stale'));

  assert.equal(await purgeActiveClaudeAccount(account.id, options), true);

  assert.equal(security.get(), null);
  assert.equal(await fs.stat(claudeCredentialsPath(defaultClaudeHome(options))).catch(() => null), null);
  assert.equal(await readClaudeAuth(defaultClaudeHome(options), options), null, 'Claude Code is signed out');
  const backups = await fs.readdir(path.join(accountsRoot(options), 'credential-backups'), { recursive: true });
  const saved = await Promise.all(backups.filter((name) => /^[0-9a-f]{64}\.json$/.test(path.basename(name)))
    .map((name) => fs.readFile(path.join(accountsRoot(options), 'credential-backups', name), 'utf8')));
  for (const token of ['refresh.mac', 'refresh.stale']) {
    assert.ok(saved.some((text) => text.includes(token)), `${token} is backed up first`);
  }
});

async function twoAccounts(security, live) {
  const options = await sandbox(security);
  security.set(live);
  await writeJson(claudeConfigPath(defaultClaudeHome(options), options),
    { oauthAccount: { emailAddress: 'me@example.com', organizationUuid: 'org_me' } });
  const personal = await createAccount({ label: 'Personal', provider: 'claude' }, options);
  await importClaudeAuth(personal.id, defaultClaudeHome(options), options);
  const work = await createAccount({ label: 'Work', provider: 'claude' }, options);
  await writeJson(claudeCredentialsPath(claudeHome(work.id, options)), credential('access.work', 'refresh.work'));
  await writeJson(claudeConfigPath(claudeHome(work.id, options), options),
    { oauthAccount: { emailAddress: 'work@example.com', organizationUuid: 'org_work' } });
  return { options, work };
}

test('a switch whose Keychain write reads back wrong puts the previous login back', async () => {
  const security = fakeSecurity();
  const { options, work } = await twoAccounts(security, credential('access.personal', 'refresh.personal'));
  const before = security.get();
  security.failures.garbles = 1;

  await assert.rejects(activateClaudeAccount(work.id, options), (error) => error.code === 'CREDENTIAL_READBACK_MISMATCH');

  assert.deepEqual(security.get(), before);
});

test('a rollback that cannot be written keeps the original error and says where the login is saved', async () => {
  const security = fakeSecurity();
  // Written by Claude Code on its command line: too large to write back.
  const { options, work } = await twoAccounts(security, oversized('access.personal', 'refresh.personal'));
  security.failures.garbles = 1;

  await assert.rejects(activateClaudeAccount(work.id, options), (error) =>
    error.code === 'CREDENTIAL_READBACK_MISMATCH' &&
    /reads back something else/.test(error.message) &&
    /could not put the previous login back either \(This Claude login is too large/.test(error.message) &&
    /credential-backups/.test(error.message) &&
    !/refresh\.personal|access\.personal/.test(error.message));
});

test('a quota read of the active macOS login starts one `security` process', async () => {
  const security = fakeSecurity();
  const { options, account } = await adopted(security, credential('access.mac', 'refresh.mac'));

  await readClaudeAuth(defaultClaudeHome(options), options);
  assert.equal(security.reads(), 1);

  security.calls.length = 0;
  const auth = await ensureClaudeAccessToken(account.id, options);
  assert.equal(auth.accessToken, 'access.mac');
  assert.equal(security.reads(), 1);
});

test('a read after a write never gets the answer of a read that began before it', async () => {
  const security = fakeSecurity();
  security.set('{"before":true}');
  const item = claudeKeychainItem(security.keychain);
  // Another caller, such as the panel, is still waiting for its answer.
  security.failures.latencyMs = 30;
  const earlier = item.read();

  await item.write(Buffer.from('{"after":true}'));

  assert.equal((await item.read()).toString(), '{"after":true}');
  assert.equal((await earlier).toString(), '{"before":true}');
});

// Leaves the renewed login only in Turntrail's copy, as a Keychain write that
// fails right after a renewal does.
async function renewedButNotWrittenBack(security) {
  const { options, account } = await adopted(security, credential('access.old', 'refresh.old', Date.now() + 2 * 3600 * 1000));
  security.failures.writes = 1;
  const fetch = usageFetch(() =>
    response({ access_token: 'access.new', refresh_token: 'refresh.new', expires_in: 28_800, scope: 'user:inference' }));
  assert.equal((await maintainAccounts({ ...options, fetch })).results[0].status, 'failed');
  const managedToken = async () => (await readClaudeAuth(claudeHome(account.id, options), options)).refreshToken;
  assert.equal(await managedToken(), 'refresh.new');
  return { options, account, managedToken };
}

test('a renewed login kept only in Turntrail\'s copy survives a sync, a switch away and a second adoption', async () => {
  const security = fakeSecurity();
  const { options, account, managedToken } = await renewedButNotWrittenBack(security);

  assert.equal(await syncActiveClaudeAccount(account.id, options), false);
  assert.equal(await managedToken(), 'refresh.new', 'sync keeps the newer copy');

  await assert.rejects(importClaudeAuth(account.id, defaultClaudeHome(options), options),
    (error) => error.code === 'LOGIN_ALREADY_RENEWED');
  assert.equal(await managedToken(), 'refresh.new', 'adopting again keeps the newer copy');

  const work = await createAccount({ label: 'Work', provider: 'claude' }, options);
  await writeJson(claudeCredentialsPath(claudeHome(work.id, options)), credential('access.work', 'refresh.work'));
  await writeJson(claudeConfigPath(claudeHome(work.id, options), options),
    { oauthAccount: { emailAddress: 'work@example.com', organizationUuid: 'org_work' } });
  await activateClaudeAccount(work.id, options);
  assert.equal(JSON.parse(security.get()).claudeAiOauth.accessToken, 'access.work');
  assert.equal(await managedToken(), 'refresh.new', 'switching away keeps the newer copy');

  await activateClaudeAccount(account.id, options);
  assert.equal(JSON.parse(security.get()).claudeAiOauth.refreshToken, 'refresh.new', 'and switching back applies it');
});

test('once Claude Code renews the login itself, a sync copies it again', async () => {
  const security = fakeSecurity();
  const { options, account, managedToken } = await renewedButNotWrittenBack(security);
  security.set(credential('access.claude', 'refresh.claude'));

  assert.equal(await syncActiveClaudeAccount(account.id, options), true);
  assert.equal(await managedToken(), 'refresh.claude');
});

test('a renewed login the Keychain garbles leaves an item the next pass can repair', async () => {
  const security = fakeSecurity();
  const { options, account } = await adopted(security, credential('access.old', 'refresh.old', Date.now() + 2 * 3600 * 1000));
  security.failures.garbles = 1;
  let tokenRequests = 0;
  const fetch = usageFetch(() => {
    tokenRequests += 1;
    return response({ access_token: 'access.new', refresh_token: 'refresh.new', expires_in: 28_800, scope: 'user:inference' });
  });

  assert.equal((await maintainAccounts({ ...options, fetch })).results[0].status, 'failed');
  assert.equal(JSON.parse(security.get()).claudeAiOauth.refreshToken, 'refresh.old');
  assert.equal((await maintainAccounts({ ...options, fetch })).results[0].status, 'checked');

  assert.equal(tokenRequests, 1);
  assert.equal(JSON.parse(security.get()).claudeAiOauth.refreshToken, 'refresh.new');
  assert.equal((await readClaudeAuth(claudeHome(account.id, options), options)).refreshToken, 'refresh.new');
});

test('a newer copy the Keychain cannot take is reported, not attempted on every pass', async () => {
  const security = fakeSecurity();
  const { options, account } = await adopted(security, credential('access.old', 'refresh.old', Date.now() + 5 * 3600 * 1000));
  await writeJson(claudeCredentialsPath(claudeHome(account.id, options)),
    oversized('access.newer', 'refresh.newer', Date.now() + 8 * 3600 * 1000));
  const before = security.get();

  const maintenance = await maintainAccounts({ ...options, fetch: usageFetch(() => { throw new Error('not due'); }) });

  assert.equal(maintenance.results[0].status, 'checked');
  assert.equal(maintenance.results[0].renewalBlocked, 'claude-keychain-too-large');
  assert.equal(security.writes(), 0);
  assert.deepEqual(security.get(), before);
  assert.equal((await readClaudeAuth(claudeHome(account.id, options), options)).refreshToken, 'refresh.newer');
});

test('a login that was not due but is refused is still reported as too large to renew', async () => {
  const security = fakeSecurity();
  const { options } = await adopted(security, oversized('access.big', 'refresh.big', Date.now() + 8 * 3600 * 1000));
  let tokenRequests = 0;

  const maintenance = await maintainAccounts({
    ...options,
    fetch: async (url) => {
      if (url.includes('/oauth/token')) { tokenRequests += 1; return response({}); }
      return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => '', json: async () => ({}) };
    }
  });

  assert.equal(tokenRequests, 0);
  assert.equal(maintenance.results[0].status, 'stale');
  assert.match(maintenance.results[0].error, /too large/);
});
