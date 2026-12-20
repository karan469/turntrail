import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir, pathExists, writeFileAtomic } from './fs-utils.js';
import { accountsRoot, listAccounts } from './accounts/store.js';
import { claudeHome, defaultClaudeHome } from './accounts/claude.js';
import { codexHome, defaultCodexHome } from './accounts/codex.js';
import { readCodexThreadNames } from './adapters/codex-index.js';
import { copilotDataHome, copilotSessionStateDir, isCopilotEventsFile } from './adapters/copilot.js';
import { checkCodexStorage, loadSqlite } from './adapters/codex-storage.js';
import {
  copilotRequests,
  listVscodeChatFiles,
  readVscodeChat,
  vscodeChatRequestUsage,
  vscodeChatTitle,
  vscodeWorkspaceFolder
} from './adapters/vscode-chat.js';
import { isZstdTranscript, openTranscript, zstdSupported } from './adapters/common.js';

// Token use, read from the transcripts the agents already write.
//
// Nothing here reaches the network. Claude Code records the provider's usage
// figures on every model reply; Codex records them on every turn; GitHub
// Copilot CLI records per-model totals when a session ends. Turntrail
// reads those figures from every transcript folder on the machine, the default
// homes and each managed account's, and keeps a small index of hourly totals
// so a later pass reads only what was appended since.
//
// Copilot has two more records. Copilot CLI also logs every model call in
// `~/.copilot/session-store.db`, which is read when this Node.js has
// `node:sqlite` and then counts instead of the session totals. Copilot Chat in
// VS Code and the editors built on it saves each chat with, since early 2026,
// the tokens of every request, and since Copilot Chat 0.69 the AI Credits
// GitHub billed for it. Credits are recorded wherever Copilot writes them.
//
// The figures are counted in four parts, because they cost and count against
// limits very differently:
//   fresh       input not served from the prompt cache
//   cacheWrite  input written into the prompt cache (Claude)
//   cacheRead   input served from the prompt cache; each turn re-reads the
//               conversation, so this is most of the raw total
//   output      generated tokens, reasoning included
// "Work" is fresh + cacheWrite + output: tokens excluding cache reads,
// including any previously processed input that missed the cache.

// 3: bounded reprocessing estimates and the last request's cache split.
const INDEX_VERSION = 3;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CLAUDE_RECENT_IDS = 64;
export const USAGE_AGENTS = ['claude', 'codex', 'copilot'];
export const USAGE_AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot' };

export function usageIndexPath(options = {}) {
  return options.usageIndexPath || path.join(accountsRoot(options), 'usage', 'usage-index.json');
}

// Every folder that can hold transcripts with usage, labelled with the account
// that writes there. The default homes belong to whichever account is active,
// which history does not record, so they are labelled as the default.
export async function usageLocations(options = {}) {
  const accounts = await listAccounts(options).catch(() => []);
  const locations = [
    { agent: 'claude', dir: path.join(defaultClaudeHome(options), 'projects'), account: 'default' },
    { agent: 'codex', dir: path.join(defaultCodexHome(options), 'sessions'), account: 'default' },
    { agent: 'codex', dir: path.join(defaultCodexHome(options), 'archived_sessions'), account: 'default' },
    // Copilot CLI keeps one folder per session; only its event log has usage.
    { agent: 'copilot', dir: copilotSessionStateDir(options), account: 'default', include: isCopilotEventsFile },
    { agent: 'copilot', kind: 'copilot-store', path: path.join(copilotDataHome(options), 'session-store.db'), account: 'default' },
    { agent: 'copilot', kind: 'vscode-chat', account: 'default' }
  ];
  for (const account of accounts) {
    if (account.provider === 'claude') {
      locations.push({ agent: 'claude', dir: path.join(claudeHome(account.id, options), 'projects'), account: account.id, label: account.label });
    } else if (account.provider === 'codex') {
      const home = codexHome(account.id, options);
      locations.push({ agent: 'codex', dir: path.join(home, 'sessions'), account: account.id, label: account.label });
      locations.push({ agent: 'codex', dir: path.join(home, 'archived_sessions'), account: account.id, label: account.label });
    }
  }
  return locations;
}

// Codex chats the scan cannot read, for every Codex home it covers. Their
// tokens are missing from the totals, which should be said rather than shown
// as a smaller number.
export async function usageStorageProblems(options = {}) {
  const locations = options.locations || (await usageLocations(options));
  const homes = [...new Set(locations.filter((location) => location.agent === 'codex').map((location) => path.dirname(location.dir)))];
  return checkCodexStorage({ ...options, homes });
}

function emptyIndex() {
  return { version: INDEX_VERSION, tzOffsetMinutes: new Date().getTimezoneOffset(), files: {}, labels: {}, stores: {} };
}

// Copilot CLI logs read before AI Credits were recorded are read again, once.
const COPILOT_LOG_FORMAT = 2;

export async function readUsageIndex(options = {}) {
  const file = usageIndexPath(options);
  if (!(await pathExists(file))) return emptyIndex();
  try {
    const index = JSON.parse(await fs.readFile(file, 'utf8'));
    // Hours are bucketed in local time, so a different timezone means every
    // bucket boundary is in the wrong place: start over.
    if (index?.version !== INDEX_VERSION || index.tzOffsetMinutes !== new Date().getTimezoneOffset()) return emptyIndex();
    index.files ||= {};
    index.labels ||= {};
    index.stores ||= {};
    for (const [file, entry] of Object.entries(index.files)) {
      if (entry?.agent === 'copilot' && !entry.source && entry.format !== COPILOT_LOG_FORMAT) delete index.files[file];
    }
    return index;
  } catch {
    return emptyIndex();
  }
}

