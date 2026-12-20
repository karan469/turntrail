import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COPILOT_USAGE_URL,
  createAccount,
  fetchCopilotUsage,
  getAccount,
  getCopilotUsage,
  maintainAccounts,
  normalizeCopilotUsage,
  readQuotaCache,
  updateAccount
} from '../src/index.js';
import { quotaCachePath } from '../src/accounts/quota.js';

async function sandbox() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-copilot-'));
  return { home, options: { home, agentProcesses: [] } };
}

const PRO_PAYLOAD = {
  login: 'octocat',
  copilot_plan: 'individual',
  quota_reset_date: '2027-01-01',
  quota_snapshots: {
    chat: { quota_id: 'chat', entitlement: 0, remaining: 0, unlimited: true, overage_count: 0, overage_permitted: false, percent_remaining: 100 },
    completions: { quota_id: 'completions', entitlement: 0, remaining: 0, unlimited: true, overage_count: 0, overage_permitted: false, percent_remaining: 100 },
    premium_interactions: {
      quota_id: 'premium_interactions',
      entitlement: 300,
      remaining: 235,
      unlimited: false,
      overage_count: 0,
      overage_permitted: true,
      percent_remaining: 78.3
    }
  }
};

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, statusText: '', json: async () => body };
}

test('Copilot quota snapshots become monthly windows, premium requests first', () => {
  const usage = normalizeCopilotUsage(PRO_PAYLOAD);
  assert.deepEqual(usage.windows.map((window) => window.label), ['Premium requests', 'Chat', 'Completions']);

  const [premium, chat] = usage.windows;
  assert.equal(premium.remainingPercent, 78.3);
  assert.equal(premium.usedPercent, 21.7);
  assert.equal(premium.detail, '235 of 300 left');
  assert.equal(premium.resetsAt, '2027-01-01T00:00:00.000Z');
  assert.equal(premium.windowSeconds, 31 * 86400, 'the window is the calendar month before the reset');
  assert.equal(chat.unlimited, true);
  assert.equal(chat.remainingPercent, 100);
  assert.equal(chat.detail, 'Unlimited');
  assert.equal(usage.limitReached, false);
  assert.equal(usage.plan, 'individual');
  assert.equal(usage.email, 'octocat');
});

test('a spent Copilot allowance only blocks when overage is not allowed', () => {
  const spent = (overagePermitted) => normalizeCopilotUsage({
    quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
    quota_snapshots: {
      premium_interactions: {
        entitlement: 50, remaining: 0, unlimited: false, overage_permitted: overagePermitted, overage_count: 0, percent_remaining: 0
      }
    }
  });
  assert.equal(spent(false).limitReached, true);
  const billed = spent(true);
  assert.equal(billed.limitReached, false);
  assert.equal(billed.windows[0].detail, '0 of 50 left · overage billing on');
});

test('the Copilot free plan is read from its remaining and monthly counts', () => {
  const usage = normalizeCopilotUsage({
    copilot_plan: 'free',
    limited_user_quotas: { chat: 40, completions: 1500 },
    monthly_quotas: { chat: 50, completions: 2000 },
    limited_user_reset_date: Date.parse('2027-01-15T00:00:00.000Z') / 1000
  });
  assert.deepEqual(usage.windows.map((window) => [window.label, window.remainingPercent, window.detail]), [
    ['Chat', 80, '40 of 50 left'],
    ['Completions', 75, '1500 of 2000 left']
  ]);
  assert.equal(usage.windows[0].resetsAt, '2027-01-15T00:00:00.000Z');
  assert.equal(usage.plan, 'free');
});

test('Copilot usage is requested with the borrowed GitHub token and checked against its login', async () => {
  let request;
  const usage = await fetchCopilotUsage({ accessToken: 'gho_example', login: 'OctoCat' }, {
    fetch: async (url, init) => {
      request = { url, init };
      return json(PRO_PAYLOAD);
    }
  });
  assert.equal(request.url, COPILOT_USAGE_URL);
  assert.equal(request.init.headers.Authorization, 'token gho_example');
  assert.equal(usage.windows.length, 3);

  await assert.rejects(
    fetchCopilotUsage({ accessToken: 'gho_example', login: 'someone-else' }, { fetch: async () => json(PRO_PAYLOAD) }),
    (error) => error.code === 'AUTH_EXPIRED' && /octocat/.test(error.message) && !/gho_example/.test(error.message)
  );
});

