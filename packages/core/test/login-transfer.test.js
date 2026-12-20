import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  codexHome, codexLoginTimeline, createAccount, ensureCodexAccessToken, getAccount,
  importCodexAuthText, isSignedIn, moveCodexLogin, readCodexAuth, readRenewals, recoverAccountCredential,
  tokenFingerprint
} from '../src/index.js';
import { CODEX_PROACTIVE_REFRESH_MS } from '../src/accounts/codex.js';

// Only synthetic tokens and isolated homes. No real accounts or network calls.
async function sandbox(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-login-transfer-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, defaultCodexHome: path.join(home, 'live-codex'), agentProcesses: [],
    fetch: async () => { throw new Error('Unexpected network request'); } };
}

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const identity = { sub: 'user-a', email: 'a@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace-a' } };
const DAY = 24 * 60 * 60 * 1000;

function codex(generation, { expiresInMs = 10 * DAY, lastRefresh = '2026-12-15T13:32:19Z' } = {}) {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    last_refresh: lastRefresh,
    tokens: {
      access_token: jwt({ ...identity, exp: Math.floor((Date.now() + expiresInMs) / 1000), generation }),
      refresh_token: `synthetic-refresh-${generation}`,
      id_token: jwt(identity),
      account_id: 'workspace-a'
    }
  });
}

function tokenEndpoint(calls, generation = 'two') {
  return async (url, request) => {
    calls.push({ url, body: JSON.parse(request.body) });
    const payload = {
      access_token: jwt({ ...identity, exp: Math.floor((Date.now() + 10 * DAY) / 1000), generation }),
      refresh_token: `synthetic-refresh-${generation}`,
      id_token: jwt(identity)
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
}

async function account(options, generation = 'one', extra) {
  await createAccount({ id: 'a', label: 'a', provider: 'codex' }, options);
  await importCodexAuthText('a', codex(generation, extra), options);
}

test('the login timeline reports renewal, access-token expiry, and when Turntrail would renew', async (t) => {
  const options = await sandbox(t);
  await account(options);
  const timeline = await codexLoginTimeline('a', options);
  assert.equal(timeline.renewedAt, '2026-12-15T13:32:19.000Z');
  const expiresAt = Date.parse(timeline.expiresAt);
  assert.ok(Math.abs(expiresAt - (Date.now() + 10 * DAY)) < 5000);
  assert.equal(Date.parse(timeline.renewsAfter), expiresAt - CODEX_PROACTIVE_REFRESH_MS);
  assert.deepEqual(Object.keys(timeline).sort(), ['expiresAt', 'renewedAt', 'renewsAfter']);

  await createAccount({ id: 'key', label: 'key', provider: 'codex' }, options);
  await importCodexAuthText('key', JSON.stringify({ OPENAI_API_KEY: 'sk-synthetic' }), options);
  assert.equal(await codexLoginTimeline('key', options), undefined);
});

test('the timeline of the account Codex is using comes from the live login Codex renews', async (t) => {
  const options = await sandbox(t);
  await account(options);
  await fs.mkdir(options.defaultCodexHome, { recursive: true });
  await fs.writeFile(path.join(options.defaultCodexHome, 'auth.json'), codex('two', { lastRefresh: '2026-12-16T08:00:00Z' }));
  assert.equal((await codexLoginTimeline('a', options)).renewedAt, '2026-12-16T08:00:00.000Z');
});

test('moving renews first when no Codex client runs, hands over the renewed login, and retires it here', async (t) => {
  const options = await sandbox(t);
  await account(options);
  const calls = [];
  const destination = path.join(options.home, 'transfer', 'codex-auth-a.json');
  const moved = await moveCodexLogin('a', destination, { ...options, fetch: tokenEndpoint(calls) });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.refresh_token, 'synthetic-refresh-one');
  assert.equal(moved.renewed, true);
  assert.equal(moved.fingerprint, tokenFingerprint('synthetic-refresh-two'));
  const handed = JSON.parse(await fs.readFile(destination, 'utf8'));
  assert.equal(handed.tokens.refresh_token, 'synthetic-refresh-two');

  // Nothing here can renew it again: the managed copy is gone.
  assert.equal(await readCodexAuth(codexHome('a', options)), null);
  assert.equal(await isSignedIn('a', options), false);
  assert.ok((await getAccount('a', options)).movedAt);
  assert.equal(await ensureCodexAccessToken('a', { ...options, forceRefresh: true }), null);
});

test('moving while Codex runs hands over the login unrenewed and still retires it here', async (t) => {
  const options = await sandbox(t);
  await account(options);
  const destination = path.join(options.home, 'codex-auth-a.json');
  const moved = await moveCodexLogin('a', destination, {
    ...options, agentProcesses: [{ name: 'codex.exe', pid: 71, executablePath: 'synthetic-codex' }]
  });
  assert.equal(moved.renewed, false);
  assert.equal(JSON.parse(await fs.readFile(destination, 'utf8')).tokens.refresh_token, 'synthetic-refresh-one');
  assert.equal(await readCodexAuth(codexHome('a', options)), null);
});

test('the login Codex is using here, and API-key logins, are never moved', async (t) => {
  const options = await sandbox(t);
  await account(options);
  await fs.mkdir(options.defaultCodexHome, { recursive: true });
  await fs.copyFile(path.join(codexHome('a', options), 'auth.json'), path.join(options.defaultCodexHome, 'auth.json'));
  const destination = path.join(options.home, 'codex-auth-a.json');
  await assert.rejects(() => moveCodexLogin('a', destination, options), /Switch Codex to another account first/);
  await assert.rejects(() => fs.access(destination));
  assert.ok(await readCodexAuth(codexHome('a', options)));

  await createAccount({ id: 'key', label: 'key', provider: 'codex' }, options);
  await importCodexAuthText('key', JSON.stringify({ OPENAI_API_KEY: 'sk-synthetic' }), options);
  await assert.rejects(() => moveCodexLogin('key', destination, options), /copied to another machine as it is/);
});

test('a refused renewal moves nothing', async (t) => {
  const options = await sandbox(t);
  await account(options);
  const destination = path.join(options.home, 'codex-auth-a.json');
  await assert.rejects(() => moveCodexLogin('a', destination, {
    ...options,
    fetch: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'refresh_token_reused' } }) })
  }), /another copy/);
  await assert.rejects(() => fs.access(destination));
  assert.equal((await getAccount('a', options)).movedAt, undefined);
});

