import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  accountsRoot, claudeHome, codexHome, createAccount, getAccount, importCodexAuthText,
  isClaudeSignedIn, isSignedIn, listAccounts, moveAccount,
  readQuotaCache, recoverAccountCredential, updateAccount, writeClaudeCredential
} from '../src/index.js';

async function sandbox(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-recovery-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, defaultCodexHome: path.join(home, 'live-codex'),
    defaultClaudeHome: path.join(home, 'live-claude'), agentProcesses: [],
    fetch: async () => { throw new Error('Unexpected network request'); } };
}
const jwt = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
function codex(id) {
  const identity = { sub: `user-${id}`, email: `${id}@example.com`,
    'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${id}` } };
  return JSON.stringify({ tokens: { access_token: jwt({ ...identity, exp: 1 }),
    id_token: jwt(identity), refresh_token: `synthetic-refresh-${id}`, account_id: `workspace-${id}` } });
}
const profile = (id) => ({ accountUuid: `user-${id}`, emailAddress: `${id}@example.com`, organizationUuid: `org-${id}` });
const wireProfile = (id) => ({ account: { uuid: `user-${id}`, email: `${id}@example.com` }, organization: { uuid: `org-${id}` } });
const credentialFile = (provider, id, options) => provider === 'codex'
  ? path.join(codexHome(id, options), 'auth.json') : path.join(claudeHome(id, options), '.credentials.json');
async function add(provider, id, options) {
  await createAccount({ id, provider, label: 'Label ' + id }, options);
  if (provider === 'codex') await importCodexAuthText(id, codex(id), options);
  else await writeClaudeCredential(id, { accessToken: `synthetic-access-${id}`, refreshToken: `synthetic-refresh-${id}`, expiresAt: 1 }, profile(id), options);
}

for (const provider of ['codex', 'claude']) {
  test(`${provider}: recovery repairs the same card, archives the replaced login, and never writes live credentials or rotates tokens`, async (t) => {
    const options = await sandbox(t);
    await add(provider, 'original', options);
    await add(provider, 'other', options);
    const beforeAccount = await getAccount('original', options);
    const file = credentialFile(provider, 'original', options);
    const candidate = path.join(options.home, 'selected-backup.json');
    const original = await fs.readFile(file);
    await fs.writeFile(candidate, original);
    const wrong = await fs.readFile(credentialFile(provider, 'other', options));
    await fs.writeFile(file, wrong);
    if (provider === 'claude') await fs.copyFile(path.join(claudeHome('other', options), '.claude.json'), path.join(claudeHome('original', options), '.claude.json'));
    const live = provider === 'codex' ? options.defaultCodexHome : options.defaultClaudeHome;
    await fs.mkdir(live);
    const liveFile = path.join(live, provider === 'codex' ? 'auth.json' : '.credentials.json');
    await fs.writeFile(liveFile, wrong);
    const cache = path.join(beforeAccount.dir, 'quota.json');
    await fs.writeFile(cache, JSON.stringify({ requiresSignIn: true, email: 'other@example.com' }));
    let requests = 0;
    const auth = await recoverAccountCredential('original', candidate, { ...options, fetch: async (url, request) => {
      requests++;
      assert.match(String(url), /profile/);
      assert.equal(request.method || 'GET', 'GET');
      assert.equal(request.headers.Authorization, 'Bearer synthetic-access-original');
      return { ok: true, json: async () => wireProfile('original') };
    } });
    assert.equal(requests, provider === 'claude' ? 1 : 0);
    assert.equal(auth.claims?.email || auth.email, 'original@example.com');
    assert.deepEqual(await fs.readFile(liveFile), wrong);
    assert.deepEqual(await fs.readFile(candidate), original);
    const after = await getAccount('original', options);
    assert.equal(after.id, beforeAccount.id);
    assert.equal(after.label, beforeAccount.label);
    assert.deepEqual(after.credentialIdentity, beforeAccount.credentialIdentity);
    assert.equal((await listAccounts(options)).length, 2);
    assert.equal(await readQuotaCache('original', options), null);
    assert.equal(await (provider === 'codex' ? isSignedIn : isClaudeSignedIn)('original', options), true);
    const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
    const backup = path.join(accountsRoot(options), 'credential-backups', digest(path.resolve(file)), digest(wrong) + '.json');
    assert.deepEqual(await fs.readFile(backup), wrong);
  });

  test(`${provider}: wrong-account and malformed recovery files leave login, registry and cache untouched`, async (t) => {
    const options = await sandbox(t);
    await add(provider, 'original', options);
    await add(provider, 'other', options);
    const file = credentialFile(provider, 'original', options);
    const candidate = path.join(options.home, 'backup.json');
    const before = await fs.readFile(file);
    const registry = await fs.readFile(path.join(accountsRoot(options), 'accounts.json'));
    const cache = path.join((await getAccount('original', options)).dir, 'quota.json');
    await fs.writeFile(cache, '{"requiresSignIn":true}');
    for (const bytes of ['not JSON', '[]', '{}', await fs.readFile(credentialFile(provider, 'other', options))]) {
      await fs.writeFile(candidate, bytes);
      await assert.rejects(() => recoverAccountCredential('original', candidate, { ...options,
        fetch: async () => ({ ok: true, json: async () => wireProfile('other') }) }));
      assert.deepEqual(await fs.readFile(file), before);
      assert.deepEqual(await fs.readFile(path.join(accountsRoot(options), 'accounts.json')), registry);
      assert.equal(await fs.readFile(cache, 'utf8'), '{"requiresSignIn":true}');
    }
  });

  test(`${provider}: cancelled or oversized recovery does not replace a credential`, async (t) => {
    const options = await sandbox(t);
    await add(provider, 'original', options);
    const file = credentialFile(provider, 'original', options);
    const before = await fs.readFile(file);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => recoverAccountCredential('original', file, { ...options, signal: controller.signal }), { name: 'AbortError' });
    const large = path.join(options.home, 'large.json');
    await fs.writeFile(large, Buffer.alloc(1024 * 1024 + 1));
    await assert.rejects(() => recoverAccountCredential('original', large, options), /too large/);
    assert.deepEqual(await fs.readFile(file), before);
  });

  test(`${provider}: a verified backup can repair malformed old credential bytes without discarding them`, async (t) => {
    const options = await sandbox(t);
    await add(provider, 'original', options);
    const file = credentialFile(provider, 'original', options);
    const candidate = path.join(options.home, 'good-backup.json');
    await fs.copyFile(file, candidate);
    const malformed = Buffer.from('synthetic malformed old credential');
    await fs.writeFile(file, malformed);
    await recoverAccountCredential('original', candidate, { ...options,
      fetch: async () => ({ ok: true, json: async () => wireProfile('original') }) });
    assert.equal(await (provider === 'codex' ? isSignedIn : isClaudeSignedIn)('original', options), true);
    const digest = (value) => createHash('sha256').update(value).digest('hex');
    const backup = path.join(accountsRoot(options), 'credential-backups', digest(path.resolve(file)), digest(malformed) + '.json');
    assert.deepEqual(await fs.readFile(backup), malformed);
  });
}

