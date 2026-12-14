import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import {
  activateCodexAccount, activateClaudeAccount, accountsRoot, claudeHome, codexHome,
  consolidateDuplicateAccount, createAccount, ensureClaudeAccessToken, ensureCodexAccessToken,
  getClaudeUsage, getCodexUsage, importCodexAuthText, isClaudeSignedIn, isSignedIn,
  listAccounts, readClaudeAuth, readCodexAuth, removeAccount, syncActiveClaudeAccount, syncActiveCodexAccount,
  writeClaudeCredential, writeCodexTokens
} from '../src/index.js';
import { backupCredential, replaceCredential, withCredentialTransaction } from '../src/accounts/credential-safety.js';

// Only synthetic tokens and isolated homes. No real accounts or network calls.
async function sandbox(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-credential-safety-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, defaultCodexHome: path.join(home, 'live-codex'),
    defaultClaudeHome: path.join(home, 'live-claude'), agentProcesses: [],
    fetch: async () => { throw new Error('Unexpected network request'); } };
}

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function codex(id, generation = 'one', expired = false) {
  const identity = { sub: `user-${id}`, email: `${id}@example.com`,
    'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${id}` } };
  return JSON.stringify({ tokens: {
    access_token: jwt({ ...identity, exp: Math.floor(Date.now() / 1000) + (expired ? -3600 : 864000), generation }),
    refresh_token: `synthetic-${id}-${generation}`, id_token: jwt(identity), account_id: `workspace-${id}`
  } });
}

async function add(t, provider, id, expired = false) {
  const options = t;
  const account = await createAccount({ id, label: id, provider }, options);
  if (provider === 'codex') await importCodexAuthText(id, codex(id, 'one', expired), options);
  else await writeClaudeCredential(id, {
    accessToken: `synthetic-${id}-access`, refreshToken: `synthetic-${id}-refresh`,
    expiresAt: Date.now() + (expired ? -3600000 : 86400000)
  }, { emailAddress: `${id}@example.com`, accountUuid: `user-${id}`, organizationUuid: `org-${id}` }, options);
  return account;
}

async function installLive(provider, id, options) {
  const managed = provider === 'codex' ? codexHome(id, options) : claudeHome(id, options);
  const live = provider === 'codex' ? options.defaultCodexHome : options.defaultClaudeHome;
  await fs.mkdir(live, { recursive: true });
  const files = provider === 'codex' ? ['auth.json'] : ['.credentials.json', '.claude.json'];
  for (const file of files) await fs.copyFile(path.join(managed, file), path.join(live, file));
  return path.join(live, files[0]);
}

test('Codex switches with guarded sessions using only the incoming access token', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'old');
  await add(options, 'codex', 'incoming');
  const live = await installLive('codex', 'old', options);
  const oldFile = path.join(codexHome('old', options), 'auth.json');
  const incomingFile = path.join(codexHome('incoming', options), 'auth.json');
  const oldBytes = await fs.readFile(oldFile);
  const incomingBytes = await fs.readFile(incomingFile);
  const calls = [];
  await activateCodexAccount('incoming', {
    ...options,
    agentProcesses: [{ name: 'codex.exe', pid: 71, executablePath: 'synthetic-codex' }],
    scanAuthGuard: async () => true,
    fetch: async (url, request) => {
      calls.push({ url, request });
      assert.doesNotMatch(url, /oauth|token/);
      assert.equal(request.body, undefined);
      return { ok: true, status: 200, json: async () => ({
        account_id: 'workspace-incoming', email: 'incoming@example.com', plan_type: 'plus',
        rate_limit: { allowed: true, primary_window: { used_percent: 20 } }
      }) };
    }
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(await fs.readFile(live), incomingBytes);
  assert.deepEqual(await fs.readFile(incomingFile), incomingBytes);
  assert.deepEqual(await fs.readFile(oldFile), oldBytes);
});

for (const scenario of ['expired', 'rejected', 'network', 'wrong-identity', 'changed']) {
  test(`Codex guarded switch: ${scenario} cannot install an unchecked login or spend refresh tokens`, async (t) => {
    const options = await sandbox(t);
    await add(options, 'codex', 'old');
    await add(options, 'codex', 'incoming', scenario === 'expired');
    const live = await installLive('codex', 'old', options);
    const liveBytes = await fs.readFile(live);
    let calls = 0;
    const code = scenario === 'expired' || scenario === 'rejected' ? 'PROVIDER_RUNNING'
      : scenario === 'wrong-identity' ? 'ACCOUNT_IDENTITY_MISMATCH'
        : scenario === 'changed' ? 'CREDENTIAL_CHANGED' : 'NETWORK_ERROR';
    await assert.rejects(() => activateCodexAccount('incoming', {
      ...options,
      agentProcesses: [{ name: 'codex.exe', pid: 71, executablePath: 'synthetic-codex' }],
      scanAuthGuard: async () => true,
      fetch: async (url) => {
        calls++;
        assert.doesNotMatch(url, /oauth|token/);
        if (scenario === 'network') throw Object.assign(new Error('Offline'), { code: 'NETWORK_ERROR' });
        if (scenario === 'rejected') return { ok: false, status: 401 };
        if (scenario === 'changed') await fs.writeFile(path.join(codexHome('incoming', options), 'auth.json'), codex('incoming', 'external'));
        return { ok: true, status: 200, json: async () => ({
          account_id: scenario === 'wrong-identity' ? 'workspace-other' : 'workspace-incoming',
          rate_limit: { allowed: true, primary_window: { used_percent: 20 } }
        }) };
      }
    }), (error) => error.code === code && (code !== 'PROVIDER_RUNNING' || error.requiresAllStopped === true));
    assert.equal(calls, scenario === 'expired' ? 0 : 1);
    assert.deepEqual(await fs.readFile(live), liveBytes);
  });
}

for (const provider of ['codex', 'claude']) {
  test(`${provider}: even guarded native clients block spending an idle account refresh token`, async (t) => {
    const options = await sandbox(t);
    await add(options, provider, 'idle', true);
    const ensure = provider === 'codex' ? ensureCodexAccessToken : ensureClaudeAccessToken;
    const native = { name: `${provider}.exe`, pid: 12345, executablePath: `C:\\synthetic\\${provider}.exe` };
    await assert.rejects(() => ensure('idle', { ...options, allowGuarded: true,
      agentProcesses: [native], scanAuthGuard: async () => true }), /still running/);
  });

  test(`${provider}: a live login change at the final process check aborts the switch`, async (t) => {
    const options = await sandbox(t);
    await add(options, provider, 'old');
    await add(options, provider, 'incoming');
    await add(options, provider, 'other');
    const live = await installLive(provider, 'old', options);
    let checks = 0;
    const switchOptions = { ...options, offline: true, listAgentProcesses: async () => {
      if (++checks === 2) await installLive(provider, 'other', options);
      return [];
    } };
    delete switchOptions.agentProcesses;
    const activate = provider === 'codex' ? activateCodexAccount : activateClaudeAccount;
    await assert.rejects(() => activate('incoming', switchOptions), { code: 'CREDENTIAL_CHANGED' });
    const otherHome = provider === 'codex' ? codexHome('other', options) : claudeHome('other', options);
    assert.deepEqual(await fs.readFile(live), await fs.readFile(path.join(otherHome, path.basename(live))));
  });

  test(`${provider}: live identity changed during process inspection cannot overwrite the outgoing login`, async (t) => {
    const options = await sandbox(t);
    await add(options, provider, 'old');
    await add(options, provider, 'other');
    await add(options, provider, 'incoming');
    await installLive(provider, 'old', options);
    const managed = provider === 'codex' ? codexHome('old', options) : claudeHome('old', options);
    const file = path.join(managed, provider === 'codex' ? 'auth.json' : '.credentials.json');
    const before = await fs.readFile(file);
    let checks = 0;
    const switchOptions = { ...options, listAgentProcesses: async () => {
      if (++checks === 1) await installLive(provider, 'other', options);
      return [];
    } };
    // Remove the static override so the process-check hook is exercised.
    delete switchOptions.agentProcesses;
    const activate = provider === 'codex' ? activateCodexAccount : activateClaudeAccount;
    await assert.rejects(() => activate('incoming', switchOptions), { code: 'CREDENTIAL_CHANGED' });
    assert.deepEqual(await fs.readFile(file), before);
  });

  test(`${provider}: a wrong-account managed credential blocks usage, switching, sync, and terminal sign-in`, async (t) => {
    const options = await sandbox(t);
    await add(options, provider, 'original');
    await add(options, provider, 'different');
    await installLive(provider, 'different', options);
    const homeFor = provider === 'codex' ? codexHome : claudeHome;
    const fileName = provider === 'codex' ? 'auth.json' : '.credentials.json';
    const wrong = await fs.readFile(path.join(homeFor('different', options), fileName));
    const target = path.join(homeFor('original', options), fileName);
    await fs.writeFile(target, wrong);
    if (provider === 'claude') await fs.copyFile(path.join(homeFor('different', options), '.claude.json'),
      path.join(homeFor('original', options), '.claude.json'));
    await fs.writeFile(path.join(accountsRoot(options), 'accounts', 'original', 'quota.json'), JSON.stringify({
      email: 'different@example.com', fetchedAt: new Date().toISOString(), windows: [{ remainingPercent: 90 }]
    }));
    const getUsage = provider === 'codex' ? getCodexUsage : getClaudeUsage;
    for (const offline of [false, true]) {
      const usage = await getUsage('original', { ...options, offline });
      assert.equal(usage.identityMismatch, true);
      assert.deepEqual(usage.windows, []);
      assert.equal(usage.email, undefined);
    }
    for (const action of provider === 'codex'
      ? [activateCodexAccount, syncActiveCodexAccount, ensureCodexAccessToken, isSignedIn]
      : [activateClaudeAccount, syncActiveClaudeAccount, ensureClaudeAccessToken, isClaudeSignedIn]) {
      await assert.rejects(() => action('original', options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
    }
    await assert.rejects(() => consolidateDuplicateAccount('different', 'original', options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
    assert.deepEqual(await fs.readFile(target), wrong, 'preserve evidence; no automatic repair with the wrong login');
    assert.equal((await listAccounts(options)).find(a => a.id === 'original').email, 'original@example.com');
  });

  test(`${provider}: a native write during refresh is preserved and the new rotated token is archived`, async (t) => {
    const options = await sandbox(t);
    await add(options, provider, 'idle', true);
    const managed = provider === 'codex' ? codexHome('idle', options) : claudeHome('idle', options);
    const file = path.join(managed, provider === 'codex' ? 'auth.json' : '.credentials.json');
    const initial = await fs.readFile(file);
    const external = provider === 'codex' ? Buffer.from(codex('other')) : Buffer.from(JSON.stringify({
      claudeAiOauth: { accessToken: 'external-access', refreshToken: 'external-refresh' }, organizationUuid: 'org-other'
    }));
    const refreshOptions = { ...options, fetch: async () => {
      await fs.writeFile(file, external);
      const payload = provider === 'codex' ? {
        access_token: JSON.parse(codex('idle', 'rotated')).tokens.access_token, refresh_token: 'rotated-synthetic-token'
      } : { access_token: 'rotated-access', refresh_token: 'rotated-synthetic-token', expires_in: 28800 };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    } };
    const ensure = provider === 'codex' ? ensureCodexAccessToken : ensureClaudeAccessToken;
    await assert.rejects(() => ensure('idle', refreshOptions), { code: 'CREDENTIAL_CHANGED' });
    assert.deepEqual(await fs.readFile(file), external);
    const files = await fs.readdir(path.join(accountsRoot(options), 'credential-backups'), { recursive: true });
    const snapshots = await Promise.all(files.filter(f => f.endsWith('.json')).map(f =>
      fs.readFile(path.join(accountsRoot(options), 'credential-backups', f))));
    assert.ok(snapshots.some(bytes => bytes.equals(initial)));
    assert.ok(snapshots.some(bytes => bytes.includes('rotated-synthetic-token')));
  });
}

test('concurrent account switches finish in order without changing managed account identities', async (t) => {
  const options = await sandbox(t);
  for (const id of ['old', 'one', 'two']) await add(options, 'codex', id);
  await installLive('codex', 'old', options);
  const snapshots = new Map(await Promise.all(['old', 'one', 'two'].map(async id =>
    [id, await fs.readFile(path.join(codexHome(id, options), 'auth.json'))])));
  let release;
  let ready;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { ready = resolve; });
  let checks = 0;
  const firstOptions = { ...options, offline: true, listAgentProcesses: async () => {
    if (++checks === 1) { ready(); await gate; }
    return [];
  } };
  delete firstOptions.agentProcesses;
  const first = activateCodexAccount('one', firstOptions);
  await started;
  const second = activateCodexAccount('two', { ...options, offline: true });
  release();
  await Promise.all([first, second]);
  assert.equal((await readCodexAuth(options.defaultCodexHome)).accountId, 'workspace-two');
  for (const [id, bytes] of snapshots) assert.deepEqual(await fs.readFile(path.join(codexHome(id, options), 'auth.json')), bytes);
});

test('credential transactions are reentrant but serialize concurrent top-level operations', async (t) => {
  const options = await sandbox(t);
  const events = [];
  let release;
  let started;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const first = withCredentialTransaction('codex', async () => {
    events.push('first');
    await withCredentialTransaction('codex', async () => events.push('nested'), options);
    started();
    await gate;
    events.push('first-done');
  }, options);
  await ready;
  const second = withCredentialTransaction('codex', async () => events.push('second'), options);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(events, ['first', 'nested']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first', 'nested', 'first-done', 'second']);
});

test('credential transaction lock also serializes a separate editor process', async (t) => {
  const options = await sandbox(t);
  const moduleUrl = new URL('../src/accounts/credential-safety.js', import.meta.url).href;
  const script = `import {withCredentialTransaction} from ${JSON.stringify(moduleUrl)};
    await withCredentialTransaction('codex', async () => {process.stdout.write('locked\\n');
      await new Promise(r => process.stdin.once('data', r));}, ${JSON.stringify({ home: options.home })});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, 'exit');
  await once(child.stdout, 'data');
  let entered = false;
  const pending = withCredentialTransaction('codex', async () => { entered = true; }, options);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(entered, false);
  child.stdin.end('release');
  await pending;
  const [code] = await exited;
  assert.equal(code, 0);
  assert.equal(entered, true);
});

test('backups retain distinct generations, deduplicate content, and survive account purge', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  const file = path.join(codexHome('sample', options), 'auth.json');
  const original = await fs.readFile(file);
  const first = await backupCredential(file, options);
  assert.equal(await backupCredential(file, options), first);
  await importCodexAuthText('sample', codex('sample', 'two'), options);
  const next = await fs.readFile(file);
  const second = await backupCredential(file, options);
  assert.notEqual(first, second);
  await removeAccount('sample', { ...options, purge: true });
  assert.deepEqual(await fs.readFile(first), original);
  assert.deepEqual(await fs.readFile(second), next);
  if (process.platform !== 'win32') assert.equal((await fs.stat(first)).mode & 0o777, 0o600);
});

test('mixed Codex token identities and wrong-user refresh results are rejected without writes', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  const home = codexHome('sample', options);
  const file = path.join(home, 'auth.json');
  const initial = await fs.readFile(file);
  const wrong = JSON.parse(codex('other')).tokens;
  await assert.rejects(() => writeCodexTokens(home, {
    accessToken: wrong.access_token, refreshToken: wrong.refresh_token, idToken: wrong.id_token
  }, options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  const mixed = JSON.parse(codex('sample'));
  mixed.tokens.id_token = wrong.id_token;
  await assert.rejects(() => importCodexAuthText('sample', JSON.stringify(mixed), options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  assert.deepEqual(await fs.readFile(file), initial);
});

test('malformed credentials are not replaced by a token write', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  const home = codexHome('sample', options);
  const file = path.join(home, 'auth.json');
  await fs.writeFile(file, '{invalid synthetic credential');
  await assert.rejects(() => writeCodexTokens(home, { accessToken: 'new', refreshToken: 'new' }, options), /parse/);
  assert.equal(await fs.readFile(file, 'utf8'), '{invalid synthetic credential');
});

test('replace refuses a changed destination and preserves both stored and incoming generations', async (t) => {
  const options = await sandbox(t);
  const file = path.join(options.home, 'synthetic.json');
  await fs.writeFile(file, 'original');
  await assert.rejects(() => replaceCredential(file, 'new', options, Buffer.from('stale')), { code: 'CREDENTIAL_CHANGED' });
  assert.equal(await fs.readFile(file, 'utf8'), 'original');
  await replaceCredential(file, 'new', options, Buffer.from('original'));
  assert.equal(await fs.readFile(await backupCredential(file, options, Buffer.from('original')), 'utf8'), 'original');
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
});

test('Codex usage identity must match the token before a response is cached', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  const usage = await getCodexUsage('sample', { ...options, fetch: async () => ({
    ok: true, status: 200, json: async () => ({ account_id: 'workspace-other',
      email: 'other@example.com', rate_limit: { primary_window: { used_percent: 5 } } })
  }) });
  assert.equal(usage.identityMismatch, true);
  assert.deepEqual(usage.windows, []);
  assert.equal(usage.email, undefined);
  assert.equal((await readCodexAuth(codexHome('sample', options))).claims.email, 'sample@example.com');
});

test('an old unbound usage cache cannot display another identity while offline', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  await fs.writeFile(path.join(accountsRoot(options), 'accounts', 'sample', 'quota.json'), JSON.stringify({
    accountId: 'sample', email: 'other@example.com', fetchedAt: new Date().toISOString(),
    windows: [{ remainingPercent: 10 }]
  }));
  assert.equal(await getCodexUsage('sample', { ...options, offline: true }), null);
});

test('a known account cannot adopt an opaque login without verifiable user identity', async (t) => {
  const options = await sandbox(t);
  await add(options, 'codex', 'sample');
  const file = path.join(codexHome('sample', options), 'auth.json');
  const original = await fs.readFile(file);
  await assert.rejects(() => importCodexAuthText('sample', JSON.stringify({ tokens: {
    access_token: 'opaque-access', refresh_token: 'opaque-refresh'
  } }), options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  assert.deepEqual(await fs.readFile(file), original);
});

test('Claude credential/profile organization mismatch cannot masquerade as a signed-in account', async (t) => {
  const options = await sandbox(t);
  await add(options, 'claude', 'sample');
  const home = claudeHome('sample', options);
  const file = path.join(home, '.claude.json');
  const config = JSON.parse(await fs.readFile(file, 'utf8'));
  config.oauthAccount.organizationUuid = 'org-different';
  await fs.writeFile(file, JSON.stringify(config));
  await assert.rejects(() => readClaudeAuth(home, options), { code: 'ACCOUNT_IDENTITY_MISMATCH' });
  const usage = await getClaudeUsage('sample', options);
  assert.equal(usage.identityMismatch, true);
  assert.deepEqual(usage.windows, []);
});

test('linked managed provider homes cannot redirect an import into the live login', async (t) => {
  const options = await sandbox(t);
  const { dir } = await createAccount({ id: 'sample', label: 'Sample' }, options);
  const live = options.defaultCodexHome;
  await fs.mkdir(live);
  const original = codex('live');
  await fs.writeFile(path.join(live, 'auth.json'), original);
  try {
    await fs.symlink(live, path.join(dir, 'codex-home'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('Directory links unavailable');
    throw error;
  }
  await assert.rejects(() => importCodexAuthText('sample', codex('sample'), options), /real directory/);
  assert.equal(await fs.readFile(path.join(live, 'auth.json'), 'utf8'), original);
});