// Bring the index up to date: new files are read whole, grown files from where
// the last pass stopped, rewritten or shrunk files from the start, and files
// that disappeared are dropped. Returns the index; also writes it unless
// `persist: false`.
export async function scanUsage(options = {}) {
  const index = options.index || (await readUsageIndex(options));
  const locations = options.locations || (await usageLocations(options));
  const seen = new Set();
  const stats = { files: 0, read: 0, bytes: 0 };

  index.stores ||= {};
  for (const location of locations) {
    if (location.label) index.labels[location.account] = location.label;
    if (location.kind === 'copilot-store') {
      await scanCopilotStore(index, location, seen, stats, options);
      continue;
    }
    const files = location.kind === 'vscode-chat' ? await listVscodeChatFiles(options) : await listJsonl(location.dir, options);
    for (const file of files) {
      if (location.include && !location.include(file.path, location.dir)) continue;
      options.signal?.throwIfAborted();
      seen.add(file.path);
      stats.files++;
      let entry = index.files[file.path];
      if (entry && entry.size === file.size && entry.mtimeMs === file.mtimeMs) continue;
      // The editor rewrites a chat rather than appending to it, so a changed
      // one is read whole.
      if (location.kind === 'vscode-chat') {
        index.files[file.path] = await readVscodeChatUsage(file, location, options);
        stats.read++;
        stats.bytes += file.size;
        continue;
      }
      // A compressed chat is rewritten whole rather than appended to, so a
      // changed one is read again from the start.
      if (!entry || file.size < entry.offset || entry.agent !== location.agent || isZstdTranscript(file.path)) {
        entry = { agent: location.agent, account: location.account, offset: 0, state: {}, buckets: {} };
        if (location.agent === 'copilot') entry.format = COPILOT_LOG_FORMAT;
      }
      entry.account = location.account;
      let consumed;
      try {
        consumed = await readFrom(file.path, entry.offset, (line) => parseLine(entry, line));
      } catch (error) {
        // A compressed chat that will not decompress is left out, and the
        // storage check names it, rather than stopping the whole scan.
        if (!isZstdTranscript(file.path) || options.signal?.aborted) throw error;
        continue;
      }
      stats.read++;
      stats.bytes += consumed;
      entry.offset += consumed;
      entry.size = file.size;
      entry.mtimeMs = file.mtimeMs;
      index.files[file.path] = entry;
    }
  }
  for (const known of Object.keys(index.files)) if (!seen.has(known)) delete index.files[known];
  preferCopilotStore(index);

  // Codex keeps its chat names outside the transcript, keyed by thread id.
  const names = await readCodexThreadNames({
    ...options,
    sessionIndex: options.sessionIndex || path.join(defaultCodexHome(options), 'session_index.jsonl')
  }).catch(() => new Map());
  for (const entry of Object.values(index.files)) {
    if (entry.agent === 'codex' && entry.sessionId && names.get(entry.sessionId)) entry.title = names.get(entry.sessionId);
  }

  index.scannedAt = new Date((options.now || Date.now)()).toISOString();
  if (options.persist !== false) {
    const target = usageIndexPath(options);
    await ensureDir(path.dirname(target));
    await writeFileAtomic(target, JSON.stringify(index));
  }
  Object.defineProperty(index, 'lastScan', { value: stats, enumerable: false, configurable: true, writable: true });
  return index;
}

// Transcripts under a folder, including the ones Codex compressed. A chat with
// both copies, which happens only for a moment while Codex compresses or
// restores it, counts once, from the plain one.
async function listJsonl(dir, options) {
  const files = await listTranscripts(dir, options);
  const plain = new Set(files.map((file) => file.path));
  return files.filter((file) => !isZstdTranscript(file.path) || !plain.has(file.path.slice(0, -'.zst'.length)));
}

async function listTranscripts(dir, options, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await listTranscripts(full, options, out);
    else if (entry.isFile() && (entry.name.endsWith('.jsonl') || (zstdSupported && isZstdTranscript(entry.name)))) {
      try {
        const stat = await fs.stat(full);
        out.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // Gone between listing and stat.
      }
    }
  }
  return out;
}

// Reads complete lines from `start` and returns how many bytes they covered,
// so a line still being written is left for the next pass. Lines over 8 MiB
// (Codex compaction records) are passed over without being held in memory;
// none of them carry usage. A compressed chat is always read from the start,
// decompressed in memory and never written.
async function readFrom(file, start, onLine) {
  let consumed = 0;
  let parts = [];
  let partBytes = 0;
  let skipping = false;
  const stream = isZstdTranscript(file) ? openTranscript(file) : createReadStream(file, { start });
  for await (const chunk of stream) {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(0x0a, from);
      if (newline < 0) break;
      const piece = chunk.subarray(from, newline);
      const lineBytes = partBytes + piece.length + 1;
      if (!skipping) {
        const buffer = parts.length > 0 ? Buffer.concat([...parts, piece]) : piece;
        onLine(buffer.toString('utf8'));
      }
      consumed += lineBytes;
      parts = [];
      partBytes = 0;
      skipping = false;
      from = newline + 1;
    }
    if (from < chunk.length) {
      const rest = chunk.subarray(from);
      partBytes += rest.length;
      if (!skipping) {
        parts.push(Buffer.from(rest));
        if (partBytes > MAX_LINE_BYTES) {
          skipping = true;
          parts = [];
        }
      }
    }
  }
  return consumed;
}

