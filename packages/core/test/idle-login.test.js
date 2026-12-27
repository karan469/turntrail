import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activateClaudeAccount, activateCodexAccount, claudeHome, codexHome, createAccount, ensureClaudeAccessToken,
  ensureCodexAccessToken, getAccount, getCodexUsage, importClaudeAuth, importCodexAuth, importCodexAuthText,
  readRenewals, renewalJournalPath, restoreClaudeBackup, restoreCodexBackup, syncActiveClaudeAccount,
  syncActiveCodexAccount, updateAccount, writeClaudeCredential
} from '../src/index.js';
import { inspectClients } from '../src/accounts/processes.js';

// Which running clients stop an idle account's login from being renewed. Only
// synthetic tokens, isolated homes, and a made-up /proc or Windows process reader.

const HOUR = 3600_000;
const UPTIME = 1_000_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function codexTokens(id, generation, expiresInHours) {
  const identity = { sub: `user-${id}`, email: `${id}@example.com`,
    'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${id}` } };
  return { access_token: jwt({ ...identity, exp: Math.floor((Date.now() + expiresInHours * HOUR) / 1000), generation }),
    refresh_token: `synthetic-${id}-${generation}`, id_token: jwt(identity), account_id: `workspace-${id}` };
}

const providers = {
  codex: {
    variable: 'CODEX_HOME', home: codexHome, files: ['auth.json'], ensure: ensureCodexAccessToken,
    activate: activateCodexAccount, restore: restoreCodexBackup, sync: syncActiveCodexAccount, adopt: importCodexAuth,
    signIn: (id, options, hours) => importCodexAuthText(id, JSON.stringify({ tokens: codexTokens(id, 'one', hours) }), options),
    renewed: () => codexTokens('idle', 'two', 240)
  },
  claude: {
    variable: 'CLAUDE_CONFIG_DIR', home: claudeHome, files: ['.credentials.json', '.claude.json'], ensure: ensureClaudeAccessToken,
    activate: activateClaudeAccount, restore: restoreClaudeBackup, sync: syncActiveClaudeAccount, adopt: importClaudeAuth,
    signIn: (id, options, hours) => writeClaudeCredential(id, {
      accessToken: `synthetic-${id}-access`, refreshToken: `synthetic-${id}-one`, expiresAt: Date.now() + hours * HOUR
    }, { emailAddress: `${id}@example.com`, accountUuid: `user-${id}`, organizationUuid: `org-${id}` }, options),
    renewed: () => ({ access_token: 'renewed-access', refresh_token: 'synthetic-idle-two', expires_in: 28800 })
  }
};

for (const platform of ['linux', 'win32']) for (const [name, provider] of Object.entries(providers)) {
  // An expired `idle` account, and `live` signed in to the default home.
  async function setup(t, { idle = {}, live = { lastUsedAt: ago(5) }, idleExpiresIn = -1 } = {}) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-idle-login-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const stock = path.join(home, `stock-${name}`);
    const windows = new Map();
    const options = { home, platform, windows,
      ...(platform === 'win32'
        ? { windowsClients: async (pids) => pids.map((pid) => windows.get(pid)).filter(Boolean) }
        : { procRoot: path.join(home, 'proc') }),
      defaultCodexHome: stock, defaultClaudeHome: stock, agentProcesses: [], requests: [] };
    options.fetch = async (url, request) => {
      options.requests.push(String(request?.body || ''));
      return { ok: true, status: 200, text: async () => JSON.stringify(provider.renewed()) };
    };
    for (const id of ['idle', 'live']) {
      await createAccount({ id, label: id, provider: name }, options);
      await provider.signIn(id, options, id === 'idle' ? idleExpiresIn : 24);
    }
    await fs.mkdir(stock, { recursive: true });
    for (const file of provider.files) await fs.copyFile(path.join(provider.home('live', options), file), path.join(stock, file));
    await updateAccount('idle', idle, options);
    await updateAccount('live', live, options);
    return { options, stock };
  }

  async function run(options, pid, { startedHoursAgo = 1, env = {}, unreadable = false } = {}) {
    options.agentProcesses.push({ pid, name, executablePath: `/synthetic/${name}` });
    if (unreadable) return;
    if (platform === 'win32') {
      options.windows.set(pid, { pid, env, userHome: env.HOME, startedAt: Date.now() - startedHoursAgo * HOUR });
      return;
    }
    const dir = path.join(options.procRoot, String(pid));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(options.procRoot, 'uptime'), `${UPTIME}.00 1.00\n`);
    await fs.writeFile(path.join(dir, 'environ'), Object.entries(env).map(([key, value]) => `${key}=${value}\0`).join(''));
    const ticks = Math.round((UPTIME - startedHoursAgo * 3600) * 100);
    await fs.writeFile(path.join(dir, 'stat'), `${pid} (a (odd) name) S ${Array(18).fill(0).join(' ')} ${ticks} 0 0\n`);
  }

  async function copyOf(source, options) {
    const target = path.join(options.home, 'sign-in');
    await fs.cp(source, target, { recursive: true });
    return target;
  }

  const renews = async (options) => {
    await provider.ensure('idle', options);
    assert.equal(options.requests.length, 1);
    assert.match(options.requests[0], /synthetic-idle-one/);
  };
  const blocks = async (options) => {
    await assert.rejects(() => provider.ensure('idle', options), (error) =>
      error.code === 'PROVIDER_RUNNING' && error.requiresAllStopped === true && /may hold this account's login/.test(error.message));
    assert.equal(options.requests.length, 0, 'no refresh token was sent');
  };

  test(`${name} on ${platform}: a client started after the switch away does not block an idle login`, async (t) => {
    const { options, stock } = await setup(t, { idle: { lastUsedAt: ago(9) } });
    await run(options, 11, { startedHoursAgo: 2, env: { [provider.variable]: stock } });
    await renews(options);
  });

  test(`${name} on ${platform}: a client open since before the switch still blocks it`, async (t) => {
    const { options, stock } = await setup(t, { idle: { lastUsedAt: ago(9) } });
    await run(options, 11, { startedHoursAgo: 2, env: { [provider.variable]: stock } });
    await run(options, 12, { startedHoursAgo: 7, env: { [provider.variable]: stock } });
    await blocks(options);
  });

  test(`${name} on ${platform}: a login never used in the default home is not held by the clients there`, async (t) => {
    const { options, stock } = await setup(t, { live: {} });
    await run(options, 11, { startedHoursAgo: 90, env: { [provider.variable]: stock } });
    await renews(options);
  });

  test(`${name} on ${platform}: after a switch, a login with no record of being live still needs newer clients`, async (t) => {
    // Accounts used by versions that did not record when a login was live.
    const { options, stock } = await setup(t);
    await run(options, 11, { startedHoursAgo: 7, env: { [provider.variable]: stock } });
    await blocks(options);
  });

  test(`${name} on ${platform}: only the account whose own home a client uses is held by it`, async (t) => {
    const other = await setup(t);
    await run(other.options, 11, { env: { [provider.variable]: provider.home('live', other.options) } });
    await renews(other.options);

    const own = await setup(t);
    await run(own.options, 11, { env: { [provider.variable]: provider.home('idle', own.options) } });
    await blocks(own.options);
  });

  test(`${name} on ${platform}: a client that cannot be placed blocks`, async (t) => {
    for (const client of [
      { unreadable: true },
      { env: {} },
      { env: { [provider.variable]: 'relative/home' } },
      { env: { [provider.variable]: '/somewhere/else' } }
    ]) {
      const { options } = await setup(t);
      await run(options, 11, client);
      await blocks(options);
    }
    // The same readable client proves nothing where Turntrail cannot read it.
    const { options, stock } = await setup(t);
    await run(options, 11, { env: { [provider.variable]: stock } });
    await blocks({ ...options, platform: 'darwin' });
    await blocks({ ...options, procRoot: undefined, windowsClients: undefined });
    await blocks({ ...options, procRoot: path.join(options.home, 'none'), windowsClients: async () => { throw new Error('blocked by policy'); } });
  });

  test(`${name} on ${platform}: a login in the default home that Turntrail did not put there last proves nothing`, async (t) => {
    // Turntrail last installed the idle account; the switch away happened elsewhere.
    const { options, stock } = await setup(t, { idle: { lastUsedAt: ago(3) }, live: { lastUsedAt: ago(5) } });
    await run(options, 11, { startedHoursAgo: 1, env: { [provider.variable]: stock } });
    await blocks(options);
  });

  test(`${name} on ${platform}: the account in the default home itself is never renewed beside a client`, async (t) => {
    const { options, stock } = await setup(t);
    for (const file of provider.files) await fs.copyFile(path.join(provider.home('idle', options), file), path.join(stock, file));
    await run(options, 11, { env: { [provider.variable]: stock } });
    options.allowActiveRefresh = true;
    await blocks(options);
  });

  test(`${name} on ${platform}: adopting, syncing, switching and undoing record when a login was live`, async (t) => {
    const { options, stock } = await setup(t, { idleExpiresIn: 240, live: {} });
    const seen = async (id) => (await getAccount(id, options));
    await provider.sync('live', options);
    assert.ok((await seen('live')).lastSeenActiveAt);
    await updateAccount('live', { lastSeenActiveAt: undefined }, options);
    await provider.adopt('live', stock, options);
    assert.ok((await seen('live')).lastSeenActiveAt);
    await updateAccount('live', { lastSeenActiveAt: undefined }, options);
    // A sign-in is imported from a temporary home, where no client uses it.
    await provider.adopt('idle', await copyOf(provider.home('idle', options), options), options);
    assert.equal((await seen('idle')).lastSeenActiveAt, undefined);

    await provider.activate('idle', { ...options, offline: true });
    const [idle, live] = [await seen('idle'), await seen('live')];
    assert.ok(Date.parse(live.lastSeenActiveAt) <= Date.parse(idle.lastUsedAt));

    await provider.restore(options);
    assert.ok(Date.parse((await seen('live')).lastUsedAt) >= Date.parse(idle.lastUsedAt));
  });

  test(`${name} on ${platform}: a renewal held back by a client is not logged, and earlier ones are kept`, async (t) => {
    const { options } = await setup(t);
    const spent = Array.from({ length: 50 }, (_, index) => ({
      at: ago(100 - index), finishedAt: ago(100 - index), provider: name, from: `from-${index}`, to: `to-${index}`, outcome: 'renewed'
    }));
    await fs.writeFile(renewalJournalPath('idle', options), JSON.stringify({ renewals: spent }));
    await run(options, 11, { unreadable: true });
    for (let attempt = 0; attempt < 3; attempt++) await blocks(options);
    assert.deepEqual(await readRenewals('idle', options), spent);

    // Entries earlier versions wrote for the same thing are dropped.
    const old = { at: ago(1), provider: name, from: 'x', outcome: 'failed', reason: 'PROVIDER_RUNNING' };
    await fs.writeFile(renewalJournalPath('idle', options), JSON.stringify({ renewals: [spent[0], old] }));
    options.agentProcesses.length = 0;
    await renews(options);
    assert.deepEqual((await readRenewals('idle', options)).map((entry) => entry.outcome), ['renewed', 'renewed']);
  });
}

