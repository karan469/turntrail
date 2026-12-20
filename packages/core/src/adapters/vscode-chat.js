import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTurn } from '../schema.js';
import { writeSession } from '../store.js';
import { cachedDiscovery, createBoundedTurnCollector, importSignature, pathsOverlap, reportDiscoveryError } from './common.js';
import { previewOf } from './preview.js';

// GitHub Copilot Chat in VS Code and the editors built on it (Insiders,
// VSCodium, Cursor, Windsurf and others). The editor, not Copilot, saves each
// chat:
//
//   <User>/workspaceStorage/<hash>/chatSessions/<id>.jsonl   chats in a folder
//   <User>/globalStorage/emptyWindowChatSessions/<id>.jsonl  chats in an empty window
//
// with `<hash>/workspace.json` naming the folder. Since VS Code 1.109 (February
// 2026) a chat is a journal: the first line holds the whole chat, and each later
// line sets, appends to or deletes one value in it (see VS Code's
// objectMutationLog.ts). Older chats are one JSON object in `<id>.json`, and VS
// Code keeps that file when it moves a chat to a journal, so a journal wins over
// a flat file with the same id.
//
// The format is the editor's own and is not published; every field is read
// defensively. Turntrail only reads these files.

const EDITORS = [
  ['Code', 'VS Code'],
  ['Code - Insiders', 'VS Code Insiders'],
  ['VSCodium', 'VSCodium'],
  ['Cursor', 'Cursor'],
  ['Windsurf', 'Windsurf'],
  ['Kiro', 'Kiro'],
  ['Trae', 'Trae']
];
// Remote servers keep their own user data under the remote home.
const REMOTE_EDITORS = [
  ['.vscode-server', 'VS Code'],
  ['.vscode-server-insiders', 'VS Code Insiders'],
  ['.cursor-server', 'Cursor']
];
// A chat bigger than this is not a chat anyone hands off; reading it whole
// would only cost memory.
const MAX_CHAT_BYTES = 256 * 1024 * 1024;
const COPILOT_CHAT_EXTENSION = 'github.copilot-chat';

// Every editor user-data folder that could hold chats. Tests and callers pass
// `vscodeUserDirs`; a caller that passes `home` without `env` gets folders
// under that home only, never the real profile.
export function vscodeUserDirs(options = {}) {
  if (Array.isArray(options.vscodeUserDirs)) {
    return options.vscodeUserDirs.map((item) => (typeof item === 'string' ? { dir: item, editor: 'VS Code' } : item));
  }
  const home = options.home || os.homedir();
  const env = options.env || (options.home ? {} : process.env);
  const platform = options.platform || process.platform;
  const base =
    platform === 'win32'
      ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    ...EDITORS.map(([dir, editor]) => ({ dir: path.join(base, dir, 'User'), editor })),
    ...REMOTE_EDITORS.map(([dir, editor]) => ({ dir: path.join(home, dir, 'data', 'User'), editor }))
  ];
}

export function isVscodeChatFile(filePath) {
  const parent = path.basename(path.dirname(String(filePath)));
  return (parent === 'chatSessions' || parent === 'emptyWindowChatSessions') && /\.jsonl?$/i.test(String(filePath));
}