function localHourKey(iso) {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return undefined;
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}`;
}

// Bucket layout, one per local hour and model:
//   [0] fresh       uncached input
//   [1] cacheWrite  input written to the prompt cache
//   [2] cacheRead   input served from the prompt cache
//   [3] output
//   [4] calls
//   [5] resent      estimated previously processed input, not a provider fact
//   [6] resentAfterPause  the part of resent that followed a pause
//   [7] credits     GitHub AI Credits billed, where Copilot recorded them
function addUsage(entry, at, model, usage, sign = 1, calls = 1, credits = 0) {
  const hour = localHourKey(at);
  if (!hour) return undefined;
  const key = `${hour}|${model || 'unknown'}`;
  const bucket = (entry.buckets[key] ||= [0, 0, 0, 0, 0, 0, 0]);
  bucket[0] += sign * usage.fresh;
  bucket[1] += sign * usage.cacheWrite;
  bucket[2] += sign * usage.cacheRead;
  bucket[3] += sign * usage.output;
  bucket[4] += sign * calls;
  bucket[5] = (bucket[5] || 0) + sign * (usage.resent || 0);
  bucket[6] = (bucket[6] || 0) + sign * (usage.resentAfterPause || 0);
  if (credits) bucket[7] = (bucket[7] || 0) + sign * credits;
  return key;
}

const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

// Usage counters do not identify repeated content or explain cache misses.
// Estimate reprocessing only with a prior large context and a majority miss,
// bounded by the prior context not accounted for by current cache reads.
// A pause is an observed interval, never proof of a provider's cache TTL.
const RESEND_MIN_CONTEXT = 20000;
const PAUSE_MS = 5 * 60 * 1000;

function classifyResend(entry, at, context, uncached, cached) {
  const time = Date.parse(at);
  const previous = entry.state.lastAt;
  const previousContext = entry.lastContext || 0;
  entry.state.lastAt = Number.isFinite(time) ? time : previous;
  entry.lastContext = context;
  entry.lastCachedInput = cached;
  entry.lastCallAt = at;
  if (!previous || previousContext < RESEND_MIN_CONTEXT || context < RESEND_MIN_CONTEXT || uncached <= context / 2) {
    return { resent: 0, resentAfterPause: 0 };
  }
  const resent = Math.min(uncached, Math.max(0, previousContext - cached));
  const paused = Number.isFinite(time) && time - previous > PAUSE_MS;
  return { resent, resentAfterPause: paused ? resent : 0 };
}

function parseLine(entry, line) {
  if (entry.agent === 'claude') parseClaudeLine(entry, line);
  else if (entry.agent === 'copilot') parseCopilotLine(entry, line);
  else parseCodexLine(entry, line);
}

// One Claude reply is written as several lines, one per content block, each
// with the same usage; the request id says which lines are the same reply.
function parseClaudeLine(entry, line) {
  if (!entry.cwd && line.includes('"cwd"')) {
    const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
    if (cwd) entry.cwd = JSON.parse(`"${cwd[1]}"`);
  }
  // Claude names its chats itself; the latest name is the one it shows.
  if (line.includes('"aiTitle"')) {
    try {
      const title = JSON.parse(line).aiTitle;
      if (typeof title === 'string' && title.trim()) entry.title = title.trim().slice(0, 160);
    } catch {
      // Not a title line after all.
    }
  }
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  const message = event.message;
  if (event.type !== 'assistant' || !message?.usage || !event.timestamp || message.model === '<synthetic>') return;
  const id = event.requestId || message.id || event.uuid;
  const recent = (entry.state.recent ||= []);
  if (id && recent.includes(id)) return;
  if (id) {
    recent.push(id);
    if (recent.length > CLAUDE_RECENT_IDS) recent.shift();
  }
  const usage = message.usage;
  const fresh = num(usage.input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  addUsage(entry, event.timestamp, message.model, {
    fresh,
    cacheWrite,
    cacheRead,
    output: num(usage.output_tokens),
    ...classifyResend(entry, event.timestamp, fresh + cacheWrite + cacheRead, fresh + cacheWrite, cacheRead)
  });
}

// Codex: per-response records where the client writes them, otherwise the
// per-turn figure on token_count events. The running total is not used: a
// forked or resumed thread starts with its parent's total already in it, and
// summing totals counted that work twice (measured: five times too much on
// one machine). Repeated token_count events with an unchanged total are the
// same turn reported again.
function parseCodexLine(entry, line) {
  const head = line.slice(0, 300);
  if (head.includes('"type":"session_meta"')) {
    try {
      const payload = JSON.parse(line).payload || {};
      entry.cwd ||= payload.cwd;
      entry.sessionId ||= payload.id;
    } catch {
      // A malformed first line leaves the project unknown.
    }
    return;
  }
  if (head.includes('"type":"turn_context"')) {
    const model = /"model":"([^"]+)"/.exec(line);
    if (model) entry.state.model = model[1];
    return;
  }
  const record = head.includes('"type":"token_usage_record"');
  const count = !record && head.includes('"type":"token_count"');
  if (!record && !count) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event.timestamp) return;
  let usage;
  if (record) {
    usage = event.payload?.usage;
    // A client that starts writing records mid-thread writes the turn figure
    // of the same turn just before its first record; that turn was counted
    // from the figure, so it is taken back out rather than counted twice.
    const previous = entry.state.lastTurn;
    if (!entry.state.records && previous && usage && sameCodexUsage(previous.usage, usage)) {
      addUsage(entry, previous.at, previous.model, previous.parts, -1);
      entry.state.lastAt = previous.lastAtBefore;
      entry.lastContext = previous.lastContextBefore;
    }
    entry.state.records = true;
    entry.state.lastTurn = undefined;
  } else {
    if (entry.state.records) return;
    const info = event.payload?.info;
    const total = info?.total_token_usage;
    if (!total) return;
    const last = entry.state.lastTotal;
    entry.state.lastTotal = [total.input_tokens, total.output_tokens];
    if (last && last[0] === total.input_tokens && last[1] === total.output_tokens) return;
    usage = info.last_token_usage;
  }
  if (!usage) return;
  const lastAtBefore = entry.state.lastAt;
  const lastContextBefore = entry.lastContext;
  const parts = codexParts(entry, event.timestamp, usage);
  addUsage(entry, event.timestamp, entry.state.model, parts);
  if (!record) {
    entry.state.lastTurn = {
      at: event.timestamp,
      model: entry.state.model,
      parts,
      lastAtBefore,
      lastContextBefore,
      usage: { input_tokens: usage.input_tokens, cached_input_tokens: usage.cached_input_tokens, output_tokens: usage.output_tokens }
    };
  }
}

// GitHub Copilot CLI. Its per-call usage events are not written to disk, so
// usage comes from the per-model totals on `session.shutdown`. A resumed
// session writes another shutdown; recent CLIs make those totals cumulative
// and older ones per leg, so a model whose counters all grew is counted by the
// growth and one whose counters fell starts a new run and counts whole. Newer
// CLIs also write a `session.usage_record` per call; a file with any of those
// is counted from them instead, once per usage id. A session that is still
// running, or was killed, has no totals yet.
function parseCopilotLine(entry, line) {
  const head = line.slice(0, 200);
  if (head.includes('"ephemeral":true')) return;
  const type = /"type":"([^"]+)"/.exec(head)?.[1];
  if (type === 'session.start' || type === 'session.resume') {
    try {
      const data = JSON.parse(line).data || {};
      entry.cwd ||= data.context?.cwd;
      entry.sessionId ||= data.sessionId;
    } catch {
      // A malformed first line leaves the project unknown.
    }
    return;
  }
  if (type === 'user.message' && !entry.title && !line.includes('"agentId"')) {
    try {
      const content = JSON.parse(line).data?.content;
      if (typeof content === 'string' && content.trim()) entry.title = content.trim().split(/\r?\n/)[0].slice(0, 160);
    } catch {
      // Not a readable message.
    }
    return;
  }
  if (type !== 'session.usage_record' && type !== 'session.shutdown') return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  const at = event.timestamp;
  if (!at) return;
  if (type === 'session.usage_record') {
    const usage = event.data?.usage;
    if (!usage) return;
    const id = usage.accounting?.usageId || event.id;
    const recent = (entry.state.recent ||= []);
    if (id && recent.includes(id)) return;
    if (id) {
      recent.push(id);
      if (recent.length > CLAUDE_RECENT_IDS) recent.shift();
    }
    if (!entry.state.records) {
      // Records supersede the session totals counted before them.
      for (const counted of entry.state.shutdowns || []) addUsage(entry, counted.at, counted.model, counted.parts, -1, counted.calls, counted.credits || 0);
      entry.state.shutdowns = [];
      entry.state.records = true;
    }
    const parts = copilotParts(usage);
    addUsage(entry, at, usage.model, parts);
    noteCopilotCall(entry, at);
    return;
  }
  if (entry.state.records) return;
  const metrics = event.data?.modelMetrics;
  if (!metrics || typeof metrics !== 'object') return;
  const totals = (entry.state.totals ||= {});
  for (const [model, metric] of Object.entries(metrics)) {
    const usage = metric?.usage || {};
    const now = [num(usage.inputTokens), num(usage.outputTokens), num(usage.cacheReadTokens), num(usage.cacheWriteTokens), num(metric?.requests?.count), num(metric?.totalNanoAiu)];
    const before = totals[model];
    const grew = before && now.every((value, i) => value >= (before[i] || 0));
    const delta = grew ? now.map((value, i) => value - (before[i] || 0)) : now;
    totals[model] = now;
    if (delta.every((value) => value === 0)) continue;
    const parts = copilotParts({ inputTokens: delta[0], outputTokens: delta[1], cacheReadTokens: delta[2], cacheWriteTokens: delta[3] });
    const calls = Math.max(1, delta[4]);
    const credits = delta[5] / 1e9;
    addUsage(entry, at, model, parts, 1, calls, credits);
    (entry.state.shutdowns ||= []).push({ at, model, parts, calls, credits });
    if (entry.state.shutdowns.length > 64) entry.state.shutdowns.shift();
    noteCopilotCall(entry, at);
  }
}

// Copilot's input count includes what was read from and written to the cache.
function copilotParts(usage) {
  const cacheRead = num(usage.cacheReadTokens);
  const cacheWrite = num(usage.cacheWriteTokens);
  return {
    fresh: Math.max(0, num(usage.inputTokens) - cacheRead - cacheWrite),
    cacheWrite,
    cacheRead,
    output: num(usage.outputTokens)
  };
}

// The session totals say nothing about the size of the last request, so the
// "heaviest chats" list leaves Copilot sessions out rather than guess.
function noteCopilotCall(entry, at) {
  entry.lastCallAt = at;
}

// One editor chat: every Copilot request that recorded what it used. A chat
// Copilot's agent host ran is also in Copilot CLI's session folder, which
// records it in full, so that copy counts and this one does not.
async function readVscodeChatUsage(file, location, options) {
  const entry = { agent: 'copilot', account: location.account, source: 'vscode-chat', offset: file.size, size: file.size, mtimeMs: file.mtimeMs, state: {}, buckets: {} };
  let chat;
  try {
    chat = await readVscodeChat(file.path);
  } catch {
    // Unreadable now, perhaps mid-write; read again once it changes.
    return entry;
  }
  const sessionId = typeof chat.sessionId === 'string' && /^[\w-]+$/.test(chat.sessionId) ? chat.sessionId : undefined;
  if (sessionId) {
    entry.sessionId = sessionId;
    if (await pathExists(path.join(copilotSessionStateDir(options), sessionId))) return entry;
  }
  entry.cwd = await vscodeWorkspaceFolder(file.workspaceDir);
  const title = vscodeChatTitle(chat).trim();
  if (title) entry.title = title.split(/\r?\n/)[0].slice(0, 160);
  const fallbackAt = new Date(Number.isFinite(chat.lastMessageDate) ? chat.lastMessageDate : file.mtimeMs).toISOString();
  for (const request of copilotRequests(chat)) {
    const usage = vscodeChatRequestUsage(request);
    if (!usage) continue;
    const at = usage.at || fallbackAt;
    usage.rows.forEach((row, i) => addUsage(entry, at, row.model, row.parts, 1, i === 0 ? 1 : 0, i === 0 ? usage.credits || 0 : 0));
    if (!entry.lastCallAt || at > entry.lastCallAt) entry.lastCallAt = at;
  }
  return entry;
}

// Copilot CLI's log of model calls, one entry per session. Read again whole
// whenever the database or its write-ahead log changes. A database this
// Node.js cannot open, or whose layout is older than per-call output counts,
// leaves the sessions to their totals in events.jsonl.
const STORE_COLUMNS = 'e.session_id, e.model, e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens, e.total_nano_aiu, e.created_at';
const STORE_SELECTS = [
  `SELECT ${STORE_COLUMNS}, s.cwd AS cwd FROM assistant_usage_events e LEFT JOIN sessions s ON s.id = e.session_id ORDER BY e.id`,
  `SELECT ${STORE_COLUMNS} FROM assistant_usage_events e ORDER BY e.id`
];

async function scanCopilotStore(index, location, seen, stats, options) {
  const prefix = `${location.path}#`;
  const known = Object.keys(index.files).filter((key) => key.startsWith(prefix));
  const keep = () => known.forEach((key) => seen.add(key));
  const signature = await storeSignature(location.path);
  if (!signature) {
    delete index.stores[location.path];
    return;
  }
  if (index.stores[location.path] === signature) return keep();
  const rows = await readCopilotStore(location.path, options);
  // Busy: Copilot is writing. What was read last time stands until next pass.
  if (rows === 'busy') return keep();
  delete index.stores[location.path];
  for (const key of known) delete index.files[key];
  if (!rows) return;
  const entries = new Map();
  for (const row of rows) {
    if (!row.session_id) continue;
    const sessionId = String(row.session_id);
    let entry = entries.get(sessionId);
    if (!entry) {
      entry = { agent: 'copilot', account: location.account, source: 'copilot-store', sessionId, offset: 0, size: 0, mtimeMs: 0, state: {}, buckets: {} };
      if (typeof row.cwd === 'string' && row.cwd) entry.cwd = row.cwd;
      entries.set(sessionId, entry);
    }
    const at = storeTime(row.created_at) || entry.lastCallAt;
    if (!at) continue;
    const nanoAiu = Number(row.total_nano_aiu);
    const parts = copilotParts({
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      cacheReadTokens: Number(row.cache_read_tokens),
      cacheWriteTokens: Number(row.cache_write_tokens)
    });
    addUsage(entry, at, row.model ? String(row.model) : 'unknown', parts, 1, 1, Number.isFinite(nanoAiu) && nanoAiu > 0 ? nanoAiu / 1e9 : 0);
    if (!entry.lastCallAt || at > entry.lastCallAt) entry.lastCallAt = at;
  }
  for (const [sessionId, entry] of entries) {
    index.files[prefix + sessionId] = entry;
    seen.add(prefix + sessionId);
  }
  index.stores[location.path] = signature;
  stats.read++;
}

