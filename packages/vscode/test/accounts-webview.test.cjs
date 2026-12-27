const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

const executed = [];
class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => this.listeners.push(listener);
  }
  fire(value) { for (const listener of this.listeners) listener(value); }
}
const vscode = {
  EventEmitter,
  Uri: { parse: (value) => value },
  commands: { executeCommand: async (...args) => executed.push(args) }
};
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return originalLoad.call(this, request, parent, isMain);
};
const { AccountsStore, AccountsWebview } = require('../src/accounts-view.cjs');
Module._load = originalLoad;

function fakeStore(model) {
  return {
    onDidChange() {},
    viewModel: async () => model,
    reloadUsage: async () => {},
    reloadStaleUsage: async () => {},
    refresh: async () => {}
  };
}

function fakeView() {
  const posted = [];
  let onMessage;
  let onVisibility;
  const view = {
    visible: true,
    webview: {
      cspSource: 'vscode-resource:',
      options: {},
      html: '',
      onDidReceiveMessage(listener) { onMessage = listener; },
      postMessage(message) { posted.push(message); }
    },
    onDidChangeVisibility(listener) { onVisibility = listener; }
  };
  return {
    view,
    posted,
    message: (payload) => onMessage(payload),
    visibility: () => onVisibility()
  };
}

test('opening the accounts view refreshes only stale accounts once', async () => {
  const calls = [];
  const model = {
    sections: [{
      id: 'codex',
      rows: [
        { id: 'old', provider: 'codex', health: { id: 'usage-stale' } },
        { id: 'fresh', provider: 'codex', health: { id: 'healthy' } }
      ]
    }]
  };
  const store = fakeStore(model);
  store.reloadStaleUsage = async () => calls.push('refresh');
  const panel = new AccountsWebview(store);
  const { view, visibility } = fakeView();

  await panel.resolveWebviewView(view);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['refresh']);

  visibility();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['refresh'], 'the same visible period is refreshed only once');

  view.visible = false;
  visibility();
  view.visible = true;
  visibility();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['refresh', 'refresh']);
});

test('the accounts panel is told the maintenance state so it can show the switch', async () => {
  let enabled = false;
  const panel = new AccountsWebview(fakeStore({ sections: [] }), {
    maintenance: () => ({ enabled, intervalHours: 5 })
  });
  const { view, posted } = fakeView();
  await panel.resolveWebviewView(view);
  assert.match(view.webview.html, /Account readiness/);
  assert.match(view.webview.html, /Suggested:/);
  assert.doesNotMatch(view.webview.html, /pooled\.total/);
  assert.match(view.webview.html, /limit\.description \|\| 'Separate allowance'/);
  assert.match(view.webview.html, /authenticationFailure/);
  assert.match(view.webview.html, /Sign in again/);
  assert.match(view.webview.html, /USAGE_PERMISSION_DENIED/);
  assert.match(view.webview.html, /Waiting for Claude Code to renew this login/);
  assert.match(view.webview.html, /'repair', 'Repair login'/, 'a card needing repair offers Repair login, not a new sign-in');
  assert.deepEqual(posted.at(-1).model.maintenance, { enabled: false, intervalHours: 5 });

  enabled = true;
  await panel.refresh();
  assert.deepEqual(posted.at(-1).model.maintenance, { enabled: true, intervalHours: 5 });
  assert.deepEqual(posted.at(-1).model.sections, []);
});

test('a panel without a maintenance reporter, or with a failing one, still renders', async () => {
  const plain = new AccountsWebview(fakeStore({ sections: [] }));
  const first = fakeView();
  await plain.resolveWebviewView(first.view);
  assert.equal(first.posted.at(-1).model.maintenance, undefined);

  const failing = new AccountsWebview(fakeStore({ sections: [] }), {
    maintenance: () => { throw new Error('no configuration'); }
  });
  const second = fakeView();
  await failing.resolveWebviewView(second.view);
  assert.equal(second.posted.at(-1).model.maintenance, undefined);
});

