const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

let createdOptions;
let createdPanel;
const vscode = {
  ViewColumn: { Active: 1 },
  Uri: { parse: (value) => value },
  env: {
    clipboard: { writeText: async () => {} },
    openExternal: async () => {}
  },
  window: {
    createWebviewPanel(type, title, column, options) {
      createdOptions = options;
      createdPanel = {
        title,
        reveal() {},
        webview: {
          cspSource: 'mock:',
          html: '',
          onDidReceiveMessage() {},
          postMessage() {}
        },
        onDidChangeViewState() {},
        onDidDispose() {}
      };
      return createdPanel;
    },
    showOpenDialog: async () => undefined
  },
  workspace: { fs: { readFile: async () => new Uint8Array() } }
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return originalLoad.call(this, request, parent, isMain);
};
const { LoginPanel } = require('../src/login-view.cjs');
Module._load = originalLoad;

test('the login webview is discarded while hidden and clears submitted secrets', async () => {
  const panel = new LoginPanel({}, async () => ({}), {});
  await panel.open({ provider: 'codex', label: 'Test' });
  assert.equal(createdOptions.retainContextWhenHidden, false);
  assert.match(createdPanel.webview.html, /input\.value = ''/);
  assert.match(createdPanel.webview.html, /clearSecrets\(\)/);
});

test('Codex sign-in explains its CLI dependency before a method starts', async () => {
  const panel = new LoginPanel({}, async () => ({}), {});
  await panel.open({ provider: 'codex', label: 'Test' });
  assert.match(createdPanel.webview.html, /Codex CLI required for sign-in/);
  assert.match(createdPanel.webview.html, /npm install -g @openai\/codex/);
  assert.match(createdPanel.webview.html, /No Codex CLI required; import an existing auth\.json/);
});

test('sign-in failures render inside and reopen the originating method card', async () => {
  const panel = new LoginPanel({}, async () => ({}), {});
  await panel.open({ provider: 'codex', label: 'Test' });
  assert.match(createdPanel.webview.html, /target\.classList\.add\('failed', 'open'\)/);
  assert.match(createdPanel.webview.html, /body\.prepend\(error\)/);
  assert.match(createdPanel.webview.html, /error\.scrollIntoView/);
  assert.doesNotMatch(createdPanel.webview.html, /outcome\.innerHTML = '<span class="error">Sign-in did not complete/);
});

test('provider sign-in links can be copied with method-scoped feedback', async () => {
  const panel = new LoginPanel({}, async () => ({}), {});
  await panel.open({ provider: 'codex', label: 'Test' });
  assert.match(createdPanel.webview.html, /data-copy-link>Copy sign-in link/);
  assert.match(createdPanel.webview.html, /target: 'link'/);
  assert.match(createdPanel.webview.html, /copyLink\.dataset\.url = parsed\.authorizeUrl/);
  assert.match(createdPanel.webview.html, /copyLink\.dataset\.url = parsed\.verificationUrl/);
  assert.match(createdPanel.webview.html, /data\.method \|\| name/);
});

test('Claude code flow uses recognizable wording and explains remote authorization', async () => {
  const panel = new LoginPanel({}, async () => ({}), {});
  await panel.open({ provider: 'claude', label: 'Test' });
  assert.match(createdPanel.webview.html, /Sign in using Authentication Code/);
  assert.match(createdPanel.webview.html, /<label for="authCode">Paste code here if prompted<\/label>/);
  assert.match(createdPanel.webview.html, /Paste the code shown after approval/);
  assert.doesNotMatch(createdPanel.webview.html, /placeholder="code#state"/);
  assert.match(createdPanel.webview.html, /HTTPS link, not a localhost link/);
  assert.match(createdPanel.webview.html, /data-copy-link>Copy sign-in link/);
});

test('login operations are serialized and failed provisional accounts are rolled back', async () => {
  const removals = [];
  const panel = new LoginPanel(
    {},
    async () => ({ removeAccount: async (id, options) => removals.push({ id, options }) }),
    {}
  );
  panel.provider = 'codex';
  panel.target = { provider: 'codex', accountId: 'new-account', label: 'New' };
  panel.provisionalAccountId = 'new-account';

  let rejectOperation;
  const first = panel.runOperation(() => new Promise((resolve, reject) => { rejectOperation = reject; }));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(() => panel.runOperation(async () => {}), /already running/i);
  rejectOperation(new Error('sign-in failed'));
  await assert.rejects(() => first, /sign-in failed/i);

  assert.deepEqual(removals, [{ id: 'new-account', options: { purge: true, purgeLive: false } }]);
  assert.equal(panel.provisionalAccountId, undefined);
  assert.equal(panel.target.accountId, undefined);
});

test('cancelling a login aborts its work and rolls back the provisional account', async () => {
  const removals = [];
  const panel = new LoginPanel(
    {},
    async () => ({ removeAccount: async (id, options) => removals.push({ id, options }) }),
    {}
  );
  panel.provider = 'claude';
  panel.target = { provider: 'claude', accountId: 'pending', label: 'Pending' };
  panel.provisionalAccountId = 'pending';

  const running = panel.runOperation((signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  }));
  running.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  await panel.cancel();
  await assert.rejects(() => running, /cancelled/i);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].options.purgeLive, false);
});

