import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { discoverNativeSessions, importNativeSession, scanUsage, summarizeUsage } from '../src/index.js';
import { replayChatJournal, vscodeChatRequestUsage, vscodeUserDirs } from '../src/adapters/vscode-chat.js';
import { loadSqlite } from '../src/adapters/codex-storage.js';

// Chats in the shape VS Code 1.109+ saves for GitHub Copilot Chat: a journal
// whose first line is the whole chat and whose later lines change it.
// Identifiers and text are invented.
const journal = (chat, ...changes) => [{ kind: 0, v: chat }, ...changes].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
const COPILOT = { extensionId: { value: 'GitHub.copilot-chat', _lower: 'github.copilot-chat' }, id: 'github.copilot.editsAgent' };

function request(id, text, extra = {}) {
  return {
    requestId: `request_${id}`,
    timestamp: Date.parse('2026-12-19T10:00:00.000Z'),
    message: { text, parts: [{ kind: 'text', text }] },
    agent: COPILOT,
    modelId: 'copilot/claude-sonnet-4.5',
    response: [{ value: `Answer to ${text}` }],
    ...extra
  };
}

async function sandbox() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-vscode-chat-'));
  const project = path.join(home, 'project');
  const user = path.join(home, 'Code', 'User');
  const workspace = path.join(user, 'workspaceStorage', 'abc123');
  await fs.mkdir(path.join(workspace, 'chatSessions'), { recursive: true });
  await fs.mkdir(path.join(user, 'globalStorage', 'emptyWindowChatSessions'), { recursive: true });
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(workspace, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(project).href }));
  const copilotHome = path.join(home, '.copilot');
  return {
    home,
    project,
    chats: path.join(workspace, 'chatSessions'),
    emptyWindow: path.join(user, 'globalStorage', 'emptyWindowChatSessions'),
    copilotHome,
    options: {
      home,
      root: project,
      copilotHome,
      vscodeUserDirs: [{ dir: user, editor: 'VS Code' }],
      claudeHome: path.join(home, '.claude'),
      codexHome: path.join(home, '.codex'),
      accountsRoot: path.join(home, '.turntrail'),
      usageIndexPath: path.join(home, 'usage-index.json'),
      now: () => Date.parse('2026-12-20T12:00:00.000Z')
    }
  };
}

test('a chat journal is replayed the way VS Code replays it', () => {
  const chat = replayChatJournal([
    JSON.stringify({ kind: 0, v: { requests: [{ id: 1 }, { id: 2 }, { id: 3 }], title: 'old' } }),
    JSON.stringify({ kind: 1, k: ['title'], v: 'new' }),
    JSON.stringify({ kind: 2, k: ['requests'], v: [{ id: 9 }], i: 1 }),
    JSON.stringify({ kind: 1, k: ['requests', 1, 'done'], v: true }),
    JSON.stringify({ kind: 3, k: ['title'] }),
    '{"kind":1,"k":["cut off mid-wr'
  ].join('\n'));
  assert.deepEqual(chat, { requests: [{ id: 1 }, { id: 9, done: true }] });
  assert.throws(() => replayChatJournal(JSON.stringify({ kind: 1, k: ['a'], v: 1 })), /no starting entry/);
});

test('editor folders follow the platform and never the real profile when a home is given', () => {
  const home = path.join(path.sep, 'h');
  const win = vscodeUserDirs({ home, platform: 'win32' }).map((item) => item.dir);
  assert.ok(win.includes(path.join(home, 'AppData', 'Roaming', 'Code', 'User')));
  assert.ok(win.includes(path.join(home, 'AppData', 'Roaming', 'Cursor', 'User')));
  assert.ok(win.includes(path.join(home, '.vscode-server', 'data', 'User')));
  const linux = vscodeUserDirs({ home, platform: 'linux', env: { XDG_CONFIG_HOME: path.join(home, 'cfg') } }).map((item) => item.dir);
  assert.ok(linux.includes(path.join(home, 'cfg', 'Code - Insiders', 'User')));
  const mac = vscodeUserDirs({ home, platform: 'darwin' }).map((item) => item.dir);
  assert.ok(mac.includes(path.join(home, 'Library', 'Application Support', 'Code', 'User')));
});