// Chat files, newest first, each with the editor and the workspace storage
// folder it came from.
export async function listVscodeChatFiles(options = {}) {
  const files = [];
  for (const user of vscodeUserDirs(options)) {
    options.signal?.throwIfAborted();
    const stores = [];
    const workspaces = path.join(user.dir, 'workspaceStorage');
    for (const name of await readdirNames(workspaces)) {
      stores.push({ dir: path.join(workspaces, name, 'chatSessions'), workspaceDir: path.join(workspaces, name) });
    }
    stores.push({ dir: path.join(user.dir, 'globalStorage', 'emptyWindowChatSessions') });
    for (const store of stores) {
      const names = await readdirNames(store.dir);
      if (names.length === 0) continue;
      const journals = new Set(names.filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -'.jsonl'.length)));
      for (const name of names) {
        const journal = name.endsWith('.jsonl');
        if (!journal && !(name.endsWith('.json') && !journals.has(name.slice(0, -'.json'.length)))) continue;
        const full = path.join(store.dir, name);
        try {
          const stat = await fs.stat(full);
          if (!stat.isFile()) continue;
          files.push({
            path: full,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            modifiedAt: stat.mtime.toISOString(),
            editor: user.editor,
            workspaceDir: store.workspaceDir
          });
        } catch {
          // Gone between listing and stat.
        }
      }
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// One file's details when only its path is known.
export async function vscodeChatFileInfo(filePath, options = {}) {
  const absolute = path.resolve(String(filePath));
  if (!isVscodeChatFile(absolute)) throw new Error(`Not a VS Code chat file: ${absolute}`);
  const stat = await fs.stat(absolute);
  const parent = path.dirname(absolute);
  const known = vscodeUserDirs(options).find((user) => absolute.toLowerCase().startsWith(user.dir.toLowerCase() + path.sep));
  return {
    path: absolute,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    modifiedAt: stat.mtime.toISOString(),
    editor: known?.editor || 'VS Code',
    workspaceDir: path.basename(parent) === 'chatSessions' ? path.dirname(parent) : undefined
  };
}

export async function readVscodeChat(filePath) {
  const stat = await fs.stat(filePath);
  if (stat.size > MAX_CHAT_BYTES) throw new Error(`${path.basename(filePath)} is larger than ${MAX_CHAT_BYTES / 1024 / 1024} MB and was skipped.`);
  const text = await fs.readFile(filePath, 'utf8');
  const chat = filePath.endsWith('.jsonl') ? replayChatJournal(text) : JSON.parse(text);
  if (!chat || typeof chat !== 'object') throw new Error(`${path.basename(filePath)} does not hold a chat.`);
  return chat;
}

// Rebuild a chat from its journal the way VS Code does. A last line cut off
// mid-write is left for the next read.
export function replayChatJournal(text) {
  const lines = String(text).split('\n');
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  let state;
  for (let i = 0; i <= last; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (error) {
      if (i === last && state !== undefined) break;
      throw error;
    }
    if (entry?.kind === 0) {
      state = entry.v;
      continue;
    }
    if (state === undefined || !state || typeof state !== 'object') throw new Error('The chat journal has no starting entry.');
    if (!Array.isArray(entry?.k) || entry.k.length === 0) continue;
    const parent = walk(state, entry.k.slice(0, -1));
    if (!parent || typeof parent !== 'object') continue;
    const key = entry.k[entry.k.length - 1];
    if (entry.kind === 1) parent[key] = entry.v;
    else if (entry.kind === 3) delete parent[key];
    else if (entry.kind === 2) {
      const array = Array.isArray(parent[key]) ? parent[key] : [];
      if (Number.isInteger(entry.i)) array.length = Math.min(array.length, Math.max(0, entry.i));
      if (Array.isArray(entry.v)) array.push(...entry.v);
      parent[key] = array;
    }
  }
  if (state === undefined) throw new Error('The chat journal is empty.');
  return state;
}

function walk(value, keys) {
  let current = value;
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[key];
  }
  return current;
}

// The folder a workspace storage hash belongs to. A multi-root workspace is
// named by its `.code-workspace` file, so its folder stands in.
export async function vscodeWorkspaceFolder(workspaceDir) {
  if (!workspaceDir) return undefined;
  let workspace;
  try {
    workspace = JSON.parse(await fs.readFile(path.join(workspaceDir, 'workspace.json'), 'utf8'));
  } catch {
    return undefined;
  }
  const uri = typeof workspace?.folder === 'string' ? workspace.folder : typeof workspace?.workspace === 'string' ? workspace.workspace : '';
  const folder = uriPath(uri);
  if (!folder) return undefined;
  return workspace.folder ? folder : path.dirname(folder);
}

function uriPath(uri) {
  if (!uri) return undefined;
  try {
    if (uri.startsWith('file:')) return fileURLToPath(uri);
    // A remote folder (vscode-remote://ssh-remote+host/path) is named by its path.
    return decodeURIComponent(new URL(uri).pathname) || undefined;
  } catch {
    return undefined;
  }
}

// Requests that GitHub Copilot answered. Chats with other participants share
// the panel but are not Copilot's to count or hand off.
export function copilotRequests(chat) {
  return (Array.isArray(chat?.requests) ? chat.requests : []).filter((request) => {
    if (!request || typeof request !== 'object') return false;
    const extension = request.agent?.extensionId?.value ?? request.agent?.extensionId;
    return typeof extension !== 'string' || extension.toLowerCase() === COPILOT_CHAT_EXTENSION;
  });
}

