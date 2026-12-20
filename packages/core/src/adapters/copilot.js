import fs from 'node:fs/promises';
import path from 'node:path';
import { createTurn } from '../schema.js';
import { writeSession } from '../store.js';
import {
  createBoundedTurnCollector,
  homePath,
  importSignature,
  jsonlFileInfo,
  listSessionFiles,
  pathsOverlap,
  readFirstJsonlObjects,
  readJsonlObjects,
  readLastJsonlObjects,
  reportDiscoveryError
} from './common.js';
import { previewOf } from './preview.js';
import { discoverVscodeChatSessions, importVscodeChatSession, isVscodeChatFile } from './vscode-chat.js';

// GitHub Copilot CLI sessions; Copilot Chat's chats in the editor are read by
// vscode-chat.js. Each CLI session is a folder under
// `~/.copilot/session-state/<id>/` (or `$COPILOT_HOME/session-state`) holding
// `events.jsonl`, an append-only event log, and `workspace.yaml` with the
// folder, branch and summary. Early CLIs wrote a flat `<id>.jsonl` instead.
//
// The format is not published. It is read from the event types Copilot's own
// SDK generates, and every field is read defensively. Events marked
// `ephemeral` are not meant to be kept and are skipped, as are events a
// subagent wrote (`agentId`), which belong to its own task.
export const COPILOT_PROVIDER = 'github';

export function copilotDataHome(options = {}) {
  return options.copilotHome || process.env.COPILOT_HOME || (options.home ? path.join(options.home, '.copilot') : homePath('.copilot'));
}

export function copilotSessionStateDir(options = {}) {
  return options.copilotSessionStateDir || path.join(copilotDataHome(options), 'session-state');
}

// A session's event log: `<id>/events.jsonl`, or an early CLI's flat `<id>.jsonl`.
export function isCopilotEventsFile(filePath, stateDir) {
  const relative = path.relative(stateDir, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(/[\\/]/);
  if (parts.length === 2) return parts[1] === 'events.jsonl';
  return parts.length === 1 && parts[0].endsWith('.jsonl');
}

// Copilot's chats from both places it runs: Copilot CLI's sessions and the
// chats the editor saved for Copilot Chat. `copilotSources` narrows that to
// 'cli' or 'editor'.
export async function discoverCopilotSessions(options = {}) {
  if (options.path) {
    return isVscodeChatFile(options.path) ? discoverVscodeChatSessions(options) : discoverCopilotCliSessions(options);
  }
  const sources = options.copilotSources || ['cli', 'editor'];
  const found = [];
  if (sources.includes('cli')) found.push(...(await discoverCopilotCliSessions(options)));
  if (sources.includes('editor')) found.push(...(await discoverVscodeChatSessions(options)));
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, options.limit || 300);
}