test('the maintenance buttons run the toggle and run-now commands', async () => {
  const panel = new AccountsWebview(fakeStore({ sections: [] }), { maintenance: () => ({ enabled: false }) });
  const { view, message } = fakeView();
  await panel.resolveWebviewView(view);
  executed.length = 0;

  message({ type: 'toggleMaintenance' });
  message({ type: 'runMaintenance' });
  assert.deepEqual(executed.map((call) => call[0]), [
    'turntrail.toggleAccountMaintenance',
    'turntrail.runAccountMaintenance'
  ]);
});

test('the Claude section reports whether Claude Code is set to keep chats', async () => {
  const retention = { days: 30, source: 'default', userDays: undefined, settingsState: 'ok', settingsPath: 'C:\private\settings.json' };
  const store = new AccountsStore(async () => ({ readClaudeRetention: async () => retention }));
  // Only what the card needs reaches the webview, not where the file lives.
  assert.deepEqual(await store.claudeRetention(), { days: 30, source: 'default', settingsState: 'ok' });

  const failing = new AccountsStore(async () => ({ readClaudeRetention: async () => { throw new Error('unreadable'); } }));
  assert.equal(await failing.claudeRetention(), undefined);
  const older = new AccountsStore(async () => ({}));
  assert.equal(await older.claudeRetention(), undefined);
});

test('the keep-chats button runs its command', async () => {
  const panel = new AccountsWebview(fakeStore({ sections: [] }));
  const { view, message } = fakeView();
  await panel.resolveWebviewView(view);
  executed.length = 0;
  message({ type: 'keepClaudeChats' });
  assert.deepEqual(executed.map((call) => call[0]), ['turntrail.keepClaudeChats']);
});

test('a rebuilt Accounts page that missed the first state asks for it and gets it', async () => {
  // Reproduces the panel stuck on "Loading subscriptions…": the view is
  // resolved while not yet visible, so the first state goes nowhere, and only
  // the page's "ready" brings the data.
  const panel = new AccountsWebview(fakeStore({ sections: [{ id: 'codex', rows: [] }] }));
  const { view, posted, message } = fakeView();
  view.visible = false;
  await panel.resolveWebviewView(view);
  assert.equal(posted.length, 0, 'nothing could be delivered yet');

  message({ type: 'ready' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'state');
  assert.deepEqual(posted[0].model.sections, [{ id: 'codex', rows: [] }]);
});

test('the Accounts page script announces itself once its listener exists', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'accounts-view.cjs'), 'utf8');
  const listener = source.indexOf("window.addEventListener('message'");
  const ready = source.indexOf("vscode.postMessage({ type: 'ready' })");
  assert.ok(listener > 0 && ready > listener, 'ready is sent after the message listener is registered');
});

async function page() {
  const { view } = fakeView();
  await new AccountsWebview(fakeStore({ sections: [] })).resolveWebviewView(view);
  const source = view.webview.html;
  const start = source.indexOf('<script nonce');
  const script = source.slice(source.indexOf('>', start) + 1, source.lastIndexOf('</script>'));
  const listeners = {}, windowListeners = {}, sent = [];
  const root = { innerHTML: '', prepend() {} };
  const document = {
    getElementById: () => root,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    querySelectorAll: () => [], querySelector: () => ({ focus() {} })
  };
  const context = vm.createContext({ document, window: { addEventListener: (type, fn) => { windowListeners[type] = fn; } },
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() {}, postMessage: (m) => sent.push(m) }),
    CSS: { escape: (s) => s }, console });
  new vm.Script(script).runInContext(context);
  return { context, root, sent, state: (model) => windowListeners.message({ data: { type: 'state', model } }),
    event: (type, e) => { for (const fn of listeners[type] || []) fn(e); } };
}