export function requestText(request) {
  const message = request?.message;
  if (typeof message === 'string') return message;
  if (typeof message?.text === 'string') return message.text;
  if (Array.isArray(message?.parts)) return message.parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}

export function vscodeChatTitle(chat) {
  if (typeof chat?.customTitle === 'string' && chat.customTitle.trim()) return chat.customTitle.trim();
  const first = copilotRequests(chat).map(requestText).find((text) => text.trim());
  return first || '';
}

// `copilot/claude-sonnet-4` and `github.copilot-chat/gpt-4.1` are the model's
// name behind the provider prefix.
export function vscodeChatModel(value) {
  if (typeof value !== 'string' || !value) return undefined;
  return value.replace(/^(?:copilot|github\.copilot-chat)\//i, '');
}

// With the picker on Auto the request names `auto`; the model that answered is
// in the line the panel shows under the reply, "Claude Haiku 4.5 • 1x".
function answeringModel(request, result) {
  const chosen = vscodeChatModel(request?.modelId) || vscodeChatModel(record(result.metadata).modelId);
  if (chosen && chosen.toLowerCase() !== 'auto') return chosen;
  const shown = typeof result.details === 'string' ? result.details.split('•')[0].trim() : '';
  return shown || chosen;
}

const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const record = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const firstCount = (...values) => values.map(count).find((value) => value > 0) || 0;

// What one request used, as recorded by Copilot Chat. Since Copilot Chat 0.69
// a request carries `modelTotals` (every model call it made, per model) and
// `copilotCredits` (GitHub's bill for it). Before that it carries the prompt and
// output of its last model call only, in `result.usage` or `result.metadata`,
// so a request that called the model several times counts short. Chats from
// before early 2026 record nothing. Input counts include what was read from the
// prompt cache. Undefined when the request recorded nothing.
export function vscodeChatRequestUsage(request) {
  const result = record(request?.result);
  const metadata = record(result.metadata);
  const usage = record(result.usage);
  const model = answeringModel(request, result) || 'unknown';
  const creditsRaw = request?.copilotCredits ?? result.copilotCredits;
  const credits = typeof creditsRaw === 'number' && Number.isFinite(creditsRaw) && creditsRaw >= 0 ? creditsRaw : undefined;
  const rows = [];
  const totals = Array.isArray(request?.modelTotals) ? request.modelTotals : Array.isArray(result.modelTotals) ? result.modelTotals : undefined;
  if (totals) {
    for (const entry of totals) {
      if (!entry || typeof entry !== 'object') continue;
      const input = count(entry.inputTokens);
      const cached = count(entry.cachedTokens);
      rows.push({
        model: vscodeChatModel(entry.model || entry.modelId) || model,
        parts: { fresh: input >= cached ? input - cached : input, cacheWrite: 0, cacheRead: cached, output: count(entry.outputTokens) }
      });
    }
  }
  if (rows.length === 0) {
    const prompt = firstCount(metadata.promptTokens, result.promptTokens, request?.promptTokens, usage.promptTokens, usage.prompt_tokens);
    const output = firstCount(request?.completionTokens, metadata.outputTokens, result.outputTokens, request?.outputTokens, usage.completionTokens, usage.completion_tokens);
    const cached = Math.min(prompt, firstCount(metadata.cacheReadTokens, metadata.cachedTokens, usage.cacheReadTokens, usage.cachedTokens, usage.cached_tokens));
    if (prompt > 0 || output > 0) rows.push({ model, parts: { fresh: prompt - cached, cacheWrite: 0, cacheRead: cached, output } });
  }
  if (rows.length === 0 && credits === undefined) return undefined;
  if (rows.length === 0) rows.push({ model, parts: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0 } });
  const at = Number.isFinite(request?.timestamp) ? new Date(request.timestamp).toISOString() : undefined;
  return { at, rows, credits };
}

