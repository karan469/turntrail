import { spawn } from 'node:child_process';
import os from 'node:os';
import { PROVIDER_CONTRACTS } from './provider-contracts.js';

// Claude Code on macOS keeps its login in the login Keychain rather than in
// `~/.claude/.credentials.json`: a generic password whose service is
// `Claude Code-credentials` and whose account is the macOS user name, holding
// the same JSON the file holds on Linux and Windows. Observed on disk, not
// published; see docs/PROVIDER_CONTRACTS.md.
//
// Only the stock home has a known item name. With CLAUDE_CONFIG_DIR set,
// Claude Code names its item after that directory, so Turntrail leaves that
// case on the file it has always used rather than guess a name.
export const CLAUDE_KEYCHAIN_SERVICE = PROVIDER_CONTRACTS.claude.credentials.macosKeychainService;

// `security` says this, and only this, when no such item exists.
const ITEM_NOT_FOUND = 44;

// `security -i` reads its commands a line at a time from a fixed buffer, and a
// longer line is not refused: it is cut, and the cut command can still store a
// truncated password. A 4,068-byte line was stored whole and a 4,128-byte one
// was not (macOS 26), so writes stop well short of either. Claude Code falls
// back to putting the password on the command line here; Turntrail never puts a
// secret in argv, so it refuses instead.
export const SECURITY_STDIN_LINE_LIMIT = 4000;

const RUN_TIMEOUT_MS = 30_000;

// Reads of one item that overlap share one `security` process. A panel refresh
// reads the live login once per Claude account, at the same moment; nothing
// is kept once the read has finished, so no answer is ever older than the read
// that asked for it.
const readsInFlight = new WeakMap();

export function claudeKeychainItem(options = {}) {
  const account = options.claudeKeychainAccount || os.userInfo().username;
  const service = options.claudeKeychainService || CLAUDE_KEYCHAIN_SERVICE;
  const run = options.runSecurity || runSecurity;
  const label = `the macOS Keychain item "${service}"`;
  const id = `macos-keychain:${service}:${account}`;
  const writeCommand = (hex) => `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
  const fits = (byteLength) => Buffer.byteLength(writeCommand('')) + 2 * byteLength <= SECURITY_STDIN_LINE_LIMIT;

  async function readOnce() {
    const result = await run(['find-generic-password', '-a', account, '-s', service, '-w']);
    if (result.code === ITEM_NOT_FOUND) return null;
    if (result.code !== 0) throw keychainError('read', result.code);
    return decodePassword(result.stdout);
  }

  return {
    keychain: true,
    id,
    label,
    toString: () => label,

    // Whether a password of this many bytes can be written at all. Callers
    // that are about to spend something they cannot get back (a refresh
    // token) ask first.
    fits,

    // The stored bytes, or null when there is no such item. Anything else
    // `security` reports is an error: a Keychain that is locked or refuses
    // access must never be mistaken for "not signed in", because Turntrail
    // would then renew its own copy of a login Claude Code is still using.
    async read() {
      let reads = readsInFlight.get(run);
      if (!reads) readsInFlight.set(run, reads = new Map());
      let pending = reads.get(id);
      if (!pending) {
        pending = readOnce().finally(() => reads.delete(id));
        reads.set(id, pending);
      }
      const bytes = await pending;
      return bytes === null ? null : Buffer.from(bytes);
    },

    // The password goes to `security -i` on stdin, hex-encoded so that no byte
    // of it can end the line or the quoted argument early.
    async write(bytes) {
      assertQuotable(account);
      assertQuotable(service);
      if (!fits(Buffer.byteLength(bytes))) throw tooLargeError();
      const result = await run(['-i'], writeCommand(Buffer.from(bytes).toString('hex')));
      if (result.code !== 0) throw keychainError('write', result.code);
    },

    async remove() {
      const result = await run(['delete-generic-password', '-a', account, '-s', service]);
      if (result.code !== 0 && result.code !== ITEM_NOT_FOUND) throw keychainError('remove', result.code);
    }
  };
}

export function isKeychainItem(location) {
  return Boolean(location && typeof location === 'object' && location.keychain === true);
}

// `security -w` prints a printable ASCII password as it is, and any other
// password (one with a newline or a non-ASCII byte in it) as hex. A credential
// is a JSON object, so as text it always starts with `{`, which no hex
// encoding does.
export function decodePassword(stdout) {
  let text = Buffer.isBuffer(stdout) ? stdout.toString('latin1') : String(stdout ?? '');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (!text.startsWith('{') && text.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(text)) return Buffer.from(text, 'hex');
  return Buffer.from(text, 'latin1');
}

export function tooLargeError() {
  const error = new Error(
    'This Claude login is too large to write to the macOS Keychain without putting it on a command line, ' +
    'which Turntrail never does. Nothing was changed.'
  );
  error.code = 'CLAUDE_KEYCHAIN_TOO_LARGE';
  return error;
}

function assertQuotable(value) {
  if (!value || /["\\\n\r]/.test(value)) {
    throw new Error('The macOS Keychain item name cannot be passed to `security` safely. Nothing was changed.');
  }
}

// Never carries what `security` printed: on a read that is the credential.
function keychainError(action, code) {
  const error = new Error(
    `Could not ${action} Claude Code's login in the macOS Keychain (\`security\` exited ${code ?? 'without a code'}). ` +
    'Turntrail changed nothing. Unlock the login keychain, or allow access if macOS asked, then try again.'
  );
  error.code = 'CLAUDE_KEYCHAIN_FAILED';
  return error;
}

function runSecurity(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(keychainError('reach', 'after timing out'));
    }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.resume();
    // A `security` that exits before reading its input closes the pipe under
    // us. Its exit code, reported on 'close', is the answer; an unhandled
    // EPIPE here would take down the editor's extension host instead.
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout) });
    });
    child.stdin.end(input === undefined ? '' : input);
  });
}
