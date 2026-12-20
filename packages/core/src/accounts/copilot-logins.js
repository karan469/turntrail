import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { copilotDataHome } from '../adapters/copilot.js';
import { providerFetch } from './http.js';
import { PROVIDER_CONTRACTS } from './provider-contracts.js';

// GitHub logins that already exist on this machine and can read Copilot usage
// without a new sign-in: Copilot CLI's own login, the GitHub CLI's (`gh`), and
// the token variables both of them honour.
//
// None of these is copied or stored. Turntrail reads the token at the moment
// it asks GitHub for usage, sends it only to api.github.com, and keeps nothing
// but which source to read next time ("gh:octocat"). The owning tool keeps
// renewing and storing its own login, exactly as before.
//
// Only github.com is read; GitHub Enterprise tenants have their own hosts.

const execFileAsync = promisify(execFile);
const GITHUB = 'https://github.com';
const KEYCHAIN_SERVICE = 'copilot-cli';
const ENV_SOURCES = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
const RUN_TIMEOUT_MS = 15_000;

export const COPILOT_LOGIN_SOURCE_LABELS = {
  'copilot-cli': 'Copilot CLI login',
  gh: 'GitHub CLI (gh) login',
  env: 'environment variable',
  editor: 'signed in to this editor'
};

// Where each login lives, without reading any secret or calling the network.
// Each entry: { source: 'copilot-cli:<login>' | 'gh:<login>' | 'env:<NAME>',
// kind, login? }.
export async function listCopilotTerminalLogins(options = {}) {
  const found = [];
  const env = options.env || process.env;
  for (const name of ENV_SOURCES) {
    if (typeof env[name] === 'string' && env[name].trim()) found.push({ source: `env:${name}`, kind: 'env', variable: name });
  }
  for (const login of await copilotCliLogins(options)) found.push({ source: `copilot-cli:${login}`, kind: 'copilot-cli', login });
  for (const login of await ghLogins(options)) found.push({ source: `gh:${login}`, kind: 'gh', login });
  return found;
}

// Whether this machine shows signs of Copilot use, read without secrets, the
// keychain or the network: a Copilot CLI login or session, a Copilot token
// variable, or the GitHub CLI's login beside an installed Copilot CLI (which
// falls back to it).
export async function detectCopilotUse(options = {}) {
  const env = options.env || process.env;
  if (typeof env.COPILOT_GITHUB_TOKEN === 'string' && env.COPILOT_GITHUB_TOKEN.trim()) return true;
  const home = copilotDataHome(options);
  if (!(await exists(home))) return false;
  if ((await copilotCliLogins(options)).length > 0) return true;
  try {
    const sessions = await fs.readdir(path.join(home, 'session-state'));
    if (sessions.length > 0) return true;
  } catch {
    // No sessions yet.
  }
  return (await ghLogins(options)).length > 0;
}

// The token behind one source, or undefined when that login is gone. Never
// logged; errors name the source, not the value.
export async function readCopilotSourceToken(source, options = {}) {
  const [kind, ...rest] = String(source || '').split(':');
  const id = rest.join(':');
  if (kind === 'env') {
    if (!ENV_SOURCES.includes(id)) return undefined;
    const value = (options.env || process.env)[id];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }
  if (kind === 'copilot-cli') return copilotCliToken(id, options);
  if (kind === 'gh') return ghToken(id, options);
  return undefined;
}

// Ask GitHub who a token belongs to and whether it reads Copilot usage. One
// request to the same endpoint the usage read uses.
export async function probeCopilotToken(token, options = {}) {
  const response = await providerFetch(options.usageUrl || PROVIDER_CONTRACTS.copilot.usage.url, {
    headers: { Authorization: `token ${token}`, Accept: 'application/json', 'User-Agent': options.userAgent || 'turntrail' }
  }, options);
  if (!response.ok) return { ok: false, status: response.status };
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, status: response.status };
  }
  const login = typeof payload?.login === 'string' ? payload.login : undefined;
  const id = payload?.id === undefined || payload?.id === null ? undefined : String(payload.id);
  return { ok: Boolean(login), status: response.status, login, githubAccountId: id };
}

// Every terminal login that works, with the GitHub account it belongs to.
// Logins that fail are reported with a reason and no secret.
export async function identifyCopilotTerminalLogins(options = {}) {
  const results = [];
  for (const entry of await listCopilotTerminalLogins(options)) {
    options.signal?.throwIfAborted();
    try {
      const token = await readCopilotSourceToken(entry.source, options);
      if (!token) {
        results.push({ ...entry, ok: false, reason: 'No token was found for this login.' });
        continue;
      }
      const probe = await probeCopilotToken(token, options);
      results.push(probe.ok
        ? { ...entry, ok: true, login: probe.login, githubAccountId: probe.githubAccountId }
        : { ...entry, ok: false, reason: probe.status === 401 ? 'GitHub refused this login.' : `GitHub answered ${probe.status}.` });
    } catch (error) {
      results.push({ ...entry, ok: false, reason: scrub(error?.message) });
    }
  }
  return results;
}