async function discoverCopilotCliSessions(options = {}) {
  const root = options.root || process.cwd();
  const stateDir = copilotSessionStateDir(options);
  const files = options.path
    ? [await jsonlFileInfo(options.path)]
    : (await listSessionFiles(stateDir, {
        extensions: ['.jsonl'],
        signal: options.signal,
        maxFiles: options.maxDiscoveryFiles,
        maxEntries: options.maxDiscoveryEntries
      })).filter((file) => isCopilotEventsFile(file.path, stateDir));
  const sessions = [];

  for (const file of files.slice(0, options.limit || 300)) {
    options.signal?.throwIfAborted();
    try {
      const head = await readFirstJsonlObjects(file.path, 80, options);
      const tail = await readLastJsonlObjects(file.path, 60, undefined, options);
      const events = [...head, ...tail].filter(keptEvent);
      if (events.length === 0) continue;
      const start = events.find((event) => event.type === 'session.start')?.data || {};
      const workspace = await readWorkspace(file.path);
      const requests = events.filter((event) => event.type === 'user.message').map((event) => messageText(event.data));
      if (requests.length === 0) continue;
      const cwd = workspace.cwd || start.context?.cwd;
      const matchesProject = cwd ? await pathsOverlap(cwd, root, options) : false;
      if (!options.all && !matchesProject) continue;
      const sessionId = start.sessionId || workspace.id || copilotSessionId(file.path);

      sessions.push({
        provider: COPILOT_PROVIDER,
        surface: 'cli',
        path: file.path,
        sessionId,
        cwd,
        title: previewOf(workspace.summary || workspace.name || requests[0] || ''),
        latest: previewOf(requests.at(-1) || ''),
        modifiedAt: file.modifiedAt,
        mtimeMs: file.mtimeMs,
        size: file.size,
        matchesProject
      });
    } catch (error) {
      reportDiscoveryError(options, file.path, error);
    }
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Like the Claude and Codex imports, a compacted session is imported from its
// last compaction: the summary Copilot wrote, then everything since. The whole
// session stays in the native file.
export async function importCopilotSession(root, session, options = {}) {
  if (session.format === 'vscode-chat' || isVscodeChatFile(session.path)) return importVscodeChatSession(root, session, options);
  const collector = createBoundedTurnCollector(options);
  const sessionId = session.sessionId || copilotSessionId(session.path);
  const compaction = options.fromLastCompaction === false ? undefined : await lastCompaction(session.path, options);
  await readJsonlObjects(session.path, (event, lineNumber) => {
    for (const turn of copilotEventToTurns(event, session, lineNumber)) collector.push(turn);
  }, compaction ? { ...options, lineFilter: (line, lineNumber) => lineNumber >= compaction.line } : options);
  if (collector.turns.length === 0) throw new Error(`No importable Copilot turns found in ${session.path}`);
  return writeSession(root, collector.turns, {
    provider: COPILOT_PROVIDER,
    surface: 'cli',
    sessionId: `native-copilot-${sessionId}`,
    sourcePath: session.path,
    sourceSize: session.size,
    sourceMtimeMs: session.mtimeMs,
    importSignature: importSignature(options),
    importedFrom: compaction ? { compactionLine: compaction.line, compactions: compaction.count } : undefined,
    nativeSessionId: sessionId,
    title: session.title
  });
}

export function copilotEventToTurns(event, session, lineNumber) {
  if (!keptEvent(event)) return [];
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const sessionId = session.sessionId || copilotSessionId(session.path);
  const defaults = { provider: COPILOT_PROVIDER, surface: 'cli', sessionId: `native-copilot-${sessionId}` };
  const metadata = (extra) => ({
    nativeProvider: 'copilot',
    nativeType: event.type,
    nativeSessionId: sessionId,
    nativePath: session.path,
    lineNumber,
    ...extra
  });
  const turn = (suffix, role, content, extra = {}) => createTurn({
    id: `copilot-${event.id || `${sessionId}-${lineNumber}`}${suffix}`,
    role,
    timestamp: event.timestamp || session.modifiedAt,
    content,
    metadata: metadata(extra)
  }, defaults);

  if (event.type === 'user.message') {
    const content = messageText(data);
    return content.trim() ? [turn('', 'user', content)] : [];
  }
  if (event.type === 'assistant.message') {
    const turns = [];
    const content = messageText(data);
    if (content.trim()) turns.push(turn('', 'assistant', content, { model: data.model }));
    for (const [index, request] of (Array.isArray(data.toolRequests) ? data.toolRequests : []).entries()) {
      if (!request || typeof request !== 'object') continue;
      const lines = [`Tool call: ${request.name || 'unknown'}`];
      if (request.intentionSummary) lines.push(String(request.intentionSummary));
      if (request.arguments !== undefined) lines.push(safeJson(request.arguments));
      turns.push(turn(`-tool-${request.toolCallId || index}`, 'tool', lines.join('\n'), { toolName: request.name }));
    }
    return turns;
  }
  if (event.type === 'tool.execution_complete') {
    const result = toolResultText(data);
    if (!result.trim()) return [];
    const status = data.success === false ? 'failed' : 'completed';
    return [turn('', 'tool', `Tool result (${status}):\n${result}`, { toolCallId: data.toolCallId })];
  }
  if (event.type === 'session.compaction_complete' && typeof data.summaryContent === 'string' && data.summaryContent.trim()) {
    return [turn('', 'system', `Copilot's summary of the conversation before this point:\n\n${data.summaryContent}`)];
  }
  return [];
}

function keptEvent(event) {
  return Boolean(
    event && typeof event === 'object' && typeof event.type === 'string' &&
      event.type !== 'parse_error' && event.type !== 'oversized_line' &&
      event.ephemeral !== true && !event.agentId
  );
}

function messageText(data) {
  if (!data || typeof data !== 'object') return '';
  const content = data.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
  }
  return '';
}

function toolResultText(data) {
  const result = data.result;
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if (typeof result.content === 'string') return result.content;
    if (typeof result.detailedContent === 'string') return result.detailedContent;
    return safeJson(result);
  }
  if (data.error) return typeof data.error === 'string' ? data.error : safeJson(data.error);
  return '';
}

async function lastCompaction(filePath, options) {
  let found;
  let count = 0;
  await readJsonlObjects(filePath, (event, lineNumber) => {
    if (event?.type === 'session.compaction_complete' && event.data?.success !== false && event.data?.summaryContent) {
      found = lineNumber;
      count++;
    }
  }, {
    ...options,
    lineFilter: (line) => line.includes('"session.compaction_complete"')
  });
  return found ? { line: found, count } : undefined;
}

// workspace.yaml is flat `key: value` lines; only plain scalars are read.
async function readWorkspace(eventsPath) {
  if (path.basename(eventsPath) !== 'events.jsonl') return {};
  let text;
  try {
    text = await fs.readFile(path.join(path.dirname(eventsPath), 'workspace.yaml'), 'utf8');
  } catch {
    return {};
  }
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (!value || value === '|' || value === '>' || value.startsWith('|') || value.startsWith('>')) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      try {
        value = value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1).replace(/''/g, "'");
      } catch {
        value = value.slice(1, -1);
      }
    }
    values[match[1]] = value;
  }
  return values;
}

function copilotSessionId(filePath) {
  return path.basename(filePath) === 'events.jsonl'
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, '.jsonl');
}

function safeJson(value) {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    return String(value ?? '');
  }
}
