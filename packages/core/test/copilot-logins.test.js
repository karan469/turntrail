import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createAccount,
  detectCopilotUse,
  getCopilotUsage,
  identifyCopilotTerminalLogins,
  listCopilotTerminalLogins,
  readCopilotSourceToken,
  readCopilotTerminalAuth,
  updateAccount
} from '../src/index.js';

async function sandbox() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-copilot-logins-'));
  const copilotHome = path.join(home, '.copilot');
  const ghConfigDir = path.join(home, 'gh');
  return {
    home,
    copilotHome,
    ghConfigDir,
    options: { home, copilotHome, ghConfigDir, env: {}, platform: 'linux', agentProcesses: [], runCommand: async () => assert.fail('nothing to run') }
  };
}

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, statusText: '', json: async () => body };
}

const HOSTS_KEYRING = `github.com:
    users:
        octocat:
        hubot:
    git_protocol: https
    user: octocat
`;

test('no Copilot or GitHub login on the machine is no Copilot use', async () => {
  const { options } = await sandbox();
  assert.equal(await detectCopilotUse(options), false);
  assert.deepEqual(await listCopilotTerminalLogins(options), []);
});

test('Copilot CLI logins are found in its config, and its plaintext fallback token is read', async () => {
  const { copilotHome, options } = await sandbox();
  await fs.mkdir(copilotHome, { recursive: true });
  await fs.writeFile(path.join(copilotHome, 'config.json'), `// User settings belong in settings.json.
// This file is managed automatically.
{
  "last_logged_in_user": { "host": "https://github.com", "login": "octocat" },
  "logged_in_users": [{ "host": "https://github.com", "login": "octocat" }, { "host": "https://example.ghe.com", "login": "corp" }],
  "copilot_tokens": { "https://github.com:octocat": "gho_plaintext_example" }
}`);
  assert.equal(await detectCopilotUse(options), true);
  const logins = await listCopilotTerminalLogins(options);
  assert.deepEqual(logins.map((entry) => entry.source), ['copilot-cli:octocat'], 'only github.com is read');
  assert.equal(await readCopilotSourceToken('copilot-cli:octocat', options), 'gho_plaintext_example');
});

test('a Copilot CLI login in the system keychain is read through the platform tool', async () => {
  const { copilotHome, options } = await sandbox();
  await fs.mkdir(copilotHome, { recursive: true });
  await fs.writeFile(path.join(copilotHome, 'config.json'), JSON.stringify({ loggedInUsers: [{ host: 'https://github.com', login: 'octocat' }] }));
  const calls = [];
  const runCommand = async (command, args) => {
    calls.push([command, ...args].join(' '));
    return command === 'security' ? 'gho_keychain_example\n' : '';
  };
  assert.equal(await readCopilotSourceToken('copilot-cli:octocat', { ...options, platform: 'darwin', runCommand }), 'gho_keychain_example');
  assert.deepEqual(calls, ['security find-generic-password -s copilot-cli -a https://github.com:octocat -w']);

  // Windows: Credential Manager, under either target name Copilot CLI has used.
  for (const target of ['https://github.com:octocat.copilot-cli', 'copilot-cli/https://github.com:octocat']) {
    const utf16 = Buffer.from('gho_windows_example', 'utf16le').toString('base64');
    const windowsCredentials = async () => [{ target, secret: utf16 }];
    assert.equal(await readCopilotSourceToken('copilot-cli:octocat', { ...options, platform: 'win32', windowsCredentials }), 'gho_windows_example');
  }
  const utf8 = async () => [{ target: 'https://github.com:octocat.copilot-cli', secret: Buffer.from('gho_utf8').toString('base64') }];
  assert.equal(await readCopilotSourceToken('copilot-cli:octocat', { ...options, platform: 'win32', windowsCredentials: utf8 }), 'gho_utf8');
  const listed = await listCopilotTerminalLogins({ ...options, platform: 'win32', windowsCredentials: async () => [{ target: 'https://github.com:hubot.copilot-cli' }] });
  assert.deepEqual(listed.map((entry) => entry.source).sort(), ['copilot-cli:hubot', 'copilot-cli:octocat']);
});