test('Claude: unverifiable backup is not installed, refreshed, or mixed with an old profile', async (t) => {
  const options = await sandbox(t);
  await add('claude', 'original', options);
  const file = credentialFile('claude', 'original', options);
  const before = await fs.readFile(file);
  const config = path.join(claudeHome('original', options), '.claude.json');
  const configBefore = await fs.readFile(config);
  let requests = 0;
  await assert.rejects(() => recoverAccountCredential('original', file, { ...options, fetch: async (url) => {
    requests++;
    assert.match(String(url), /profile/);
    return { ok: false, status: 401 };
  } }), /Could not verify.*Nothing was replaced or refreshed/);
  assert.equal(requests, 1);
  assert.deepEqual(await fs.readFile(file), before);
  assert.deepEqual(await fs.readFile(config), configBefore);
});

test('Claude: profile/credential organization disagreement is rejected before writing', async (t) => {
  const options = await sandbox(t);
  await add('claude', 'original', options);
  const file = credentialFile('claude', 'original', options);
  const before = await fs.readFile(file);
  const value = JSON.parse(before);
  value.organizationUuid = 'org-different';
  const candidate = path.join(options.home, 'mixed.json');
  await fs.writeFile(candidate, JSON.stringify(value));
  await assert.rejects(() => recoverAccountCredential('original', candidate, { ...options,
    fetch: async () => ({ ok: true, json: async () => wireProfile('original') }) }), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  assert.deepEqual(await fs.readFile(file), before);
});

test('Claude: an external credential update during profile verification aborts recovery', async (t) => {
  const options = await sandbox(t);
  await add('claude', 'original', options);
  const file = credentialFile('claude', 'original', options);
  const candidate = path.join(options.home, 'backup.json');
  await fs.copyFile(file, candidate);
  const external = JSON.parse(await fs.readFile(file));
  external.claudeAiOauth.accessToken = 'synthetic-newer-external-access';
  const bytes = Buffer.from(JSON.stringify(external));
  await assert.rejects(() => recoverAccountCredential('original', candidate, { ...options, fetch: async () => {
    await fs.writeFile(file, bytes);
    return { ok: true, json: async () => wireProfile('original') };
  } }), { code: 'CREDENTIAL_CHANGED' });
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('account order is machine-global metadata, preserving identities and concurrent registry updates', async (t) => {
  const options = await sandbox(t);
  await add('codex', 'one', options);
  await add('claude', 'claude', options);
  await add('codex', 'two', options);
  await add('codex', 'three', options);
  const before = await fs.readFile(credentialFile('codex', 'three', options));
  const identity = (await getAccount('three', options)).credentialIdentity;
  await Promise.all([moveAccount('three', 'one', options), updateAccount('three', { label: 'Updated name' }, options)]);
  assert.deepEqual((await listAccounts({ home: options.home, provider: 'codex' })).map(a => a.id), ['three', 'one', 'two']);
  await moveAccount('three', 'two', { ...options, after: true });
  assert.deepEqual((await listAccounts({ ...options, provider: 'codex' })).map(a => a.id), ['one', 'two', 'three']);
  const updated = await getAccount('three', options);
  assert.equal(updated.label, 'Updated name');
  assert.deepEqual(updated.credentialIdentity, identity);
  assert.deepEqual(await fs.readFile(credentialFile('codex', 'three', options)), before);
  const registry = await fs.readFile(path.join(accountsRoot(options), 'accounts.json'));
  await assert.rejects(() => moveAccount('one', 'claude', options), /same provider/);
  await assert.rejects(() => moveAccount('missing', 'one', options), /still exist/);
  await assert.rejects(() => moveAccount('../outside', 'one', options));
  await moveAccount('one', 'one', options);
  assert.deepEqual(await fs.readFile(path.join(accountsRoot(options), 'accounts.json')), registry);
});