export async function discoverVscodeChatSessions(options = {}) {
  const root = options.root || process.cwd();
  const files = options.path ? [await vscodeChatFileInfo(options.path, options)] : await listVscodeChatFiles(options);
  const folders = new Map();
  const folderOf = async (workspaceDir) => {
    if (!workspaceDir) return undefined;
    if (!folders.has(workspaceDir)) folders.set(workspaceDir, await vscodeWorkspaceFolder(workspaceDir));
    return folders.get(workspaceDir);
  };
  const sessions = [];
  for (const file of files.slice(0, options.limit || 300)) {
    options.signal?.throwIfAborted();
    try {
      const cwd = await folderOf(file.workspaceDir);
      const probe = await cachedDiscovery(options, file, root, async () => {
        const chat = await readVscodeChat(file.path);
        const requests = copilotRequests(chat).map(requestText).filter((text) => text.trim());
        if (requests.length === 0) return undefined;
        return {
          sessionId: typeof chat.sessionId === 'string' && chat.sessionId ? chat.sessionId : chatIdFromPath(file.path),
          title: previewOf(vscodeChatTitle(chat)),
          latest: previewOf(requests.at(-1)),
          named: Boolean(typeof chat.customTitle === 'string' && chat.customTitle.trim())
        };
      });
      if (!probe) continue;
      const matchesProject = cwd ? await pathsOverlap(cwd, root, options) : false;
      if (!options.all && !matchesProject) continue;
      sessions.push({
        provider: 'github',
        surface: file.editor,
        format: 'vscode-chat',
        path: file.path,
        sessionId: probe.sessionId,
        cwd,
        title: probe.title,
        latest: probe.latest,
        named: probe.named || undefined,
        modifiedAt: file.modifiedAt,
        mtimeMs: file.mtimeMs,
        size: file.size,
        matchesProject
      });
    } catch (error) {
      reportDiscoveryError(options, file.path, error);
    }
  }
  return sessions;
}

// A chat Copilot compacted is imported from the last compaction: its summary,
// then everything after it. The whole chat stays in the editor's file.
export async function importVscodeChatSession(root, session, options = {}) {
  const chat = await readVscodeChat(session.path);
  const sessionId = session.sessionId || chat.sessionId || chatIdFromPath(session.path);
  const collector = createBoundedTurnCollector(options);
  const requests = copilotRequests(chat);
  const compaction = options.fromLastCompaction === false ? undefined : lastSummary(requests);
  const turns = vscodeChatToTurns(requests, { ...session, sessionId }, compaction);
  for (const turn of turns) collector.push(turn);
  if (collector.turns.length === 0) throw new Error(`No importable Copilot turns found in ${session.path}`);
  return writeSession(root, collector.turns, {
    provider: 'github',
    surface: 'ide',
    sessionId: `native-copilot-chat-${sessionId}`,
    sourcePath: session.path,
    sourceSize: session.size,
    sourceMtimeMs: session.mtimeMs,
    importSignature: importSignature(options),
    importedFrom: compaction ? { compactionRequest: compaction.request, compactions: compaction.count } : undefined,
    nativeSessionId: sessionId,
    title: session.title || previewOf(vscodeChatTitle(chat))
  });
}

// The last summary Copilot wrote when it compacted the conversation, with the
// request it belongs to and the tool round it summarised up to.
function lastSummary(requests) {
  let found;
  let count = 0;
  requests.forEach((request, index) => {
    const summaries = record(record(request.result).metadata).summaries;
    if (!Array.isArray(summaries)) return;
    for (const summary of summaries) {
      if (typeof summary?.text !== 'string' || !summary.text.trim()) continue;
      found = { request: index, text: summary.text, roundId: summary.toolCallRoundId };
      count++;
    }
  });
  return found ? { ...found, count } : undefined;
}