test('GitHub CLI logins are listed from hosts.yml and their token comes from gh for that user', async () => {
  const { ghConfigDir, options } = await sandbox();
  await fs.mkdir(ghConfigDir, { recursive: true });
  await fs.writeFile(path.join(ghConfigDir, 'hosts.yml'), HOSTS_KEYRING);
  const logins = await listCopilotTerminalLogins(options);
  assert.deepEqual(logins.map((entry) => entry.source), ['gh:octocat', 'gh:hubot']);
  assert.equal(await detectCopilotUse(options), false, 'a gh login alone is not Copilot use');
  await fs.mkdir(options.copilotHome, { recursive: true });
  assert.equal(await detectCopilotUse(options), true, 'beside an installed Copilot CLI it is');

  const runs = [];
  const runCommand = async (command, args) => {
    runs.push([command, ...args].join(' '));
    return args.includes('hubot') ? 'gho_hubot_example' : '';
  };
  assert.equal(await readCopilotSourceToken('gh:hubot', { ...options, runCommand }), 'gho_hubot_example');
  assert.deepEqual(runs, ['gh auth token --hostname github.com --user hubot']);

  // An older gh without --user answers for its active login only.
  const old = async (command, args) => (args.includes('--user') ? '' : 'gho_active_example');
  assert.equal(await readCopilotSourceToken('gh:octocat', { ...options, runCommand: old }), 'gho_active_example');
  assert.equal(await readCopilotSourceToken('gh:hubot', { ...options, runCommand: old }), undefined);
  assert.equal(await readCopilotSourceToken('gh:stranger', { ...options, runCommand: old }), undefined, 'only listed logins are asked for');
});

test('a gh login stored in hosts.yml is read from there', async () => {
  const { ghConfigDir, options } = await sandbox();
  await fs.mkdir(ghConfigDir, { recursive: true });
  await fs.writeFile(path.join(ghConfigDir, 'hosts.yml'), `github.com:
    users:
        octocat:
            oauth_token: gho_insecure_example
    oauth_token: gho_insecure_example
    user: octocat
`);
  assert.equal(await readCopilotSourceToken('gh:octocat', options), 'gho_insecure_example');
});

test('token variables are sources, and only the documented ones', async () => {
  const { options } = await sandbox();
  const env = { GH_TOKEN: 'gho_env_example', PATH: '/bin' };
  const logins = await listCopilotTerminalLogins({ ...options, env });
  assert.deepEqual(logins.map((entry) => entry.source), ['env:GH_TOKEN']);
  assert.equal(await readCopilotSourceToken('env:GH_TOKEN', { ...options, env }), 'gho_env_example');
  assert.equal(await readCopilotSourceToken('env:PATH', { ...options, env }), undefined);
  assert.equal(await detectCopilotUse({ ...options, env: { COPILOT_GITHUB_TOKEN: 'x' } }), true);
});

test('identifying terminal logins asks GitHub who each belongs to and never reports a token', async () => {
  const { ghConfigDir, options } = await sandbox();
  await fs.mkdir(ghConfigDir, { recursive: true });
  await fs.writeFile(path.join(ghConfigDir, 'hosts.yml'), HOSTS_KEYRING);
  const runCommand = async (command, args) => (args.includes('octocat') ? 'gho_good_example' : 'gho_revoked_example');
  const fetch = async (url, init) => init.headers.Authorization === 'token gho_good_example'
    ? json({ id: 583231, login: 'octocat', quota_snapshots: {} })
    : json({ message: 'Bad credentials' }, 401);
  const results = await identifyCopilotTerminalLogins({ ...options, runCommand, fetch });
  assert.deepEqual(results.map((entry) => [entry.source, entry.ok, entry.login, entry.githubAccountId]), [
    ['gh:octocat', true, 'octocat', '583231'],
    ['gh:hubot', false, 'hubot', undefined]
  ]);
  assert.match(results[1].reason, /refused/);
  assert.doesNotMatch(JSON.stringify(results), /gho_/);
});

test('a Copilot account reads its usage from its terminal login without the editor', async () => {
  const { ghConfigDir, options } = await sandbox();
  await fs.mkdir(ghConfigDir, { recursive: true });
  await fs.writeFile(path.join(ghConfigDir, 'hosts.yml'), HOSTS_KEYRING);
  const account = await createAccount({ label: 'octocat', provider: 'copilot' }, options);
  await updateAccount(account.id, { githubAccountId: '583231', email: 'octocat', loginSource: 'copilot-cli:octocat' }, options);
  const runCommand = async (command) => (command === 'gh' ? 'gho_terminal_example' : '');

  // Its Copilot CLI login is gone; the same login through gh still reads.
  const auth = await readCopilotTerminalAuth({ ...account, githubAccountId: '583231', email: 'octocat', loginSource: 'copilot-cli:octocat' }, { ...options, runCommand });
  assert.equal(auth.source, 'gh:octocat');

  let sent;
  const usage = await getCopilotUsage(account.id, {
    ...options,
    runCommand,
    fetch: async (url, init) => {
      sent = init.headers.Authorization;
      return json({
        id: 583231,
        login: 'octocat',
        access_type_sku: 'free_limited_copilot',
        token_based_billing: true,
        quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
        quota_snapshots: { chat: { entitlement: 200, remaining: 150, percent_remaining: 75, unlimited: false } }
      });
    }
  });
  assert.equal(sent, 'token gho_terminal_example');
  assert.equal(usage.windows[0].detail, '150 of 200 left');
  assert.equal(usage.plan, 'Free');
});