// The token to read one Copilot account's usage with, from its terminal
// source. If that source is gone, another source holding the same login is
// tried, so a Copilot CLI user who also has `gh` keeps working.
export async function readCopilotTerminalAuth(account, options = {}) {
  const login = account?.email || account?.label;
  const found = (source, token) => ({ accessToken: token, login, githubAccountId: account?.githubAccountId, source });
  const stored = account?.loginSource && account.loginSource !== 'editor' ? account.loginSource : undefined;
  if (stored) {
    const token = await readCopilotSourceToken(stored, options).catch(() => undefined);
    if (token) return found(stored, token);
  }
  if (!login) return undefined;
  for (const entry of await listCopilotTerminalLogins(options)) {
    if (!entry.login || entry.source === stored || entry.login.toLowerCase() !== String(login).toLowerCase()) continue;
    const token = await readCopilotSourceToken(entry.source, options).catch(() => undefined);
    if (token) return found(entry.source, token);
  }
  return undefined;
}

// --- Copilot CLI ------------------------------------------------------------

async function readCopilotCliConfig(options) {
  let text;
  try {
    text = await fs.readFile(path.join(copilotDataHome(options), 'config.json'), 'utf8');
  } catch {
    return {};
  }
  try {
    // The file starts with `//` comment lines.
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) || {};
  } catch {
    return {};
  }
}

async function copilotCliLogins(options) {
  const config = await readCopilotCliConfig(options);
  const logins = new Set();
  const users = [
    ...(Array.isArray(config.logged_in_users) ? config.logged_in_users : []),
    ...(Array.isArray(config.loggedInUsers) ? config.loggedInUsers : []),
    config.last_logged_in_user,
    config.lastLoggedInUser
  ];
  for (const user of users) {
    if (user && typeof user.login === 'string' && (!user.host || sameHost(user.host))) logins.add(user.login);
  }
  for (const key of Object.keys({ ...(config.copilot_tokens || {}), ...(config.copilotTokens || {}) })) {
    const login = loginFromAccountKey(key);
    if (login) logins.add(login);
  }
  if ((options.platform || process.platform) === 'win32' && options.readKeychain !== false) {
    for (const target of await windowsCredentials(false, options).catch(() => [])) {
      const login = loginFromAccountKey(accountFromTarget(target.target));
      if (login) logins.add(login);
    }
  }
  return [...logins];
}