test('Copilot Chat chats are listed with the CLI sessions, by their folder', async () => {
  const { chats, emptyWindow, options } = await sandbox();
  await fs.writeFile(path.join(chats, 's1.jsonl'), journal(
    { version: 3, sessionId: 's1', requests: [request('a', 'Fix the login bug')] },
    { kind: 2, k: ['requests'], v: [request('b', 'Now add a test')] },
    { kind: 1, k: ['customTitle'], v: 'Login bug' }
  ));
  // VS Code keeps the old flat file after moving a chat to a journal.
  await fs.writeFile(path.join(chats, 's1.json'), JSON.stringify({ version: 3, sessionId: 's1', requests: [request('a', 'Fix the login bug')] }));
  await fs.writeFile(path.join(chats, 'old.json'), JSON.stringify({ version: 3, sessionId: 'old', requests: [request('c', 'Explain this file')] }));
  await fs.writeFile(path.join(chats, 'empty.jsonl'), journal({ version: 3, sessionId: 'empty', requests: [] }));
  await fs.writeFile(path.join(chats, 'other.json'), JSON.stringify({
    version: 3,
    sessionId: 'other',
    requests: [{ ...request('d', 'Ask another participant'), agent: { extensionId: { value: 'someone.else' } } }]
  }));
  await fs.writeFile(path.join(emptyWindow, 'loose.jsonl'), journal({ version: 3, sessionId: 'loose', requests: [request('e', 'A question with no folder open')] }));

  const here = await discoverNativeSessions('copilot', options);
  assert.deepEqual(here.map((session) => session.sessionId).sort(), ['old', 's1']);
  const s1 = here.find((session) => session.sessionId === 's1');
  assert.equal(s1.surface, 'VS Code');
  assert.equal(s1.title, 'Login bug');
  assert.equal(s1.latest, 'Now add a test');
  assert.equal(s1.matchesProject, true);
  assert.ok(s1.path.endsWith('s1.jsonl'));

  const everywhere = await discoverNativeSessions('copilot', { ...options, all: true });
  assert.deepEqual(everywhere.map((session) => session.sessionId).sort(), ['loose', 'old', 's1']);
  assert.equal(everywhere.find((session) => session.sessionId === 'loose').matchesProject, false);
});