async function storeSignature(file) {
  const stat = async (target) => {
    try {
      const info = await fs.stat(target);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return '';
    }
  };
  const main = await stat(file);
  return main ? `${main}|${await stat(`${file}-wal`)}` : undefined;
}

// Opened read-only. While Copilot has the database open its write-ahead log
// exists and is read too; otherwise the file is opened as immutable, which
// creates nothing beside it.
async function readCopilotStore(file, options) {
  const sqlite = options.sqlite === null ? undefined : options.sqlite || (await loadSqlite());
  if (!sqlite?.DatabaseSync) return undefined;
  let db;
  try {
    if (await pathExists(`${file}-wal`)) {
      db = new sqlite.DatabaseSync(file, { readOnly: true });
    } else {
      const url = pathToFileURL(file);
      url.searchParams.set('immutable', '1');
      db = new sqlite.DatabaseSync(url.href, { readOnly: true });
    }
    for (const select of STORE_SELECTS) {
      try {
        return db.prepare(select).all();
      } catch (error) {
        if (!/no such (table|column)/i.test(String(error?.message))) throw error;
        if (/no such table: assistant_usage_events/i.test(String(error?.message))) return undefined;
      }
    }
    return undefined;
  } catch (error) {
    return /busy|locked/i.test(String(error?.message)) ? 'busy' : undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

// Copilot writes ISO times; SQLite's own default has no zone and is UTC.
function storeTime(value) {
  if (typeof value !== 'string' || !value) return undefined;
  const text = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

// A session the database logged call by call counts from there; its totals in
// events.jsonl would count it again.
function preferCopilotStore(index) {
  const stored = new Map();
  for (const entry of Object.values(index.files)) if (entry.source === 'copilot-store' && entry.sessionId) stored.set(entry.sessionId, entry);
  for (const entry of Object.values(index.files)) {
    if (entry.agent !== 'copilot' || entry.source) continue;
    const store = entry.sessionId ? stored.get(entry.sessionId) : undefined;
    if (store) {
      entry.supersededBy = 'copilot-store';
      store.cwd ||= entry.cwd;
      store.title ||= entry.title;
    } else {
      delete entry.supersededBy;
    }
  }
}

// Codex reports input including what was served from the cache.
function codexParts(entry, at, usage) {
  const input = num(usage.input_tokens);
  const cached = Math.min(input, num(usage.cached_input_tokens));
  return {
    fresh: input - cached,
    cacheWrite: num(usage.cache_write_input_tokens),
    cacheRead: cached,
    output: num(usage.output_tokens),
    ...classifyResend(entry, at, input, input - cached, cached)
  };
}

function sameCodexUsage(a, b) {
  return ['input_tokens', 'cached_input_tokens', 'output_tokens'].every((key) => num(a?.[key]) === num(b?.[key]));
}

// ---------------------------------------------------------------------------
// Summaries
//
// Four disjoint parts that add up to everything the agent processed:
//   newInput   other uncached input, after subtracting estimated reprocessing
//   resent     estimated previously processed input, not confirmed overlap
//   cacheRead  the conversation re-read from the prompt cache each turn
//   output     what the model wrote, reasoning included
// `total` is their sum. The legacy `work` field excludes cache reads; neither
// it nor the residual `newInput` field measures useful work or productivity.

const zero = () => ({ fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, calls: 0, work: 0, resent: 0, resentAfterPause: 0, newInput: 0, total: 0, credits: 0 });
function accumulate(target, bucket) {
  const resent = bucket[5] || 0;
  target.fresh += bucket[0];
  target.cacheWrite += bucket[1];
  target.cacheRead += bucket[2];
  target.output += bucket[3];
  target.calls += bucket[4];
  target.work += bucket[0] + bucket[1] + bucket[3];
  target.resent += resent;
  target.resentAfterPause += bucket[6] || 0;
  target.newInput += bucket[0] + bucket[1] - resent;
  target.total += bucket[0] + bucket[1] + bucket[2] + bucket[3];
  target.credits += bucket[7] || 0;
}

function dayKey(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function projectName(cwd) {
  if (!cwd) return '(unknown folder)';
  return String(cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(cwd);
}

// Totals per agent for today, the last hour, 24 hours, 7 and 30 days; a daily
// series for the last `days` days; and the biggest models, projects and
// accounts over that range. Hours are local.
export function summarizeUsage(index, options = {}) {
  const now = new Date((options.now || Date.now)());
  const top = options.top || 8;
  const pad = (n) => String(n).padStart(2, '0');
  const hourOf = (date) => `${dayKey(date)}T${pad(date.getHours())}`;
  // Calendar days back from today. Subtracting 24-hour periods instead skips
  // or repeats a day across a daylight-saving change.
  const daysBack = (n) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
  const lastHour = hourOf(now);
  const since24 = hourOf(new Date(now.getTime() - 23 * 3600000));
  const today = dayKey(now);
  const since7 = daysBack(6);
  const since30 = daysBack(29);
  // "max" covers everything recorded, from the first day with any usage.
  const max = options.days === 'max' || options.days === Infinity;
  let days;
  if (max) {
    let first;
    for (const entry of Object.values(index.files || {})) {
      if (entry.supersededBy) continue;
      for (const key of Object.keys(entry.buckets || {})) {
        const day = key.slice(0, 10);
        if (!first || day < first) first = day;
      }
    }
    days = first ? Math.min(MAX_SUMMARY_DAYS, calendarDaysBetween(first, today) + 1) : 1;
  } else {
    days = Math.max(1, Math.min(MAX_SUMMARY_DAYS, Math.floor(Number(options.days) || 30)));
  }
  const rangeStart = daysBack(days - 1);

  const series = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const day = daysBack(i);
    series.set(day, { day, ...Object.fromEntries(USAGE_AGENTS.map((agent) => [agent, zero()])) });
  }
  // Per model and day, for the chart split by model.
  const modelDaily = new Map();
  const modelAllTime = new Map();
  const windows = {};
  const totals = {};
  const earliest = {};
  for (const agent of USAGE_AGENTS) {
    windows[agent] = { lastHour: zero(), last24h: zero(), today: zero(), last7: zero(), last30: zero() };
    totals[agent] = zero();
  }
  const byModel = new Map();
  const byProject = new Map();
  const byAccount = new Map();
  const group = (map, key, agent, label) => {
    if (!map.has(key)) map.set(key, { key, agent, label: label || key, ...zero() });
    return map.get(key);
  };

  const sessions = [];
  for (const [file, entry] of Object.entries(index.files || {})) {
    const agent = entry.agent;
    if (!USAGE_AGENTS.includes(agent) || entry.supersededBy) continue;
    const inRange = zero();
    for (const [key, bucket] of Object.entries(entry.buckets || {})) {
      const [hour, model] = key.split('|');
      const day = hour.slice(0, 10);
      accumulate(totals[agent], bucket);
      const modelKey = `${agent}|${model}`;
      modelAllTime.set(modelKey, (modelAllTime.get(modelKey) || 0) + bucket[0] + bucket[1] + bucket[2] + bucket[3]);
      if (!earliest[agent] || hour < earliest[agent]) earliest[agent] = hour;
      if (hour === lastHour) accumulate(windows[agent].lastHour, bucket);
      if (hour >= since24) accumulate(windows[agent].last24h, bucket);
      if (day === today) accumulate(windows[agent].today, bucket);
      if (day >= since7) accumulate(windows[agent].last7, bucket);
      if (day >= since30) accumulate(windows[agent].last30, bucket);
      if (day < rangeStart) continue;
      accumulate(inRange, bucket);
      const point = series.get(day);
      if (point) accumulate(point[agent], bucket);
      if (!modelDaily.has(day)) modelDaily.set(day, new Map());
      const perModel = modelDaily.get(day);
      const cell = perModel.get(modelKey) || [0, 0];
      cell[0] += bucket[0] + bucket[1] + bucket[2] + bucket[3];
      cell[1] += bucket[0] + bucket[1] + bucket[3];
      perModel.set(modelKey, cell);
      accumulate(group(byModel, modelKey, agent, model), bucket);
      accumulate(group(byProject, `${agent}|${entry.cwd || ''}`, agent, projectName(entry.cwd)), bucket);
      const accountLabel = entry.account === 'default' ? 'Default sign-in' : index.labels?.[entry.account] || entry.account;
      accumulate(group(byAccount, `${agent}|${entry.account}`, agent, accountLabel), bucket);
    }
    // Only sessions used in the last week: the list is about what is still
    // being continued. A subagent's recording belongs to its parent's chat.
    const recent = entry.lastCallAt && Date.parse(entry.lastCallAt) >= now.getTime() - 7 * 86400000;
    if (recent && entry.lastContext > 0 && !/[\/]subagents[\/]/.test(file)) {
      sessions.push({
        agent,
        title: entry.title || undefined,
        project: projectName(entry.cwd),
        perTurn: entry.lastContext,
        lastRequest: {
          inputTokens: entry.lastContext,
          cachedInputTokens: entry.lastCachedInput,
          uncachedInputTokens: entry.lastContext - entry.lastCachedInput
        },
        lastActive: entry.lastCallAt,
        calls: inRange.calls,
        total: inRange.total,
        resent: inRange.resent
      });
    }
  }

  const ranked = (map, limit = top) => [...map.values()]
    .filter((row) => row.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit);
  // Last observed input size, not next-request cost or useful work.
  const heaviestSessions = sessions.sort((a, b) => b.perTurn - a.perTurn).slice(0, options.sessionTop || 5);
  const models = ranked(byModel, options.modelTop || 50);
  return {
    generatedAt: now.toISOString(),
    scannedAt: index.scannedAt,
    days,
    range: { from: rangeStart, to: today, max },
    totals,
    earliest: Object.fromEntries(Object.entries(earliest).map(([agent, hour]) => [agent, hour.slice(0, 10)])),
    windows,
    // Tokens per hour over the last 24 hours, the burn rate, with and without
    // cache reads.
    burnPerHour: Object.fromEntries(USAGE_AGENTS.map((agent) => [agent, Math.round(windows[agent].last24h.total / 24)])),
    burnPerHourWork: Object.fromEntries(USAGE_AGENTS.map((agent) => [agent, Math.round(windows[agent].last24h.work / 24)])),
    heaviestSessions,
    insights: usageInsights(windows, heaviestSessions),
    daily: [...series.values()],
    byModel: models,
    modelSeries: modelSeries(models, modelAllTime, modelDaily, [...series.keys()]),
    byProject: ranked(byProject),
    byAccount: ranked(byAccount),
    files: Object.keys(index.files || {}).length
  };
}

// The daily series split by model: the biggest models in the range each get a
// series and the rest fold into "Other", so the chart never needs more colours
// than it can tell apart. Each model carries its all-time rank, which the view
// uses to give it the same colour whatever range is shown.
// Four: the most colours the reference palette can keep apart in every pairing,
// light and dark, once the two agent colours are set aside.
const MODEL_SERIES = 4;
const MAX_SUMMARY_DAYS = 3660;

function modelSeries(rankedModels, allTime, modelDaily, days) {
  const allTimeOrder = [...allTime.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
  const shown = rankedModels.slice(0, MODEL_SERIES);
  const shownKeys = new Set(shown.map((row) => row.key));
  const models = shown.map((row) => ({ key: row.key, label: row.label, agent: row.agent, rank: allTimeOrder.indexOf(row.key) }));
  const hasOther = rankedModels.length > MODEL_SERIES;
  if (hasOther) models.push({ key: 'other', label: `Other models (${rankedModels.length - MODEL_SERIES})`, rank: -1 });
  const daily = days.map((day) => {
    const total = {};
    const work = {};
    for (const model of models) {
      total[model.key] = 0;
      work[model.key] = 0;
    }
    for (const [key, cell] of modelDaily.get(day) || []) {
      const target = shownKeys.has(key) ? key : hasOther ? 'other' : undefined;
      if (!target) continue;
      total[target] += cell[0];
      work[target] += cell[1];
    }
    return { day, total, work };
  });
  return { models, daily };
}

// What to tell someone about how their tokens are spent, from the last seven
// days. Each insight is a finding with its numbers and something to do about
// it; none is shown when the numbers do not support it.
export function usageInsights(windows, heaviestSessions = []) {
  const insights = [];
  const names = USAGE_AGENT_NAMES;
  for (const agent of USAGE_AGENTS) {
    const week = windows?.[agent]?.last7;
    if (!week) continue;
    const input = week.newInput + week.resent;
    if (week.resent >= 1e6 && input > 0 && week.resent / input >= 0.4) {
      const afterPause = week.resent > 0 ? week.resentAfterPause / week.resent : 0;
      insights.push({
        kind: 'resent',
        agent,
        share: week.resent / input,
        afterPauseShare: afterPause,
        tokens: week.resent,
        message: `Estimated reprocessed context was ${Math.round((100 * week.resent) / input)}% of ${names[agent]}'s input this week, excluding cache reads.`,
        advice: afterPause >= 0.5
          ? 'Most of this estimate followed gaps longer than five minutes. Timing does not prove cache expiry, and new content can resemble reprocessing. Consider a fresh session or a handoff when earlier context is no longer needed.'
          : 'Most of this estimate occurred without gaps longer than five minutes. New content or changes to the prompt can resemble reprocessing; the counters do not establish the cause.'
      });
    }
  }
  const all = USAGE_AGENTS.reduce((sum, agent) => sum + (windows?.[agent]?.last7?.total || 0), 0);
  const reads = USAGE_AGENTS.reduce((sum, agent) => sum + (windows?.[agent]?.last7?.cacheRead || 0), 0);
  if (all > 0 && reads / all >= 0.8) {
    const top = heaviestSessions[0];
    insights.push({
      kind: 'cacheReads',
      share: reads / all,
      message: `${Math.round((100 * reads) / all)}% of this week's tokens were reported cache reads.`,
      advice: top
        ? `The largest last-request context, ${top.title ? `"${top.title}"` : top.project}, contained ${formatCount(top.perTurn)} input tokens. Context size does not measure cost or productivity; future requests may use different context or caching.`
        : 'Cache reads show context reuse. Token volume alone does not measure cost, subscription quota consumption or productivity.'
    });
  }
  return insights;
}

function formatCount(value) {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${Math.round(value / 1e3)}k`;
  return String(Math.round(value));
}

function calendarDaysBetween(from, to) {
  const parse = (day) => {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  return Math.round((parse(to) - parse(from)) / 86400000);
}

// ---------------------------------------------------------------------------
// Cost, only where the user has said what a model costs.
//
// Turntrail ships no prices: they change, they differ by plan, and a
// subscription is not billed per token at all. `prices` maps a model name,
// or a prefix ending in `*`, to US dollars per million tokens.
export function estimateUsageCost(rows, prices = {}) {
  const entries = Object.entries(prices || {}).filter(([, price]) => price && typeof price === 'object');
  const priceFor = (model) => {
    const exact = entries.find(([pattern]) => pattern === model);
    if (exact) return exact[1];
    const prefixes = entries
      .filter(([pattern]) => pattern.endsWith('*') && String(model).startsWith(pattern.slice(0, -1)))
      .sort((a, b) => b[0].length - a[0].length);
    return prefixes[0]?.[1];
  };
  let total = 0;
  let priced = 0;
  const unpriced = [];
  for (const row of rows || []) {
    const price = priceFor(row.label);
    if (!price) {
      unpriced.push(row.label);
      continue;
    }
    const cost =
      (row.fresh * num(price.input) +
        row.cacheWrite * num(price.cacheWrite ?? price.input) +
        row.cacheRead * num(price.cacheRead) +
        row.output * num(price.output)) /
      1e6;
    total += cost;
    priced++;
  }
  return { total, priced, unpriced };
}

// ---------------------------------------------------------------------------
// Limit projections from quota readings.
//
// A window's used percentage divided by the share of the window already gone
// is its average rate so far; at that rate the remainder runs out at a
// predictable time, which matters only if that is before the window resets.
export function projectLimitWindow(window, nowMs = Date.now()) {
  const used = Number(window?.usedPercent);
  const seconds = Number(window?.windowSeconds);
  const resetsAt = Date.parse(window?.resetsAt || '');
  if (!Number.isFinite(used) || !Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(resetsAt)) return undefined;
  if (resetsAt <= nowMs) return { label: window.label, stale: true };
  const startedAt = resetsAt - seconds * 1000;
  const elapsed = nowMs - startedAt;
  const base = { label: window.label, usedPercent: used, resetsAt: new Date(resetsAt).toISOString() };
  if (used >= 100) return { ...base, runsOutAt: new Date(nowMs).toISOString(), beforeReset: true, exhausted: true };
  if (elapsed <= 0 || used <= 0) return { ...base, projectedAtReset: used, beforeReset: false };
  const perMs = used / elapsed;
  const runsOutAt = nowMs + (100 - used) / perMs;
  return {
    ...base,
    projectedAtReset: Math.round(used + perMs * (resetsAt - nowMs)),
    runsOutAt: new Date(runsOutAt).toISOString(),
    beforeReset: runsOutAt < resetsAt
  };
}

export const DEFAULT_USAGE_DAYS = 30;