async function copilotCliToken(login, options) {
  const config = await readCopilotCliConfig(options);
  const tokens = { ...(config.copilot_tokens || {}), ...(config.copilotTokens || {}) };
  const account = `${GITHUB}:${login}`;
  for (const [key, value] of Object.entries(tokens)) {
    if (typeof value === 'string' && value && loginFromAccountKey(key)?.toLowerCase() === login.toLowerCase()) return value;
  }
  if (options.readKeychain === false) return undefined;
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    const match = (await windowsCredentials(true, options)).find((item) =>
      accountFromTarget(item.target)?.toLowerCase() === account.toLowerCase()
    );
    return match ? decodeBlob(match.secret) : undefined;
  }
  if (platform === 'darwin') {
    return run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], options);
  }
  return (await run('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'username', account], options)) ||
    run('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account], options);
}

// Copilot CLI's Windows credential is named `<account>.copilot-cli` by current
// builds and `copilot-cli/<account>` by early ones.
function accountFromTarget(target) {
  if (typeof target !== 'string') return undefined;
  if (target.endsWith(`.${KEYCHAIN_SERVICE}`)) return target.slice(0, -(KEYCHAIN_SERVICE.length + 1));
  if (target.startsWith(`${KEYCHAIN_SERVICE}/`)) return target.slice(KEYCHAIN_SERVICE.length + 1);
  return undefined;
}

function loginFromAccountKey(key) {
  const text = String(key || '');
  const at = text.lastIndexOf(':');
  if (at <= 0) return undefined;
  const host = text.slice(0, at);
  const login = text.slice(at + 1);
  return login && sameHost(host) ? login : undefined;
}

function sameHost(host) {
  const value = String(host || '').replace(/\/+$/, '').toLowerCase();
  return value === GITHUB || value === 'github.com' || value === 'https://api.github.com';
}

// Credential Manager entries for Copilot CLI, through the Win32 API. The
// script is fixed text with no secret in it; a secret only ever comes back on
// stdout, base64-encoded, when `withSecret` is set.
async function windowsCredentials(withSecret, options) {
  if (options.windowsCredentials) return options.windowsCredentials(withSecret);
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class TurntrailCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredEnumerate(string filter, int flags, out int count, out IntPtr credentials);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr buffer);
  public static List<string> Find(string filter, bool withSecret) {
    var found = new List<string>();
    int count; IntPtr list;
    if (!CredEnumerate(filter, 0, out count, out list)) return found;
    try {
      for (int i = 0; i < count; i++) {
        var item = (CREDENTIAL)Marshal.PtrToStructure(Marshal.ReadIntPtr(list, i * IntPtr.Size), typeof(CREDENTIAL));
        string secret = "";
        if (withSecret && item.CredentialBlobSize > 0) {
          var bytes = new byte[item.CredentialBlobSize];
          Marshal.Copy(item.CredentialBlob, bytes, 0, item.CredentialBlobSize);
          secret = Convert.ToBase64String(bytes);
        }
        found.Add(item.TargetName + "\\t" + secret);
      }
    } finally { CredFree(list); }
    return found;
  }
}
'@
[TurntrailCred]::Find('*${KEYCHAIN_SERVICE}*', $${withSecret ? 'true' : 'false'}) | ForEach-Object { $_ }
`;
  // Encoded, so Windows command-line quoting cannot alter the script.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const output = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], options);
  return String(output || '').split(/\r?\n/).filter(Boolean).map((row) => {
    const [target, secret] = row.split('\t');
    return { target, secret: secret || undefined };
  });
}

// Credential Manager blobs are UTF-8 when written by keytar and UTF-16 when
// written by the Rust keyring crate; a GitHub token is ASCII either way.
function decodeBlob(base64) {
  if (!base64) return undefined;
  const bytes = Buffer.from(base64, 'base64');
  const utf16 = bytes.length % 2 === 0 && bytes.length > 1 && bytes[1] === 0 ? bytes.toString('utf16le') : undefined;
  const text = (utf16 || bytes.toString('utf8')).replace(/\0+$/, '').trim();
  return text || undefined;
}

// --- GitHub CLI -------------------------------------------------------------

function ghConfigDir(options) {
  const env = options.env || process.env;
  if (options.ghConfigDir) return options.ghConfigDir;
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if ((options.platform || process.platform) === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'GitHub CLI');
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'gh');
  return path.join(options.home || os.homedir(), '.config', 'gh');
}

// hosts.yml lists each host's logins; with insecure storage it also holds the
// token, which is otherwise in the system keychain and read through `gh`.
async function readGhHosts(options) {
  let text;
  try {
    text = await fs.readFile(path.join(ghConfigDir(options), 'hosts.yml'), 'utf8');
  } catch {
    return { users: [], tokens: {}, active: undefined };
  }
  const users = [];
  const tokens = {};
  let active;
  let host;
  let inUsers = false;
  let user;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const [key, ...rest] = raw.trim().split(':');
    const value = rest.join(':').trim().replace(/^["']|["']$/g, '');
    if (indent === 0) {
      host = key;
      inUsers = false;
      user = undefined;
      continue;
    }
    if (host !== 'github.com') continue;
    if (indent <= 4 && key === 'users') {
      inUsers = true;
      continue;
    }
    if (inUsers && indent > 4 && indent <= 8 && !value) {
      user = key;
      users.push(key);
      continue;
    }
    if (inUsers && indent > 8 && key === 'oauth_token' && user && value) {
      tokens[user] = value;
      continue;
    }
    if (indent <= 4) {
      inUsers = false;
      if (key === 'user' && value) {
        active = value;
        if (!users.includes(value)) users.push(value);
      }
      if (key === 'oauth_token' && value && active) tokens[active] ||= value;
    }
  }
  return { users, tokens, active };
}

async function ghLogins(options) {
  return (await readGhHosts(options)).users;
}

async function ghToken(login, options) {
  const hosts = await readGhHosts(options);
  if (!hosts.users.some((user) => user.toLowerCase() === login.toLowerCase())) return undefined;
  if (hosts.tokens[login]) return hosts.tokens[login];
  const token = await run('gh', ['auth', 'token', '--hostname', 'github.com', '--user', login], options);
  if (token) return token;
  // gh before 2.40 has no --user; its one token belongs to the active login.
  if (hosts.active && hosts.active.toLowerCase() === login.toLowerCase()) {
    return run('gh', ['auth', 'token', '--hostname', 'github.com'], options);
  }
  return undefined;
}

// --- helpers ----------------------------------------------------------------

async function run(command, args, options) {
  const runner = options.runCommand || defaultRun;
  try {
    const output = await runner(command, args, options);
    const text = String(output || '').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

async function defaultRun(command, args) {
  const { stdout } = await execFileAsync(command, args, {
    timeout: RUN_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
  });
  return stdout;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

// Anything that looks like a GitHub token is removed from a message.
function scrub(message) {
  return String(message || 'The login could not be read.').replace(/\b(gh[opusr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/g, '<token>');
}
