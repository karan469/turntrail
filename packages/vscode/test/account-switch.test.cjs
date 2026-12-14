const assert = require('node:assert/strict');
const test = require('node:test');
const { switchWithProcessRecovery } = require('../src/account-switch.cjs');

function fixture() {
  const account = { id: 'incoming', label: 'Example', provider: 'codex' };
  const process = { pid: 7, name: 'codex.exe' };
  const calls = { warnings: [], stops: [], queues: [], activations: [] };
  const api = {
    async listAgentProcesses() { return [process]; },
    matchingAgentProcesses(_provider, processes) { return processes; },
    async unguardedAgentProcesses() { return []; },
    classifyAgentProcesses(_provider, processes) { return processes; },
    async activateCodexAccount(id) { calls.activations.push(id); return { target: 'synthetic' }; },
    async terminateAgentProcesses(provider, options) { calls.stops.push({ provider, ...options }); return { remaining: [] }; }
  };
  const options = {
    window: {
      async withProgress(_options, action) { return action(); },
      async showWarningMessage(...args) { calls.warnings.push(args); return undefined; }
    },
    progressLocation: { Window: 1, Notification: 2 },
    async queueSwitch(...args) { calls.queues.push(args); }
  };
  return { account, api, options, calls, process };
}

test('guarded seamless activation never stops a process or opens a dialog', async () => {
  const f = fixture();
  const result = await switchWithProcessRecovery(f.account, f.api, f.options);
  assert.equal(result.running, true);
  assert.deepEqual(f.calls.activations, ['incoming']);
  assert.deepEqual(f.calls.stops, []);
  assert.deepEqual(f.calls.warnings, []);
});

function needsRenewal() {
  return Object.assign(new Error('Provider must stop'), { code: 'PROVIDER_RUNNING', requiresAllStopped: true });
}

test('a late strict renewal blocker offers one-click stop even when every client is guarded', async () => {
  const f = fixture();
  let attempts = 0;
  f.api.activateCodexAccount = async (id) => {
    f.calls.activations.push(id);
    if (++attempts === 1) throw needsRenewal();
    return { target: 'synthetic' };
  };
  f.options.window.showWarningMessage = async (...args) => { f.calls.warnings.push(args); return args[2]; };
  const result = await switchWithProcessRecovery(f.account, f.api, f.options);
  assert.ok(result);
  assert.equal(result.running, false);
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls.stops, [{ provider: 'codex', onlyUnguarded: false }]);
  const warning = f.calls.warnings[0];
  assert.equal(warning[2], 'Stop Codex & ChatGPT and switch');
  assert.match(warning[1].detail, /Active tasks.*interrupted/);
  assert.match(warning[1].detail, /unrelated ChatGPT installations stay open/);
});

test('cancelling the stop dialog leaves all processes and credentials alone', async () => {
  const f = fixture();
  f.api.activateCodexAccount = async () => { throw needsRenewal(); };
  assert.equal(await switchWithProcessRecovery(f.account, f.api, f.options), undefined);
  assert.deepEqual(f.calls.stops, []);
  assert.deepEqual(f.calls.queues, []);
});

test('waiting for a strict blocker queues an all-process wait without killing anything', async () => {
  const f = fixture();
  f.api.activateCodexAccount = async () => { throw needsRenewal(); };
  f.options.window.showWarningMessage = async () => 'Wait for me to close them';
  assert.equal(await switchWithProcessRecovery(f.account, f.api, f.options), undefined);
  assert.equal(f.calls.queues[0][2].waitForAll, true);
  assert.deepEqual(f.calls.stops, []);
});

test('unguarded Codex fallback stops the desktop host too instead of just its respawning child', async () => {
  const f = fixture();
  f.api.unguardedAgentProcesses = async () => [f.process];
  f.options.window.showWarningMessage = async (_message, _options, stop) => stop;
  assert.ok(await switchWithProcessRecovery(f.account, f.api, f.options));
  assert.deepEqual(f.calls.stops, [{ provider: 'codex', onlyUnguarded: false }]);
});

test('a respawning client queues a guarded all-process wait, not another termination loop', async () => {
  const f = fixture();
  f.api.unguardedAgentProcesses = async () => [f.process];
  f.options.window.showWarningMessage = async (_message, _options, stop) => stop;
  f.api.terminateAgentProcesses = async () => ({ remaining: [f.process] });
  assert.equal(await switchWithProcessRecovery(f.account, f.api, f.options), undefined);
  assert.equal(f.calls.queues[0][2].waitForAll, true);
  assert.deepEqual(f.calls.activations, []);
});

for (const code of ['ACCOUNT_IDENTITY_MISMATCH', 'AUTH_EXPIRED', 'NETWORK_ERROR']) {
  test(`${code} never offers to kill clients as an authentication workaround`, async () => {
    const f = fixture();
    f.api.activateCodexAccount = async () => { throw Object.assign(new Error('Rejected'), { code }); };
    await assert.rejects(() => switchWithProcessRecovery(f.account, f.api, f.options), { code });
    assert.deepEqual(f.calls.warnings, []);
    assert.deepEqual(f.calls.stops, []);
  });
}

test('a process inspection failure is not mistaken for an empty process list', async () => {
  const f = fixture();
  f.api.listAgentProcesses = async () => { throw new Error('Inspection denied'); };
  await assert.rejects(() => switchWithProcessRecovery(f.account, f.api, f.options), /Inspection denied/);
  assert.deepEqual(f.calls.activations, []);
});

test('termination failure never retries the activation', async () => {
  const f = fixture();
  f.api.unguardedAgentProcesses = async () => [f.process];
  f.options.window.showWarningMessage = async (_message, _options, stop) => stop;
  f.api.terminateAgentProcesses = async () => { throw new Error('Access denied'); };
  await assert.rejects(() => switchWithProcessRecovery(f.account, f.api, f.options), /Access denied/);
  assert.deepEqual(f.calls.activations, []);
});

test('a second racing blocker queues the switch instead of repeatedly killing processes', async () => {
  const f = fixture();
  f.api.activateCodexAccount = async () => { f.calls.activations.push('incoming'); throw needsRenewal(); };
  f.options.window.showWarningMessage = async (_message, _options, stop) => stop;
  assert.equal(await switchWithProcessRecovery(f.account, f.api, f.options), undefined);
  assert.equal(f.calls.activations.length, 2);
  assert.equal(f.calls.stops.length, 1);
  assert.equal(f.calls.queues[0][2].waitForAll, true);
});

test('Claude renewal recovery uses Claude-only all-process termination', async () => {
  const f = fixture();
  f.account.provider = 'claude';
  let attempts = 0;
  f.api.activateClaudeAccount = async () => {
    if (++attempts === 1) throw needsRenewal();
    return { target: 'synthetic' };
  };
  f.options.window.showWarningMessage = async (_message, _options, stop) => {
    assert.equal(stop, 'Stop Claude and switch');
    return stop;
  };
  assert.ok(await switchWithProcessRecovery(f.account, f.api, f.options));
  assert.deepEqual(f.calls.stops, [{ provider: 'claude', onlyUnguarded: false }]);
});