test('an agent request is imported round by round, with what each tool returned', async () => {
  const { chats, project, options } = await sandbox();
  const agent = request('a', 'Rename the helper', {
    result: {
      metadata: {
        toolCallRounds: [
          { id: 'r1', response: 'Looking at the file.', toolCalls: [{ id: 'call-1', name: 'read_file', arguments: '{"filePath":"a.js"}' }] },
          { id: 'r2', response: 'Renamed it.', toolCalls: [] }
        ],
        toolCallResults: { 'call-1': { content: [{ value: 'function helper() {}' }] } }
      }
    }
  });
  const plain = request('b', 'Thanks', {
    response: [
      { value: 'Glad to help. ' },
      { kind: 'inlineReference', inlineReference: { fsPath: path.join(project, 'a.js') } },
      { kind: 'toolInvocationSerialized', toolId: 'run_in_terminal', pastTenseMessage: { value: 'Ran `npm test`' } },
      { kind: 'textEditGroup', uri: { fsPath: path.join(project, 'a.js') } },
      { value: 'All done.' }
    ]
  });
  await fs.writeFile(path.join(chats, 's2.jsonl'), journal({ version: 3, sessionId: 's2', requests: [agent, plain] }));

  const result = await importNativeSession(project, 'copilot', { ...options, last: true });
  const text = await fs.readFile(result.path, 'utf8');
  const turns = text.trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.role);
  assert.deepEqual(turns.map((turn) => turn.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(turns[2].content, 'Tool call: read_file\n{"filePath":"a.js"}');
  assert.equal(turns[3].content, 'Tool result:\nfunction helper() {}');
  assert.match(turns[6].content, /^Glad to help\. .*a\.js$/);
  assert.equal(turns[7].content, 'Tool call: run_in_terminal\nRan `npm test`');
  assert.match(turns[8].content, /^Edited .*a\.js$/);
  assert.equal(turns[0].provider, 'github');
  assert.equal(turns[0].surface, 'ide');
});

test('a compacted chat is imported from its last summary', async () => {
  const { chats, project, options } = await sandbox();
  const first = request('a', 'Start the refactor');
  const second = request('b', 'Keep going', {
    result: {
      metadata: {
        toolCallRounds: [
          { id: 'r1', response: 'Before the summary.', toolCalls: [] },
          { id: 'r2', response: 'After the summary.', toolCalls: [] }
        ],
        summaries: [{ toolCallRoundId: 'r1', text: 'We renamed three helpers.' }]
      }
    }
  });
  await fs.writeFile(path.join(chats, 's3.jsonl'), journal({ version: 3, sessionId: 's3', requests: [first, second] }));

  const result = await importNativeSession(project, 'copilot', { ...options, last: true });
  const turns = (await fs.readFile(result.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.role);
  assert.deepEqual(turns.map((turn) => turn.role), ['system', 'assistant']);
  assert.match(turns[0].content, /We renamed three helpers\./);
  assert.equal(turns[1].content, 'After the summary.');

  const whole = await importNativeSession(project, 'copilot', { ...options, last: true, fromLastCompaction: false });
  const all = (await fs.readFile(whole.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.role);
  assert.equal(all[0].content, 'Start the refactor');
});

test('what a request used is read from whichever fields its Copilot Chat wrote', () => {
  // Copilot Chat 0.69 and later: every model call, per model, and the bill.
  const current = vscodeChatRequestUsage(request('a', 'x', {
    modelTotals: [
      { model: 'claude-sonnet-4.5', inputTokens: 50000, cachedTokens: 40000, outputTokens: 900 },
      { model: 'gpt-5-mini', inputTokens: 2000, cachedTokens: 0, outputTokens: 100 }
    ],
    copilotCredits: 4.25,
    completionTokens: 1000,
    result: { metadata: { promptTokens: 9999, outputTokens: 1 } }
  }));
  assert.deepEqual(current.rows, [
    { model: 'claude-sonnet-4.5', parts: { fresh: 10000, cacheWrite: 0, cacheRead: 40000, output: 900 } },
    { model: 'gpt-5-mini', parts: { fresh: 2000, cacheWrite: 0, cacheRead: 0, output: 100 } }
  ]);
  assert.equal(current.credits, 4.25);
  assert.equal(current.at, '2026-12-19T10:00:00.000Z');

  // Early 2026: the last model call only. With the picker on Auto, the model
  // that answered is named under the reply.
  const earlier = vscodeChatRequestUsage(request('b', 'y', {
    modelId: 'copilot/auto',
    result: { details: 'Claude Haiku 4.5 • 1x', usage: { promptTokens: 18503, completionTokens: 345 }, metadata: { promptTokens: 18503, outputTokens: 345 } }
  }));
  assert.deepEqual(earlier.rows, [{ model: 'Claude Haiku 4.5', parts: { fresh: 18503, cacheWrite: 0, cacheRead: 0, output: 345 } }]);
  assert.equal(earlier.credits, undefined);

  assert.equal(vscodeChatRequestUsage(request('c', 'z', { result: { metadata: {} } })), undefined);
});

test('Copilot Chat usage counts once, under its folder, with the credits GitHub billed', async () => {
  const { chats, copilotHome, options } = await sandbox();
  const used = (id, credits) => request(id, `q${id}`, {
    modelTotals: [{ model: 'claude-sonnet-4.5', inputTokens: 1000, cachedTokens: 600, outputTokens: 50 }],
    copilotCredits: credits
  });
  await fs.writeFile(path.join(chats, 'counted.jsonl'), journal({ version: 3, sessionId: 'counted', requests: [used('a', 1.5), used('b', 0.25)] }));
  // A chat Copilot's agent host ran is also in Copilot CLI's session folder,
  // which is the copy that counts.
  await fs.writeFile(path.join(chats, 'hosted.jsonl'), journal({ version: 3, sessionId: 'hosted', requests: [used('c', 9)] }));
  await fs.mkdir(path.join(copilotHome, 'session-state', 'hosted'), { recursive: true });

  const summary = summarizeUsage(await scanUsage(options), { now: options.now, days: 7 });
  const copilot = summary.totals.copilot;
  assert.equal(copilot.calls, 2);
  assert.equal(copilot.fresh, 800);
  assert.equal(copilot.cacheRead, 1200);
  assert.equal(copilot.output, 100);
  assert.equal(copilot.credits, 1.75);
  assert.equal(summary.byProject.find((row) => row.agent === 'copilot').label, 'project');
});

test('Copilot CLI sessions count from its database, read without creating anything beside it', async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite?.DatabaseSync) {
    t.skip('node:sqlite is not available in this Node.js');
    return;
  }
  const { copilotHome, options } = await sandbox();
  const dir = path.join(copilotHome, 'session-state', 'cli-1');
  await fs.mkdir(dir, { recursive: true });
  // The session's totals, which the database's rows replace.
  await fs.writeFile(path.join(dir, 'events.jsonl'), [
    JSON.stringify({ type: 'session.start', data: { sessionId: 'cli-1', context: { cwd: '/work/app' } }, id: 'e1', timestamp: '2026-12-19T09:00:00.000Z' }),
    JSON.stringify({ type: 'user.message', data: { content: 'Tidy the parser' }, id: 'e2', timestamp: '2026-12-19T09:00:01.000Z' }),
    JSON.stringify({
      type: 'session.shutdown',
      data: { modelMetrics: { 'gpt-5': { requests: { count: 2 }, usage: { inputTokens: 999999, outputTokens: 999999 }, totalNanoAiu: 77e9 } } },
      id: 'e3',
      timestamp: '2026-12-19T09:30:00.000Z'
    })
  ].join('\n') + '\n');

  const file = path.join(copilotHome, 'session-store.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, created_at TEXT);
    CREATE TABLE assistant_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, initiator TEXT, created_at TEXT
    );
    INSERT INTO sessions VALUES ('cli-1', '/work/app', '2026-12-19T09:00:00.000Z');
    INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_nano_aiu, created_at)
      VALUES ('cli-1', 'gpt-5', 1000, 40, 700, 100, 2500000000, '2026-12-19T09:01:00.000Z'),
             ('cli-1', 'gpt-5', 1200, 60, 900, 0, 500000000, '2026-12-19 09:02:00');
  `);
  db.close();
  const before = (await fs.readdir(copilotHome)).sort();

  let summary = summarizeUsage(await scanUsage(options), { now: options.now, days: 7 });
  let copilot = summary.totals.copilot;
  assert.equal(copilot.calls, 2);
  assert.equal(copilot.fresh, 200 + 300);
  assert.equal(copilot.cacheRead, 1600);
  assert.equal(copilot.cacheWrite, 100);
  assert.equal(copilot.output, 100);
  assert.equal(copilot.credits, 3);
  assert.equal(summary.byProject.find((row) => row.agent === 'copilot').label, 'app');
  assert.deepEqual((await fs.readdir(copilotHome)).sort(), before);

  // A database from before per-call output counts leaves the totals counting.
  await fs.rm(file);
  const old = new sqlite.DatabaseSync(file);
  old.exec("CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, input_tokens INTEGER, created_at TEXT); INSERT INTO assistant_usage_events VALUES (1, 'cli-1', 'gpt-5', 5, '2026-12-19T09:01:00.000Z');");
  old.close();
  summary = summarizeUsage(await scanUsage(options), { now: options.now, days: 7 });
  copilot = summary.totals.copilot;
  assert.equal(copilot.output, 999999);
  assert.equal(copilot.credits, 77);
});
