const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => this.listeners.push(listener);
  }
  fire(value) { for (const listener of this.listeners) listener(value); }
}
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'vscode') return { EventEmitter, authentication: {}, window: {} };
  return originalLoad.call(this, request, parent, isMain);
};
const { AccountsStore, AccountsWebview } = require('../src/accounts-view.cjs');
const { CopilotAccounts } = require('../src/copilot-accounts.cjs');
Module._load = originalLoad;

const registered = { id: 'octocat', provider: 'copilot', label: 'octocat', email: 'octocat', githubAccountId: '583231' };

function core(overrides = {}) {
  return async () => ({
    COPILOT_GITHUB_SCOPES: ['user:email'],
    getAccount: async (id) => (id === registered.id ? registered : undefined),
    ...overrides
  });
}

function session(id, label, accessToken = 'gho_example') {
  return { id: `s-${id}`, accessToken, scopes: ['user:email'], account: { id, label } };
}

function fakeAuthentication(options = {}) {
  const calls = [];
  return {
    calls,
    getAccounts: async () => options.accounts || [],
    getSession: async (provider, scopes, request) => {
      calls.push({ provider, scopes, request });
      return options.getSession ? options.getSession(request) : undefined;
    }
  };
}

test('a Copilot account reads as signed in only when the editor holds that GitHub account', async () => {
  const signedIn = fakeAuthentication({ getSession: () => session('583231', 'octocat') });
  const accounts = new CopilotAccounts(core(), { authentication: signedIn });
  assert.equal(await accounts.isSignedIn('octocat'), true);
  assert.deepEqual(await accounts.readAuth('octocat'), { accessToken: 'gho_example', login: 'octocat' });
  assert.deepEqual(signedIn.calls[0], {
    provider: 'github',
    scopes: ['user:email'],
    request: { account: { id: '583231', label: 'octocat' }, silent: true }
  }, 'usage reads never prompt');

  const otherAccount = new CopilotAccounts(core(), { authentication: fakeAuthentication({ getSession: () => session('999', 'someone') }) });
  assert.equal(await otherAccount.isSignedIn('octocat'), false);
  assert.equal(await otherAccount.readAuth('octocat'), undefined);

  const signedOut = new CopilotAccounts(core(), { authentication: fakeAuthentication() });
  assert.equal(await signedOut.isSignedIn('octocat'), false);
  assert.equal(await signedOut.isSignedIn('not-registered'), false);
});

test('concurrent reads for two GitHub accounts each get their own session', async () => {
  // Mimics the editor: an overlapping getSession call is merged into the one
  // in flight, whatever account it asked for.
  let inFlight;
  let concurrent = 0;
  let maxConcurrent = 0;
  const authentication = {
    getAccounts: async () => [],
    getSession: (provider, scopes, request) => {
      if (inFlight) return inFlight;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      inFlight = new Promise((resolve) => setTimeout(() => {
        concurrent--;
        inFlight = undefined;
        resolve(session(request.account.id, request.account.label, `token-${request.account.id}`));
      }, 5));
      return inFlight;
    }
  };
  const second = { id: 'hubot', provider: 'copilot', label: 'hubot', email: 'hubot', githubAccountId: '42' };
  const accounts = new CopilotAccounts(core({
    getAccount: async (id) => ({ octocat: registered, hubot: second })[id]
  }), { authentication });

  const [one, two, signedIn] = await Promise.all([
    accounts.readAuth('octocat'),
    accounts.readAuth('hubot'),
    accounts.isSignedIn('hubot')
  ]);
  assert.deepEqual(one, { accessToken: 'token-583231', login: 'octocat' });
  assert.deepEqual(two, { accessToken: 'token-42', login: 'hubot' });
  assert.equal(signedIn, true);
  assert.equal(maxConcurrent, 1);
});