test('Copilot usage failures carry codes the panel can act on', async () => {
  const fail = (status) => fetchCopilotUsage({ accessToken: 'gho_example' }, { fetch: async () => json({}, status) });
  await assert.rejects(fail(401), (error) => error.code === 'AUTH_EXPIRED');
  await assert.rejects(fail(404), (error) => error.code === 'USAGE_PERMISSION_DENIED');
  await assert.rejects(fail(403), (error) => error.code === 'USAGE_PERMISSION_DENIED');
  await assert.rejects(fail(500), /Usage request failed: 500/);
  await assert.rejects(
    fetchCopilotUsage({ accessToken: 'gho_example' }, { fetch: async () => json({ login: 'octocat' }) }),
    (error) => error.code === 'PROVIDER_CONTRACT_CHANGED' && /GitHub Copilot/.test(error.message)
  );
});

test('a Copilot reading is cached without the token, and plan is reconciled', async () => {
  const { options } = await sandbox();
  const account = await createAccount({ label: 'octocat', provider: 'copilot' }, options);
  await updateAccount(account.id, { githubAccountId: '583231', email: 'octocat' }, options);

  let reads = 0;
  const readCopilotAuth = async (id) => {
    reads++;
    assert.equal(id, account.id);
    return { accessToken: 'gho_secret_value', login: 'octocat' };
  };
  const usage = await getCopilotUsage(account.id, { ...options, readCopilotAuth, fetch: async () => json(PRO_PAYLOAD) });
  assert.equal(usage.fromCache, false);
  assert.equal(usage.windows[0].label, 'Premium requests');
  assert.equal(reads, 1);

  const cached = await fs.readFile(quotaCachePath(account.id, options), 'utf8');
  assert.doesNotMatch(cached, /gho_secret_value/);
  assert.equal((await getAccount(account.id, options)).plan, 'individual');

  const again = await getCopilotUsage(account.id, { ...options, readCopilotAuth, fetch: async () => assert.fail('served from cache') });
  assert.equal(again.fromCache, true);
  assert.equal(reads, 1);
});

test('a Copilot account the editor has not signed in reads as not signed in', async () => {
  const { options } = await sandbox();
  const account = await createAccount({ label: 'octocat', provider: 'copilot' }, options);
  const usage = await getCopilotUsage(account.id, {
    ...options,
    readCopilotAuth: async () => undefined,
    fetch: async () => assert.fail('no token, no request')
  });
  assert.equal(usage.error, 'not-signed-in');
  assert.equal(await readQuotaCache(account.id, options), null);

  const hostless = await getCopilotUsage(account.id, { ...options, fetch: async () => assert.fail('no request') });
  assert.match(hostless.error, /editor's GitHub sign-in/);
});

test('a refused GitHub token is remembered as needing a new sign-in', async () => {
  const { options } = await sandbox();
  const account = await createAccount({ label: 'octocat', provider: 'copilot' }, options);
  const usage = await getCopilotUsage(account.id, {
    ...options,
    readCopilotAuth: async () => ({ accessToken: 'gho_revoked', login: 'octocat' }),
    fetch: async () => json({ message: 'Bad credentials' }, 401)
  });
  assert.equal(usage.authenticationFailure, 'AUTH_EXPIRED');
  assert.equal(usage.requiresSignIn, true);
  const offline = await getCopilotUsage(account.id, { ...options, offline: true });
  assert.equal(offline.requiresSignIn, true, 'the failure survives an offline reload');
});

test('account maintenance leaves Copilot accounts to the editor', async () => {
  const { options } = await sandbox();
  await createAccount({ label: 'octocat', provider: 'copilot' }, options);
  const maintenance = await maintainAccounts(options);
  assert.equal(maintenance.locked, false);
  assert.deepEqual(maintenance.results, []);
});
