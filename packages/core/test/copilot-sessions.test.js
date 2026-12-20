import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  discoverNativeSessions,
  importNativeSession,
  scanUsage,
  summarizeUsage,
  USAGE_AGENTS,
  usageLocations
} from '../src/index.js';

// Event lines in the shape Copilot CLI 1.0.x writes to
// ~/.copilot/session-state/<id>/events.jsonl. Identifiers are invented.
function line(type, data, extra = {}) {
  return JSON.stringify({ type, data, id: extra.id || `${type}-${Math.random().toString(36).slice(2)}`, timestamp: extra.timestamp || '2026-12-19T10:00:00.000Z', parentId: null, ...extra });
}

function shutdown(timestamp, metrics) {
  return line('session.shutdown', {
    shutdownType: 'routine',
    totalPremiumRequests: 0.66,
    totalNanoAiu: 9334625000,
    modelMetrics: metrics,
    currentModel: Object.keys(metrics)[0]
  }, { timestamp });
}

const metric = (count, input, output, cacheRead, cacheWrite) => ({
  requests: { count, cost: 0 },
  usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: 0 },
  totalNanoAiu: 1
});

async function sandbox(project) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-copilot-cli-'));
  const copilotHome = path.join(home, '.copilot');
  const root = project || path.join(home, 'project');
  await fs.mkdir(root, { recursive: true });
  return {
    home,
    root,
    copilotHome,
    options: {
      home,
      root,
      copilotHome,
      claudeHome: path.join(home, '.claude'),
      codexHome: path.join(home, '.codex'),
      usageIndexPath: path.join(home, 'usage-index.json')
    }
  };
}

async function writeSession(copilotHome, id, lines, workspace) {
  const dir = path.join(copilotHome, 'session-state', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
  if (workspace) await fs.writeFile(path.join(dir, 'workspace.yaml'), workspace);
  return path.join(dir, 'events.jsonl');
}

test('Copilot CLI sessions are discovered for the project they ran in', async () => {
  const { root, copilotHome, options } = await sandbox();
  await writeSession(copilotHome, 'aaaa-1111', [
    line('session.start', { sessionId: 'aaaa-1111', copilotVersion: '1.0.129', context: { cwd: root, branch: 'main' } }),
    line('user.message', { content: 'Add a retry to the uploader' }),
    line('assistant.message', { content: 'Done.', model: 'claude-sonnet-4.6' }),
    line('user.message', { content: 'Now add tests' })
  ], `id: aaaa-1111\ncwd: ${JSON.stringify(root)}\nsummary: Uploader retries\n`);
  await writeSession(copilotHome, 'bbbb-2222', [
    line('session.start', { sessionId: 'bbbb-2222', context: { cwd: path.join(path.dirname(root), 'elsewhere') } }),
    line('user.message', { content: 'Unrelated work' })
  ]);
  // A file a session's tools happened to create is not a session.
  await fs.mkdir(path.join(copilotHome, 'session-state', 'aaaa-1111', 'files'), { recursive: true });
  await fs.writeFile(path.join(copilotHome, 'session-state', 'aaaa-1111', 'files', 'data.jsonl'), '{"type":"user.message"}\n');

  const sessions = await discoverNativeSessions('copilot', options);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].provider, 'github');
  assert.equal(sessions[0].sessionId, 'aaaa-1111');
  assert.equal(sessions[0].title, 'Uploader retries');
  assert.equal(sessions[0].latest, 'Now add tests');
  assert.equal(sessions[0].matchesProject, true);

  const all = await discoverNativeSessions('github', { ...options, all: true });
  assert.equal(all.length, 2);
});

