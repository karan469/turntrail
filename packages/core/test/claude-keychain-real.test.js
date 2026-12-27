import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activateClaudeAccount, claudeConfigPath, claudeCredentialsPath, claudeHome, createAccount, defaultClaudeHome,
  importClaudeAuth, isActiveClaudeAccount, purgeActiveClaudeAccount, readClaudeAuth
} from '../src/index.js';
import { claudeKeychainItem } from '../src/accounts/claude-keychain.js';

// The other Keychain tests use a stand-in for `security`. This one uses the
// real one, on an item of its own, so it is safe beside a Claude Code login.
// CI runs it on macOS; anywhere else it has to be asked for.
const skip = process.platform !== 'darwin' || process.env.TURNTRAIL_REAL_KEYCHAIN !== '1';

delete process.env.CLAUDE_CONFIG_DIR;

const credential = (name) => ({
  claudeAiOauth: {
    accessToken: `access.${name}`, refreshToken: `refresh.${name}`, expiresAt: Date.now() + 8 * 3600 * 1000,
    scopes: ['user:inference'], subscriptionType: 'max'
  }
});

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

test('the real macOS Keychain: adopt, switch, switch back and delete', { skip }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-real-keychain-'));
  const claudeKeychain = { claudeKeychainService: `Turntrail test ${process.pid}-${Date.now()}` };
  const options = { home, agentProcesses: [], platform: 'darwin', claudeKeychain };
  const item = claudeKeychainItem(claudeKeychain);
  t.after(() => item.remove());

  assert.equal(await item.read(), null, 'no such item reads as signed out');

  await item.write(Buffer.from(JSON.stringify(credential('personal'))));
  const stock = defaultClaudeHome(options);
  await writeJson(claudeConfigPath(stock, options),
    { oauthAccount: { emailAddress: 'me@example.com', organizationUuid: 'org_me' } });
  const personal = await createAccount({ label: 'Personal', provider: 'claude' }, options);
  assert.equal((await importClaudeAuth(personal.id, stock, options)).email, 'me@example.com');
  assert.equal(await isActiveClaudeAccount(personal.id, options), true);

  const work = await createAccount({ label: 'Work', provider: 'claude' }, options);
  await writeJson(claudeCredentialsPath(claudeHome(work.id, options)), credential('work'));
  await writeJson(claudeConfigPath(claudeHome(work.id, options), options),
    { oauthAccount: { emailAddress: 'work@example.com', organizationUuid: 'org_work' } });

  await activateClaudeAccount(work.id, options);
  assert.equal((await readClaudeAuth(stock, options)).accessToken, 'access.work');
  assert.equal(await isActiveClaudeAccount(work.id, options), true);

  await activateClaudeAccount(personal.id, options);
  assert.equal((await readClaudeAuth(stock, options)).accessToken, 'access.personal');

  assert.equal(await purgeActiveClaudeAccount(personal.id, options), true);
  assert.equal(await item.read(), null);
});

test('the real macOS Keychain: values come back whole up to the size limit, and past it nothing is written', { skip }, async (t) => {
  const item = claudeKeychainItem({ claudeKeychainService: `Turntrail test size ${process.pid}-${Date.now()}` });
  t.after(() => item.remove());

  let size = 0;
  while (item.fits(size + 1)) size += 1;
  const largest = Buffer.from(`{"a":"${'x'.repeat(size - 8)}"}`);
  assert.equal(largest.length, size);
  await item.write(largest);
  assert.deepEqual(await item.read(), largest);

  await assert.rejects(item.write(Buffer.alloc(size + 1, 'y')), (error) => error.code === 'CLAUDE_KEYCHAIN_TOO_LARGE');
  assert.deepEqual(await item.read(), largest);

  const accented = Buffer.from('{\n  "name": "Zo\u00eb"\n}\n');
  await item.write(accented);
  assert.deepEqual(await item.read(), accented);
});