test('mismatched cards offer safe reauthentication and file recovery, not switching or another account limits', async () => {
  const p = await page();
  const row = { id: 'original', label: 'Original', provider: 'codex', email: 'original@example.com',
    signedIn: false, identityMismatch: true, windows: [], health: { label: 'Credential mismatch', tone: 'crit' } };
  const html = vm.runInContext('renderRow(' + JSON.stringify(row) + ')', p.context);
  assert.match(html, /data-act="signin"[^>]*>Sign in again/);
  assert.match(html, /data-act="recover"[^>]*>Recover from backup/);
  assert.doesNotMatch(html, /data-act="switch"|data-act="terminal"|data-act="raw"|banked reset/);
  assert.match(html, /data-drag="original"/);
  assert.match(html, /aria-keyshortcuts="Alt\+ArrowUp Alt\+ArrowDown"/);
});

test('recovery messages target the existing account and order messages delegate to the global store', async () => {
  const moves = [];
  const store = fakeStore({ sections: [] });
  store.moveAccount = async (...args) => moves.push(args);
  const { view, message } = fakeView();
  await new AccountsWebview(store).resolveWebviewView(view);
  executed.length = 0;
  message({ type: 'signin', id: 'original', provider: 'codex' });
  message({ type: 'recover', id: 'original', provider: 'codex' });
  await message({ type: 'move', id: 'one', targetId: 'two', after: true });
  assert.deepEqual(executed.map(call => [call[0], call[1].accountId]), [
    ['turntrail.signInAccount', 'original'], ['turntrail.recoverAccountLogin', 'original']
  ]);
  assert.deepEqual(moves, [['one', 'two', true]]);
});

function item(id, provider) {
  return { dataset: { account: id, provider }, classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ top: 0, height: 100 }) };
}

test('dragging moves cards before/after siblings, with no cross-provider or external drops', async () => {
  const p = await page();
  const rows = ['one','two','three'].map(id => ({ id, label:id, provider:'codex', windows:[], health:{} }));
  const model = { sections: [{ id:'codex', title:'Codex', noun:'subscription', rows,
    summary: { count:3, ready:0, limits:[] } }] };
  p.state(model);
  const first=item('one','codex'), target=item('three','codex'), other=item('claude','claude');
  const handle={ closest: selector => selector==='[data-drag]' ? handle : first };
  const transfer={ setData() {}, setDragImage() {} };
  p.event('dragstart', { target:handle, dataTransfer:transfer });
  let accepted=false;
  p.event('dragover', { target:{ closest:()=>other }, dataTransfer:transfer, clientY:90, preventDefault(){accepted=true;} });
  assert.equal(accepted,false);
  p.event('drop', { target:{ closest:()=>other }, preventDefault(){throw new Error('Cross-provider drop accepted');} });
  p.event('drop', { target:{ closest:()=>target }, clientY:90, preventDefault(){} });
  assert.deepEqual(model.sections[0].rows.map(r=>r.id), ['two','three','one']);
  const move = JSON.parse(JSON.stringify(p.sent.at(-1)));
  assert.deepEqual(move, { type:'move', id:'one', targetId:'three', after:true });
  p.event('dragend', {});
  const count=p.sent.length;
  p.event('drop', { target:{closest:()=>first}, preventDefault(){throw new Error('External drop accepted');} });
  assert.equal(p.sent.length,count);
});

test('keyboard reordering uses the same persisted move and refreshes the authoritative order on failure', async () => {
  const p = await page();
  const rows=['one','two'].map(id=>({id,label:id,provider:'codex',windows:[],health:{}}));
  const model={sections:[{id:'codex',title:'Codex',noun:'subscription',rows,summary:{count:2,ready:0,limits:[]}}]};
  p.state(model);
  const first=item('one','codex'),second=item('two','codex');
  first.nextElementSibling=second;
  const handle={ closest: selector => selector==='[data-drag]' ? handle : selector==='[data-account]' ? first : null };
  p.event('keydown',{target:handle,altKey:true,key:'ArrowDown',preventDefault(){}});
  assert.deepEqual(model.sections[0].rows.map(r=>r.id),['two','one']);
  assert.equal(p.sent.at(-1).type,'move');
  let refreshed=0;
  const store=new AccountsStore(async()=>({moveAccount:async()=>{throw new Error('Registry changed');}}));
  store.refresh=async()=>refreshed++;
  await assert.rejects(()=>store.moveAccount('one','two',true),/Registry changed/);
  assert.equal(refreshed,1);
});