test('importing Claude current login records it as already applied', async () => {
  const updates = [];
  const reloads = [];
  const cleared = [];
  const panel = new LoginPanel(
    {},
    async () => ({
      ensureClaudeHome: async () => {},
      defaultClaudeHome: () => 'live-claude-home',
      importClaudeAuth: async () => ({ email: 'person@example.com' }),
      backfillClaudeProfile: async () => ({ email: 'person@example.com' }),
      updateAccount: async (id, patch) => updates.push({ id, patch }),
      clearQuotaCache: async (id) => cleared.push(id)
    }),
    { usage: new Map(), reloadUsage: async (options) => reloads.push(options) }
  );
  panel.provider = 'claude';
  panel.target = { provider: 'claude', accountId: 'claude-1', label: 'Claude 1' };

  await panel.importClaudeCurrent(new AbortController().signal);

  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'claude-1');
  assert.ok(Number.isFinite(Date.parse(updates[0].patch.lastUsedAt)));
  assert.deepEqual(cleared, ['claude-1']);
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].force, true);
});

test('Codex login runs in a temporary home and imports only after success', async () => {
  const calls = [];
  const panel = new LoginPanel({}, async () => ({
    ensureCodexHome: async () => {},
    codexLoginArgs: () => ['login'],
    withCodexLoginHome: async (id, operation) => {
      calls.push(['stage', id]);
      return operation('temporary-home');
    },
    importCodexAuth: async (id, home) => {
      calls.push(['import', id, home]);
      return { claims: { email: 'person@example.com' } };
    },
    clearQuotaCache: async () => {}
  }), { usage: new Map(), reloadUsage: async () => {} });
  panel.provider = 'codex';
  panel.target = { provider: 'codex', accountId: 'existing', label: 'Existing' };
  panel.run = async (args, home) => { calls.push(['run', home]); return { ok: true }; };
  await panel.startCodex({ method: 'browser' }, new AbortController().signal);
  assert.deepEqual(calls, [['stage', 'existing'], ['run', 'temporary-home'], ['import', 'existing', 'temporary-home']]);
  calls.length = 0;
  panel.run = async () => ({ ok: false, message: 'Login cancelled' });
  await assert.rejects(() => panel.startCodex({ method: 'browser' }, new AbortController().signal), /Login cancelled/);
  assert.deepEqual(calls, [['stage', 'existing']]);
});

test('duplicate errors remove the provisional card and offer the original sign-in target', async () => {
  const removals = [];
  const posts = [];
  const existing = { id: 'original', label: 'Original', provider: 'codex' };
  const panel = new LoginPanel({}, async () => ({
    removeAccount: async (id, options) => removals.push({ id, options }),
    getAccount: async (id) => id === existing.id ? existing : undefined
  }), {});
  panel.provider = 'codex';
  panel.target = { provider: 'codex', accountId: 'provisional', label: 'Copy' };
  panel.provisionalAccountId = 'provisional';
  panel.post = (message) => posts.push(message);
  panel.start = async () => {
    throw Object.assign(new Error('Already connected'), { code: 'DUPLICATE_ACCOUNT', existingAccountId: existing.id });
  };
  await panel.onMessage({ type: 'start', method: 'browser' });
  assert.deepEqual(removals, [{ id: 'provisional', options: { purge: true, purgeLive: false } }]);
  assert.equal(posts.at(-1).canSignInExisting, true);
  let opened;
  panel.open = async (target) => { opened = target; };
  await panel.onMessage({ type: 'signInExisting', accountId: 'untrusted-other-id' });
  assert.deepEqual(opened, { provider: 'codex', accountId: existing.id, label: existing.label });
  assert.equal(panel.duplicateAccountId, undefined);
});