test('a Copilot CLI session imports its messages, tool calls and results, without subagent or ephemeral events', async () => {
  const { root, copilotHome, options } = await sandbox();
  const file = await writeSession(copilotHome, 'cccc-3333', [
    line('session.start', { sessionId: 'cccc-3333', context: { cwd: root } }),
    line('user.message', { content: 'Fix the flaky test' }, { id: 'u1' }),
    line('assistant.message', {
      content: 'Looking at it.',
      model: 'gpt-5.2',
      toolRequests: [{ toolCallId: 't1', name: 'bash', arguments: { command: 'npm test' }, intentionSummary: 'Run the tests' }]
    }, { id: 'a1' }),
    line('tool.execution_complete', { toolCallId: 't1', success: true, result: { content: '1 failing' } }, { id: 'r1' }),
    line('assistant.message', { content: 'Subagent chatter' }, { id: 'sub', agentId: 'explore-1' }),
    line('session.title_changed', { title: 'Flaky' }, { id: 'eph', ephemeral: true }),
    line('assistant.message', { content: 'Fixed: the timeout was too short.' }, { id: 'a2' })
  ]);
  const result = await importNativeSession(root, 'copilot', { ...options, path: file });
  const ledger = await fs.readFile(result.path, 'utf8');
  const turns = ledger.trim().split('\n').map((text) => JSON.parse(text));
  assert.deepEqual(turns.map((turn) => turn.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(turns[0].provider, 'github');
  assert.match(turns[2].content, /^Tool call: bash\nRun the tests/);
  assert.match(turns[3].content, /^Tool result \(completed\):\n1 failing/);
  assert.doesNotMatch(ledger, /Subagent chatter/);
});

test('a compacted Copilot CLI session is imported from its last compaction', async () => {
  const { root, copilotHome, options } = await sandbox();
  const file = await writeSession(copilotHome, 'dddd-4444', [
    line('session.start', { sessionId: 'dddd-4444', context: { cwd: root } }),
    line('user.message', { content: 'Old request before compaction' }),
    line('session.compaction_complete', { success: true, summaryContent: 'The user is refactoring the parser.' }),
    line('user.message', { content: 'Continue with the lexer' })
  ]);
  const result = await importNativeSession(root, 'copilot', { ...options, path: file });
  const ledger = await fs.readFile(result.path, 'utf8');
  assert.doesNotMatch(ledger, /Old request before compaction/);
  assert.match(ledger, /refactoring the parser/);
  assert.match(ledger, /Continue with the lexer/);

  const whole = await importNativeSession(root, 'copilot', { ...options, path: file, fromLastCompaction: false, force: true });
  assert.match(await fs.readFile(whole.path, 'utf8'), /Old request before compaction/);
});

test('Copilot CLI usage is counted from session totals, by growth when a session resumes', async () => {
  const { root, copilotHome, options } = await sandbox();
  assert.ok(USAGE_AGENTS.includes('copilot'));
  const locations = await usageLocations(options);
  assert.ok(locations.some((location) => location.agent === 'copilot'));

  const file = await writeSession(copilotHome, 'eeee-5555', [
    line('session.start', { sessionId: 'eeee-5555', context: { cwd: root } }),
    line('user.message', { content: 'Profile the build' }),
    shutdown('2026-12-19T10:30:00.000Z', { 'claude-haiku-4.5': metric(11, 310703, 3254, 270680, 39941) })
  ]);
  const now = () => Date.parse('2026-12-20T12:00:00.000Z');
  let index = await scanUsage({ ...options, now });
  let summary = summarizeUsage(index, { days: 30, now });
  const week = summary.windows.copilot.last7;
  assert.equal(week.output, 3254);
  assert.equal(week.cacheRead, 270680);
  assert.equal(week.cacheWrite, 39941);
  assert.equal(week.fresh, 310703 - 270680 - 39941);
  assert.equal(week.calls, 11);
  assert.ok(summary.byModel.some((row) => row.key === 'copilot|claude-haiku-4.5'));
  assert.ok(summary.byProject.some((row) => row.agent === 'copilot' && row.label === path.basename(root)));

  // Resumed: the next shutdown is cumulative, so only the growth is new.
  await fs.appendFile(file, `${[
    line('session.resume', { context: { cwd: root } }),
    shutdown('2026-12-19T11:30:00.000Z', {
      'claude-haiku-4.5': metric(15, 410703, 4254, 350680, 49941),
      'gpt-5.2': metric(2, 1000, 200, 0, 0)
    })
  ].join('\n')}\n`);
  index = await scanUsage({ ...options, now });
  summary = summarizeUsage(index, { days: 30, now });
  assert.equal(summary.windows.copilot.last7.output, 4254 + 200);
  assert.equal(summary.windows.copilot.last7.calls, 15 + 2);

  // A leg whose counters fell started over and is counted whole.
  await fs.appendFile(file, `${shutdown('2026-12-19T12:30:00.000Z', { 'gpt-5.2': metric(1, 500, 50, 0, 0) })}\n`);
  index = await scanUsage({ ...options, now });
  summary = summarizeUsage(index, { days: 30, now });
  assert.equal(summary.windows.copilot.last7.output, 4254 + 200 + 50);
  assert.equal(summary.daily.at(-2).copilot.output, 4254 + 200 + 50, 'the daily series carries the Copilot series');
});

test('per-call Copilot usage records replace session totals and are counted once', async () => {
  const { root, copilotHome, options } = await sandbox();
  const record = (id, output) => line('session.usage_record', {
    usage: { model: 'gpt-5.2', inputTokens: 1000, outputTokens: output, cacheReadTokens: 400, cacheWriteTokens: 0, accounting: { usageId: id } }
  }, { timestamp: '2026-12-19T09:00:00.000Z' });
  await writeSession(copilotHome, 'ffff-6666', [
    line('session.start', { sessionId: 'ffff-6666', context: { cwd: root } }),
    shutdown('2026-12-19T08:30:00.000Z', { 'gpt-5.2': metric(1, 999, 999, 0, 0) }),
    record('u-1', 10),
    record('u-1', 10),
    record('u-2', 20),
    shutdown('2026-12-19T09:30:00.000Z', { 'gpt-5.2': metric(5, 9999, 9999, 0, 0) })
  ]);
  const now = () => Date.parse('2026-12-20T12:00:00.000Z');
  const summary = summarizeUsage(await scanUsage({ ...options, now }), { days: 30, now });
  assert.equal(summary.windows.copilot.last7.output, 30);
  assert.equal(summary.windows.copilot.last7.calls, 2);
  assert.equal(summary.windows.copilot.last7.fresh, 1200);
});