const LOGIN = {
  renewedAt: new Date(Date.now() - 86400000 * 1.5).toISOString(),
  expiresAt: new Date(Date.now() + 86400000 * 8).toISOString(),
  renewsAfter: new Date(Date.now() + 86400000 * 5).toISOString()
};

test('a Codex card shows one quiet login line and offers to move an idle login', async () => {
  const p = await page();
  const row = { id: 'idle', label: 'Idle', provider: 'codex', signedIn: true, active: false, login: LOGIN,
    windows: [], health: { label: 'Healthy', tone: 'ok' } };
  const html = vm.runInContext('renderRow(' + JSON.stringify(row) + ')', p.context);
  assert.match(html, /<div class="login" title="[^"]*no published lifetime[^"]*">Renewed [^<]+ · valid to [^<]+ · Turntrail renews after [^<]+<\/div>/);
  assert.match(html, /data-ask="move-idle"[^>]*>Move</);
  assert.match(html, /id="confirm-move-idle" hidden>.*Move this login to another device\?.*data-act="moveLogin"[^>]*>Save auth\.json…/);

  const active = vm.runInContext('renderRow(' + JSON.stringify({ ...row, active: true }) + ')', p.context);
  assert.match(active, /Codex renews it/);
  assert.doesNotMatch(active, /data-ask="move-/);

  const due = vm.runInContext('renderRow(' + JSON.stringify({ ...row,
    login: { ...LOGIN, renewsAfter: new Date(Date.now() - 1000).toISOString() } }) + ')', p.context);
  assert.match(due, /renewal due/);

  const apiKey = vm.runInContext('renderRow(' + JSON.stringify({ ...row, login: undefined }) + ')', p.context);
  assert.doesNotMatch(apiKey, /class="login"|data-ask="move-/);
  const claude = vm.runInContext('renderRow(' + JSON.stringify({ ...row, provider: 'claude' }) + ')', p.context);
  assert.doesNotMatch(claude, /data-ask="move-/);
});

test('a moved card says so and offers only a new sign-in or removal', async () => {
  const p = await page();
  const row = { id: 'gone', label: 'Gone', provider: 'codex', signedIn: false, movedAt: new Date().toISOString(),
    windows: [], health: { label: 'Moved', tone: 'neutral' } };
  const html = vm.runInContext('renderRow(' + JSON.stringify(row) + ')', p.context);
  assert.match(html, /Moved<\/b> &middot; to another device · /);
  assert.match(html, /data-act="signin"[^>]*>Sign in again/);
  assert.doesNotMatch(html, /data-act="recover"|data-act="switch"|data-ask="move-|class="login"/);
});

test('the move button runs the move command for that account', async () => {
  const { view, message } = fakeView();
  await new AccountsWebview(fakeStore({ sections: [] })).resolveWebviewView(view);
  executed.length = 0;
  message({ type: 'moveLogin', id: 'idle', provider: 'codex' });
  assert.deepEqual(executed.map(call => [call[0], call[1].accountId, call[1].confirmed]), [
    ['turntrail.moveAccountLogin', 'idle', true]
  ]);
});

test('a card whose refresh failed says why its numbers are old, and a limit is named once', async () => {
  const p = await page();
  const row = { id: 'idle', label: 'Idle', provider: 'codex', email: 'idle@example.com', signedIn: true, loaded: true,
    remaining: 52, fetchedAt: new Date(Date.now() - 3600000).toISOString(),
    staleReason: 'Codex is still running: codex.exe (PID 7).',
    windows: [{ label: 'weekly', remaining: 52, resetsAt: new Date(Date.now() + 86400000).toISOString() }],
    health: { label: 'Usage stale', tone: 'warn' } };
  const html = vm.runInContext('renderRow(' + JSON.stringify(row) + ')', p.context);
  assert.match(html, /Usage stale<\/b> &middot; Not refreshed since .+?: Codex is still running: codex\.exe \(PID 7\)\./);

  const limited = vm.runInContext('renderRow(' + JSON.stringify({ ...row, staleReason: undefined, limitReached: true,
    remaining: 0, resumesAt: new Date(Date.now() + 2 * 3600000).toISOString(),
    health: { label: 'Limit reached', tone: 'crit' } }) + ')', p.context);
  assert.match(limited, /Limit reached<\/b> &middot; resets in 2h/);
  assert.equal(limited.match(/Limit reached/g).length, 1);
});

const foldRow = (extra) => ({ id: 'one', label: 'One', provider: 'claude', plan: 'Max', email: 'one@example.com', signedIn: true,
  loaded: true, remaining: 70, windows: [{ label: '5h', remaining: 70 }], health: { id: 'healthy', label: 'Healthy', tone: 'ok' }, ...extra });

test('a folded card is one line with its quota or its problem, and no actions', async () => {
  const p = await page();
  const draw = (extra) => vm.runInContext('renderRow(' + JSON.stringify(foldRow(extra)) + ')', p.context);
  assert.match(draw({}), /data-fold="one" aria-expanded="true"[^>]*aria-label="Collapse One"/);

  const folded = draw({ collapsed: true });
  assert.match(folded, /class="item collapsed".*<b>One<\/b>.*Max.*70%.*data-fold="one" aria-expanded="false"/);
  assert.match(folded, /data-drag="one"/);
  assert.doesNotMatch(folded, /data-act=|data-ask=|class="meters"|class="health/);

  const signIn = draw({ collapsed: true, signedIn: false, remaining: undefined, windows: [],
    health: { id: 'needs-sign-in', label: 'Sign in required', tone: 'crit' } });
  assert.match(signIn, /class="health crit">Sign in required</);
  assert.doesNotMatch(signIn, /class="pct/);
  assert.match(draw({ collapsed: true, health: { id: 'usage-stale', label: 'Usage stale', tone: 'warn' } }), /Usage stale<.*70%/);
});

test('folding redraws at once and is remembered; a folded card opens from anywhere but its grip', async () => {
  const p = await page();
  p.state({ sections: [{ id: 'claude', title: 'Claude Code', noun: 'account', rows: [foldRow()], summary: { count: 1, ready: 1, limits: [] } }] });
  const target = (matches) => ({ closest: (selector) => matches[selector] || null });
  const last = () => JSON.parse(JSON.stringify(p.sent.at(-1)));
  p.event('click', { target: target({ '[data-fold]': { dataset: { fold: 'one' }, getAttribute: () => 'true' } }) });
  assert.match(p.root.innerHTML, /class="item collapsed"/);
  assert.deepEqual(last(), { type: 'collapse', id: 'one', collapsed: true });

  const card = { dataset: { account: 'one' } };
  const sent = p.sent.length;
  p.event('click', { target: target({ '.item.collapsed': card, '[data-drag]': {} }) });
  assert.equal(p.sent.length, sent);
  p.event('click', { target: target({ '.item.collapsed': card }) });
  assert.doesNotMatch(p.root.innerHTML, /class="item collapsed"/);
  assert.deepEqual(last(), { type: 'collapse', id: 'one', collapsed: false });
});

test('remembered folds are applied to the state the page is sent, without touching the store', async () => {
  const saved = new Set(['one']);
  const model = { sections: [{ id: 'claude', rows: [foldRow(), foldRow({ id: 'two' })] }] };
  const { view, posted, message } = fakeView();
  const webview = new AccountsWebview(fakeStore(model), {
    collapsed: { get: () => [...saved], set: async (id, on) => { if (on) saved.add(id); else saved.delete(id); } }
  });
  await webview.resolveWebviewView(view);
  const folds = () => posted.at(-1).model.sections[0].rows.map((row) => row.collapsed === true);
  assert.deepEqual(folds(), [true, false]);
  assert.equal(model.sections[0].rows[0].collapsed, undefined);
  await message({ type: 'collapse', id: 'one', collapsed: false });
  await message({ type: 'collapse', id: 'two', collapsed: true });
  await webview.refresh();
  assert.deepEqual(folds(), [false, true]);
});