test('an open GitHub sign-in never stalls silent reads, and waits for the ones in flight', async () => {
  const order = [];
  let finishSignIn;
  let finishSilent;
  const authentication = {
    getAccounts: async () => [],
    getSession: (provider, scopes, request) => {
      if (request.silent) {
        order.push('silent-start');
        return new Promise((resolve) => { finishSilent = () => resolve(session('583231', 'octocat')); });
      }
      order.push('interactive-start');
      return new Promise((resolve) => { finishSignIn = () => resolve(session('583231', 'octocat')); });
    }
  };
  const accounts = new CopilotAccounts(core(), { authentication });

  const firstRead = accounts.readAuth('octocat');
  await new Promise((resolve) => setImmediate(resolve));
  const signIn = accounts.signIn(registered);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['silent-start'], 'the sign-in waits for the silent read in flight');

  finishSilent();
  assert.equal((await firstRead).login, 'octocat');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['silent-start', 'interactive-start']);

  assert.equal(await accounts.readAuth('octocat'), undefined, 'a read during sign-in answers at once');
  assert.equal(await accounts.isSignedIn('octocat'), false);
  assert.deepEqual(order, ['silent-start', 'interactive-start']);

  finishSignIn();
  await signIn;
  const after = accounts.readAuth('octocat');
  await new Promise((resolve) => setImmediate(resolve));
  finishSilent();
  assert.equal((await after).login, 'octocat', 'silent reads resume once the sign-in ends');
});

test('signing a Copilot account in again asks for that GitHub account, and a new token after a refusal', async () => {
  const auth = fakeAuthentication({ getSession: () => session('583231', 'octocat') });
  const accounts = new CopilotAccounts(core(), { authentication: auth });
  await accounts.signIn(registered);
  assert.equal(auth.calls[0].request.createIfNone, true);
  await accounts.signIn(registered, { force: true });
  assert.ok(auth.calls[1].request.forceNewSession);
  assert.deepEqual(auth.calls[1].request.account, { id: '583231', label: 'octocat' });

  const wrong = new CopilotAccounts(core(), { authentication: fakeAuthentication({ getSession: () => session('999', 'someone') }) });
  await assert.rejects(wrong.signIn(registered), /signed in as "someone", not "octocat"/);
});

test('adding offers the editor GitHub accounts not yet listed, or a new sign-in', async () => {
  const picks = [];
  const auth = fakeAuthentication({
    accounts: [{ id: '583231', label: 'octocat' }, { id: '42', label: 'hubot' }],
    getSession: (request) => session(request.account?.id || '7', request.account?.label || 'monalisa')
  });
  const window = { showQuickPick: async (items) => { picks.push(items); return items[0]; } };
  const accounts = new CopilotAccounts(core(), { authentication: auth, window });
  const chosen = await accounts.chooseSession(new Set(['583231']));
  assert.deepEqual(picks[0].map((item) => item.label), ['$(github) hubot', '$(add) Sign in with another GitHub account…']);
  assert.equal(chosen.account.label, 'hubot');

  const another = new CopilotAccounts(core(), {
    authentication: auth,
    window: { showQuickPick: async (items) => items.at(-1) }
  });
  const fresh = await another.chooseSession();
  assert.equal(fresh.account.label, 'monalisa');
  assert.ok(auth.calls.at(-1).request.forceNewSession);

  const cancelled = new CopilotAccounts(core(), { authentication: auth, window: { showQuickPick: async () => undefined } });
  assert.equal(await cancelled.chooseSession(), undefined);
});

test('the accounts store shows Copilot usage with a borrowed token and never offers to switch it', async () => {
  const reads = [];
  const store = new AccountsStore(core({
    listAccounts: async ({ provider } = {}) => (provider === 'copilot' ? [registered] : []),
    activeCodexAccountId: async () => undefined,
    activeClaudeAccountId: async () => undefined,
    isSignedIn: async () => false,
    isClaudeSignedIn: async () => false,
    resumesAt: () => undefined,
    getCopilotUsage: async (id, options) => {
      reads.push({ id, auth: await options.readCopilotAuth(id) });
      return {
        accountId: id,
        fetchedAt: new Date().toISOString(),
        plan: 'individual',
        windows: [{ label: 'Premium requests', remainingPercent: 78.3, resetsAt: '2099-01-01T00:00:00.000Z', detail: '235 of 300 left' }]
      };
    }
  }), {
    copilot: { readAuth: async () => ({ accessToken: 'gho_example', login: 'octocat' }), isSignedIn: async () => true }
  });

  await store.reloadUsageOne('octocat', 'copilot', { force: true });
  assert.deepEqual(reads, [{ id: 'octocat', auth: { accessToken: 'gho_example', login: 'octocat' } }]);

  const model = await store.viewModel();
  const section = model.sections.find((item) => item.id === 'copilot');
  assert.equal(section.title, 'GitHub Copilot');
  const [row] = section.rows;
  assert.equal(row.switchable, false);
  assert.equal(row.active, false);
  assert.equal(row.signedIn, true);
  assert.equal(row.plan, 'Individual');
  assert.equal(row.remaining, 78.3);
  assert.deepEqual(row.windows, [{ label: 'Premium requests', remaining: 78.3, resetsAt: '2099-01-01T00:00:00.000Z', detail: '235 of 300 left' }]);
  assert.equal(row.health.id, 'healthy');
  assert.equal(await store.reloadActive('copilot'), undefined);
  assert.deepEqual(await store.summaries(), [], 'Copilot never claims the status bar as an account in use');
});