test('a copy older than a renewal made here is refused, and a moved login cannot be restored from backup', async (t) => {
  const options = await sandbox(t);
  await account(options);
  const stale = codex('one');
  await ensureCodexAccessToken('a', { ...options, forceRefresh: true, fetch: tokenEndpoint([]) });
  assert.equal((await readRenewals('a', options)).at(-1).outcome, 'renewed');

  const before = await fs.readFile(path.join(codexHome('a', options), 'auth.json'));
  await assert.rejects(() => importCodexAuthText('a', stale, options), (error) => {
    assert.equal(error.code, 'LOGIN_ALREADY_RENEWED');
    assert.match(error.message, /older copy.*Nothing was changed/);
    assert.doesNotMatch(error.message, /synthetic-refresh/);
    return true;
  });
  assert.deepEqual(await fs.readFile(path.join(codexHome('a', options), 'auth.json')), before);

  // The newest copy, and a later generation from another machine, are accepted.
  await importCodexAuthText('a', codex('two'), options);
  await importCodexAuthText('a', codex('three'), options);

  const destination = path.join(options.home, 'codex-auth-a.json');
  await moveCodexLogin('a', destination, { ...options, agentProcesses: [{ name: 'codex', pid: 7 }] });
  const backup = path.join(options.home, 'backup.json');
  await fs.writeFile(backup, codex('three'));
  await assert.rejects(() => recoverAccountCredential('a', backup, options), /moved to another device/);

  // Bringing the login back from the other machine makes the account usable again.
  await importCodexAuthText('a', codex('four'), options);
  assert.equal(await isSignedIn('a', options), true);
  assert.equal((await getAccount('a', options)).movedAt, undefined);
});