test('an expired idle Codex account reads its limits while Codex runs as another account', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-idle-login-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const stock = path.join(home, '.codex');
  const procRoot = path.join(home, 'proc');
  await fs.mkdir(path.join(procRoot, '21'), { recursive: true });
  await fs.writeFile(path.join(procRoot, 'uptime'), `${UPTIME}.00 1.00\n`);
  await fs.writeFile(path.join(procRoot, '21', 'environ'), `HOME=${home}\0`);
  await fs.writeFile(path.join(procRoot, '21', 'stat'), `21 (codex) S ${Array(18).fill(0).join(' ')} ${(UPTIME - 3600) * 100} 0 0\n`);
  const options = { home, defaultCodexHome: stock, platform: 'linux', procRoot, agentProcesses: [{ pid: 21, name: 'codex' }] };
  for (const [id, hours, used] of [['idle', -1, 9], ['live', 200, 5]]) {
    await createAccount({ id, label: id, provider: 'codex' }, options);
    await providers.codex.signIn(id, options, hours);
    await updateAccount(id, { lastUsedAt: ago(used) }, options);
  }
  await fs.mkdir(stock, { recursive: true });
  await fs.copyFile(path.join(codexHome('live', options), 'auth.json'), path.join(stock, 'auth.json'));
  const before = await fs.readFile(path.join(stock, 'auth.json'));

  const usage = await getCodexUsage('idle', { ...options, force: true, fetch: async (url, request) => request?.body
    ? { ok: true, status: 200, text: async () => JSON.stringify(providers.codex.renewed()) }
    : { ok: true, status: 200, json: async () => ({ account_id: 'workspace-idle', email: 'idle@example.com', plan_type: 'plus',
      rate_limit: { allowed: true, primary_window: { used_percent: 20, limit_window_seconds: 18000 } } }) } });
  assert.equal(usage.staleReason, undefined);
  assert.equal(usage.windows[0].remainingPercent, 80);
  assert.deepEqual(await fs.readFile(path.join(stock, 'auth.json')), before, 'the login Codex is using is untouched');
});

test('the home and start time of a real process are read', { skip: !['win32', 'linux'].includes(process.platform) }, async (t) => {
  const home = path.join(os.tmpdir(), 'turntrail-héme-日本');
  const start = (env) => {
    const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill());
    return child;
  };
  const { CODEX_HOME, ...env } = process.env;
  const before = Date.now();
  const [custom, stock] = [start({ ...env, CODEX_HOME: home }), start(env)];
  await Promise.all([once(custom.stdout, 'data'), once(stock.stdout, 'data')]);

  const clients = await inspectClients('codex', [{ pid: custom.pid }, { pid: stock.pid }, { pid: 2 ** 31 - 1 }]);
  assert.equal(clients.size, 2);
  assert.equal(clients.get(custom.pid).home, home);
  assert.equal(clients.get(stock.pid).home, path.join(env.USERPROFILE && process.platform === 'win32' ? env.USERPROFILE : env.HOME, '.codex'));
  for (const { startedAt } of clients.values()) assert.ok(startedAt > before - 2000 && startedAt < Date.now() + 2000, String(startedAt - before));
});