test('duplicate recovery action is offered only after a confirmed identity collision', async () => {
  const posts = [];
  const panel = new LoginPanel({}, async () => ({}), {});
  panel.post = (message) => posts.push(message);
  panel.reportFailure(new Error('Network unavailable'), 'browser');
  assert.equal(posts[0].canSignInExisting, false);
  assert.equal(panel.duplicateAccountId, undefined);
  await panel.onMessage({ type: 'signInExisting' });
  await panel.open({ provider: 'codex' });
  assert.match(createdPanel.webview.html, /if \(data.canSignInExisting\)/);
  assert.match(createdPanel.webview.html, /Sign in to existing account/);
});

test('backup recovery selects a file for the existing card and never hands credential contents to the page', async () => {
  const calls=[],messages=[];
  const previous=vscode.window.showOpenDialog;
  vscode.window.showOpenDialog=async(options)=>{
    assert.equal(options.openLabel,'Recover saved login');
    return [{fsPath:'synthetic-backup.json'}];
  };
  try {
    const store={usage:new Map([['original',{identityMismatch:true}],['other',{requiresSignIn:true}]]),
      reloadUsageOne:async(...args)=>calls.push(['reload',...args])};
    const panel=new LoginPanel({},async()=>({
      accountsRoot:()=>require('node:os').tmpdir(),
      recoverAccountCredential:async(id,file)=>{
        calls.push(['recover',id,file]);
        return {claims:{email:'original@example.com'},refreshToken:'synthetic-private-refresh'};
      }
    }),store);
    await panel.open({provider:'codex',accountId:'original',label:'Original'});
    createdPanel.webview.postMessage=(m)=>messages.push(m);
    await panel.recover({provider:'codex',accountId:'original',label:'Original'});
    assert.deepEqual(calls,[['recover','original','synthetic-backup.json'],['reload','original','codex',{offline:true}]]);
    assert.equal(panel.target.accountId,'original');
    assert.equal(panel.provisionalAccountId,undefined);
    assert.equal(store.usage.has('original'),false);
    assert.deepEqual(store.usage.get('other'),{requiresSignIn:true});
    assert.equal(messages.at(-1).recovered,true);
    assert.doesNotMatch(JSON.stringify(messages),/synthetic-private-refresh|synthetic-backup/);
  } finally { vscode.window.showOpenDialog=previous; }
});

test('cancelling backup selection leaves the account intact and a rejected backup fails inside its method', async () => {
  const previous=vscode.window.showOpenDialog;
  const messages=[];
  let restored=0;
  const panel=new LoginPanel({},async()=>({accountsRoot:()=>require('node:os').tmpdir(),
    recoverAccountCredential:async()=>{restored++;throw new Error('Credential identity mismatch');}}),{});
  try {
    await panel.open({provider:'codex',accountId:'original',label:'Original'});
    createdPanel.webview.postMessage=(m)=>messages.push(m);
    vscode.window.showOpenDialog=async()=>undefined;
    await panel.recover({provider:'codex',accountId:'original',label:'Original'});
    assert.equal(restored,0);
    vscode.window.showOpenDialog=async()=>[{fsPath:'synthetic-backup.json'}];
    await panel.recover({provider:'codex',accountId:'original',label:'Original'});
    assert.equal(restored,1);
    assert.equal(messages.at(-1).type,'failed');
    assert.equal(messages.at(-1).method,'paste');
    assert.equal(panel.target.accountId,'original');
  } finally {vscode.window.showOpenDialog=previous;}
});

test('a newly loaded login page requests the locked target and replays a fast recovery result', async () => {
  const panel=new LoginPanel({},async()=>({}),{});
  await panel.open({provider:'codex',accountId:'original',label:'Original'});
  const messages=[];
  createdPanel.webview.postMessage=(m)=>messages.push(m);
  panel.post({type:'failed',method:'paste',message:'Backup could not be verified'});
  messages.length=0;
  await panel.onMessage({type:'ready'});
  assert.deepEqual(messages,[
    {type:'ready',label:'Original',locked:true},
    {type:'failed',method:'paste',message:'Backup could not be verified'}
  ]);
  const listener=createdPanel.webview.html.indexOf("window.addEventListener('message'");
  const ready=createdPanel.webview.html.indexOf("vscode.postMessage({ type: 'ready' })");
  assert.ok(ready>listener);
  await panel.open({provider:'codex',accountId:'different',label:'Different'});
  assert.equal(panel.lastStatus,undefined,'another account must not inherit the previous result');
});