async function page() {
  const view = {
    visible: true,
    webview: { cspSource: 'vscode-resource:', options: {}, html: '', onDidReceiveMessage() {}, postMessage() {} },
    onDidChangeVisibility() {}
  };
  const store = { onDidChange() {}, viewModel: async () => ({ sections: [] }), reloadStaleUsage: async () => {}, refresh: async () => {} };
  await new AccountsWebview(store).resolveWebviewView(view);
  const source = view.webview.html;
  const start = source.indexOf('<script nonce');
  const script = source.slice(source.indexOf('>', start) + 1, source.lastIndexOf('</script>'));
  const root = { innerHTML: '', prepend() {} };
  const context = vm.createContext({
    document: { getElementById: () => root, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    window: { addEventListener() {} },
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() {}, postMessage() {} }),
    CSS: { escape: (value) => value },
    console
  });
  new vm.Script(script).runInContext(context);
  return { context, html: source };
}

test('a Copilot card shows counts and offers only what Turntrail can do for it', async () => {
  const { context, html } = await page();
  assert.match(html, /\.agent\[data-provider="copilot"\]/);
  const row = {
    id: 'octocat', label: 'octocat', provider: 'copilot', switchable: false, email: 'octocat', signedIn: true,
    loaded: true, remaining: 78.3, active: false,
    windows: [{ label: 'Premium requests', remaining: 78.3, resetsAt: '2099-01-01T00:00:00.000Z', detail: '235 of 300 left' }],
    health: { label: 'Healthy', tone: 'ok' }
  };
  const card = vm.runInContext('renderRow(' + JSON.stringify(row) + ')', context);
  assert.match(card, /Premium requests<\/b> · 235 of 300 left · resets in/);
  assert.match(card, /data-act="refresh"/);
  assert.match(card, /data-act="raw"/);
  assert.match(card, /data-act="forget"/);
  assert.doesNotMatch(card, /data-act="switch"|data-act="terminal"|data-act="recover"|data-act="purge"/);

  const signedOut = vm.runInContext('renderRow(' + JSON.stringify({ ...row, signedIn: false }) + ')', context);
  assert.match(signedOut, /data-act="signin"[^>]*>Sign in/);
  assert.doesNotMatch(signedOut, /data-act="recover"/);

  const denied = vm.runInContext('renderRow(' + JSON.stringify({ ...row, usageAccessFailure: 'USAGE_PERMISSION_DENIED' }) + ')', context);
  assert.match(denied, /no Copilot plan/);
  assert.doesNotMatch(denied, /Claude denied/);

  const empty = vm.runInContext('renderSection(' + JSON.stringify({
    id: 'copilot', title: 'GitHub Copilot', noun: 'account', rows: [], summary: { count: 0, ready: 0, limits: [] }
  }) + ')', context);
  assert.match(empty, /data-act="import"[^>]*>Show Copilot usage/);
  assert.match(empty, /data-act="hideCopilot"[^>]*>Hide/);
  assert.match(empty, /stores no GitHub token/);
  assert.doesNotMatch(empty, /Sign in to an account/, 'an empty Copilot section stays short');
});