export function vscodeChatToTurns(requests, session, compaction) {
  const sessionId = session.sessionId || chatIdFromPath(session.path);
  const defaults = { provider: 'github', surface: 'ide', sessionId: `native-copilot-chat-${sessionId}` };
  const turns = [];
  const start = compaction ? compaction.request : 0;
  requests.slice(start).forEach((request, offset) => {
    const index = start + offset;
    const id = request.requestId || `${sessionId}-${index}`;
    const timestamp = Number.isFinite(request.timestamp) ? new Date(request.timestamp).toISOString() : session.modifiedAt;
    const model = answeringModel(request, record(request.result));
    let part = 0;
    const push = (role, content, extra = {}) => {
      if (!String(content || '').trim()) return;
      turns.push(createTurn({
        id: `vscode-chat-${id}-${part++}`,
        role,
        timestamp,
        content,
        metadata: { nativeProvider: 'copilot', nativeSessionId: sessionId, nativePath: session.path, requestIndex: index, ...extra }
      }, defaults));
    };
    const metadata = record(record(request.result).metadata);
    const rounds = Array.isArray(metadata.toolCallRounds) ? metadata.toolCallRounds : undefined;
    const compactedHere = compaction && index === compaction.request;
    if (compactedHere) push('system', `Copilot's summary of the conversation before this point:\n\n${compaction.text}`);
    else push('user', requestText(request));

    if (rounds && rounds.length > 0) {
      // Agent requests record every model call ("round"): what it said, the
      // tools it called and, separately, what each tool returned.
      const results = record(metadata.toolCallResults);
      let skipping = compactedHere && compaction.roundId !== undefined && rounds.some((round) => round?.id === compaction.roundId);
      for (const round of rounds) {
        if (!round || typeof round !== 'object') continue;
        if (skipping) {
          if (round.id === compaction.roundId) skipping = false;
          continue;
        }
        push('assistant', typeof round.response === 'string' ? round.response : '', { model });
        for (const call of Array.isArray(round.toolCalls) ? round.toolCalls : []) {
          if (!call || typeof call !== 'object') continue;
          const lines = [`Tool call: ${call.name || 'unknown'}`];
          if (call.arguments !== undefined && call.arguments !== '') lines.push(typeof call.arguments === 'string' ? call.arguments : safeJson(call.arguments));
          push('tool', lines.join('\n'), { toolName: call.name, toolCallId: call.id });
          const output = toolResultText(results[call.id]);
          if (output.trim()) push('tool', `Tool result:\n${output}`, { toolCallId: call.id });
        }
      }
      return;
    }

    // Otherwise the reply as the panel showed it: text, with the tools it ran
    // and the files it edited in between.
    let text = '';
    const flush = () => {
      push('assistant', text, { model });
      text = '';
    };
    for (const item of Array.isArray(request.response) ? request.response : []) {
      if (!item || typeof item !== 'object') continue;
      const kind = item.kind;
      if (kind === undefined || kind === 'markdownContent') {
        text += markdownValue(item.value ?? item.content);
      } else if (kind === 'inlineReference') {
        const ref = item.inlineReference;
        text += typeof item.name === 'string' ? item.name : uriLabel(ref?.uri ?? ref?.location?.uri ?? ref);
      } else if (kind === 'toolInvocationSerialized' || kind === 'toolInvocation') {
        flush();
        const message = markdownValue(item.pastTenseMessage) || markdownValue(item.invocationMessage);
        push('tool', [`Tool call: ${item.toolId || 'unknown'}`, message].filter(Boolean).join('\n'), { toolName: item.toolId, toolCallId: item.toolCallId });
      } else if (kind === 'textEditGroup' || kind === 'notebookEditGroup') {
        flush();
        const file = uriLabel(item.uri);
        if (file) push('tool', `Edited ${file}`, { toolName: 'edit' });
      }
    }
    flush();
  });
  return turns;
}

function markdownValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.value === 'string') return value.value;
  return '';
}

function uriLabel(uri) {
  if (!uri) return '';
  if (typeof uri === 'string') return uriPath(uri) || uri;
  if (typeof uri.fsPath === 'string') return uri.fsPath;
  if (typeof uri.path === 'string') return uri.path;
  return '';
}

// A tool result is a list of parts; text parts carry `value`, and the editor's
// own tools return rendered prompt elements whose text sits deeper inside.
function toolResultText(result) {
  if (!result || typeof result !== 'object') return '';
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts = [];
  const collect = (value, depth) => {
    if (depth > 30 || value === null || value === undefined) return;
    if (typeof value === 'string') return;
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      if (typeof value.text === 'string') texts.push(value.text);
      for (const [key, item] of Object.entries(value)) if (key !== 'text') collect(item, depth + 1);
    }
  };
  for (const part of parts) {
    if (typeof part?.value === 'string') texts.push(part.value);
    else collect(part?.value, 0);
  }
  return texts.join('');
}

function chatIdFromPath(filePath) {
  return path.basename(String(filePath)).replace(/\.jsonl?$/i, '');
}

async function readdirNames(dir) {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value ?? '');
  }
}