test('the Copilot section stays hidden until Copilot is used here or an account is added', async () => {
  let listed = [];
  const store = new AccountsStore(core({
    listAccounts: async ({ provider } = {}) => (provider === 'copilot' ? listed : []),
    activeCodexAccountId: async () => undefined,
    activeClaudeAccountId: async () => undefined,
    isSignedIn: async () => false,
    isClaudeSignedIn: async () => false,
    resumesAt: () => undefined
  }), { copilot: { isSignedIn: async () => true, readAuth: async () => undefined } });
  store.refresh = async () => {};
  const ids = async () => (await store.viewModel()).sections.map((section) => section.id);
  assert.deepEqual(await ids(), ['codex', 'claude']);
  store.setCopilotDetected(true);
  assert.deepEqual(await ids(), ['codex', 'claude', 'copilot']);
  store.setCopilotDetected(false);
  listed = [registered];
  assert.deepEqual(await ids(), ['codex', 'claude', 'copilot'], 'an added account always shows');
});

test('a Copilot account falls back to a login already on this machine, and one added from it reads that first', async () => {
  const terminalCalls = [];
  const terminal = async (account) => {
    terminalCalls.push(account.loginSource || 'none');
    return { accessToken: 'gho_terminal', login: account.email, source: 'gh:octocat' };
  };
  const signedOut = fakeAuthentication({ getSession: () => undefined });
  const fallback = new CopilotAccounts(core({ readCopilotTerminalAuth: terminal }), { authentication: signedOut });
  assert.deepEqual(await fallback.readAuth('octocat'), { accessToken: 'gho_terminal', login: 'octocat' });
  assert.equal(await fallback.isSignedIn('octocat'), true);
  assert.equal(signedOut.calls.length, 2, 'the editor is asked first for an editor-added account');

  const fromTerminal = { ...registered, loginSource: 'copilot-cli:octocat' };
  const editor = fakeAuthentication({ getSession: () => session('583231', 'octocat', 'gho_editor') });
  const first = new CopilotAccounts(core({
    getAccount: async () => fromTerminal,
    readCopilotTerminalAuth: terminal
  }), { authentication: editor });
  assert.deepEqual(await first.readAuth('octocat'), { accessToken: 'gho_terminal', login: 'octocat' });
  assert.equal(editor.calls.length, 0, 'a terminal-added account does not touch the editor sign-in');

  const nowhere = new CopilotAccounts(core({ readCopilotTerminalAuth: async () => undefined }), { authentication: signedOut });
  assert.equal(await nowhere.readAuth('octocat'), undefined);
  assert.equal(await nowhere.isSignedIn('octocat'), false);
});

test('adding offers logins already on this machine first, one per GitHub account', async () => {
  let offered;
  const window = {
    withProgress: async (options, task) => task(),
    showQuickPick: async (items) => {
      offered = items;
      return items[0];
    }
  };
  const accounts = new CopilotAccounts(core({
    identifyCopilotTerminalLogins: async () => [
      { source: 'gh:octocat', kind: 'gh', ok: true, login: 'octocat', githubAccountId: '583231' },
      { source: 'copilot-cli:octocat', kind: 'copilot-cli', ok: true, login: 'octocat', githubAccountId: '583231' },
      { source: 'env:GH_TOKEN', kind: 'env', variable: 'GH_TOKEN', ok: true, login: 'hubot', githubAccountId: '2' },
      { source: 'gh:listed', kind: 'gh', ok: true, login: 'listed', githubAccountId: '9' },
      { source: 'gh:broken', kind: 'gh', ok: false, login: 'broken', reason: 'GitHub refused this login.' }
    ]
  }), {
    authentication: fakeAuthentication({ accounts: [{ id: '583231', label: 'octocat' }, { id: '77', label: 'editor-only' }] }),
    window
  });
  const picked = await accounts.chooseSession(new Set(['9']));
  assert.deepEqual(offered.map((item) => item.label), [
    '$(terminal) octocat',
    '$(terminal) hubot',
    '$(github) editor-only',
    '$(add) Sign in with another GitHub account…'
  ]);
  assert.equal(offered[0].description, 'Copilot CLI login');
  assert.equal(offered[1].description, 'GH_TOKEN token variable');
  assert.deepEqual(picked, { account: { id: '583231', label: 'octocat' }, loginSource: 'copilot-cli:octocat' });
});

test('the Add GitHub Copilot Account command is contributed under both command ids', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(manifest.contributes.commands.some((item) => item.command === 'turntrail.addCopilotAccount'));
  assert.ok(manifest.activationEvents.includes('onCommand:turntrail.addCopilotAccount'));
  assert.ok(manifest.activationEvents.includes('onCommand:contextBridge.addCopilotAccount'));
});
