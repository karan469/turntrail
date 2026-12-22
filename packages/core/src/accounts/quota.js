import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, pathExists, readJson, writeJson } from '../fs-utils.js';
import { accountDir, getAccount, updateAccount } from './store.js';
import { CODEX_PROACTIVE_REFRESH_MS, codexHome, ensureCodexAccessToken, readCodexAuth } from './codex.js';
import { claudeHome, defaultClaudeHome, ensureClaudeAccessToken, isActiveClaudeAccount, readClaudeAuth } from './claude.js';
import { assertManagedCredentialIdentity, assertSameCredentialIdentity, credentialIdentity } from './credential-safety.js';
import { listAgentProcesses, matchingAgentProcesses } from './processes.js';
import { deadLogin, deadLoginError } from './renewals.js';
import { claudeApiHeaders } from './claude-oauth.js';
import { providerFetch } from './http.js';
import { fetchCopilotUsage } from './copilot.js';
import { readCopilotTerminalAuth } from './copilot-logins.js';
import {
  ProviderContractError,
  PROVIDER_CONTRACTS,
  validateUsagePayload
} from './provider-contracts.js';

export const CODEX_USAGE_URL = PROVIDER_CONTRACTS.codex.usage.url;
export const CODEX_RESET_CREDITS_URL = PROVIDER_CONTRACTS.codex.resetCredits.listUrl;
export const CODEX_RESET_CREDIT_CONSUME_URL = PROVIDER_CONTRACTS.codex.resetCredits.consumeUrl;
export const CLAUDE_USAGE_URL = PROVIDER_CONTRACTS.claude.usage.url;

// Poll slowly and cache. Provider usage endpoints are rate limited in their own
// right, and a panel that refreshes on every render is how monitoring tools end
// up permanently 429'd. Nothing here is time critical: a quota reading minutes
// old is still a good basis for choosing an account.
export const DEFAULT_QUOTA_TTL_MS = 5 * 60 * 1000;

// Defined beside the Codex login code, which also reports it on each card.
export { CODEX_PROACTIVE_REFRESH_MS };

export function quotaCachePath(accountId, options = {}) {
  return path.join(accountDir(accountId, options), 'quota.json');
}

export async function readQuotaCache(accountId, options = {}) {
  const file = quotaCachePath(accountId, options);
  if (!(await pathExists(file))) return null;
  try {
    return await readJson(file);
  } catch {
    return null;
  }
}

async function writeQuotaCache(accountId, usage, options = {}) {
  await ensureDir(accountDir(accountId, options));
  await writeJson(quotaCachePath(accountId, options), usage);
}

export async function clearQuotaCache(accountId, options = {}) {
  await fs.rm(quotaCachePath(accountId, options), { force: true });
}

// Returns the cached reading unless it is older than the TTL. `force` refreshes
// regardless; `offline` never touches the network.
//
// Provider-agnostic: `read` resolves the account's credential and `fetch` turns
// it into a reading. Everything about caching, staleness and failure is the
// same either way, and having one copy of it means the two providers cannot
// drift into behaving differently.
async function getUsage(accountId, read, fetchUsage, options = {}) {
  const ttl = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_QUOTA_TTL_MS;
  const stored = await readQuotaCache(accountId, options);
  const cacheMatches = !options.credentialIdentity || stored?.credentialIdentity === options.credentialIdentity ||
    (!stored?.credentialIdentity && stored?.authenticationFailure);
  const cached = cacheMatches ? stored : null;

  // A cached reading with no windows in it is a parse miss, not a fact about
  // the subscription, so it never satisfies a read. Otherwise a bad parse -
  // or a payload shape we did not understand at the time it was cached -
  // would keep serving "unavailable" for the whole TTL and survive the upgrade
  // that fixed it.
  const usable = (cached?.windows || []).length > 0;

  if (cached && usable && !options.force) {
    const age = Date.now() - Date.parse(cached.fetchedAt || 0);
    if (Number.isFinite(age) && age >= 0 && age < ttl) return { ...cached, fromCache: true };
  }
  if (options.offline) return cached ? { ...cached, fromCache: true } : null;

  let auth;
  try {
    auth = await read(accountId, options);
  } catch (error) {
    // Renewing an expired login is part of reading it, and can fail on its own.
    return usageFailure(accountId, cached, error, options);
  }

  if (!auth?.accessToken) {
    return {
      accountId,
      error: auth?.apiKey ? 'Quota is unavailable for API-key authentication.' : 'not-signed-in',
      fetchedAt: new Date().toISOString(),
      windows: []
    };
  }

  try {
    const usage = await fetchUsage(auth, options);
    await writeQuotaCache(accountId, { accountId, ...usage, credentialIdentity: options.credentialIdentity }, options);
    return { accountId, ...usage, fromCache: false };
  } catch (caught) {
    // A rejected access token on its own means "repair": renewing may fix it.
    // Once the provider has refused this login's refresh token too, nothing
    // but signing in again will, and the card should say so.
    let error = caught;
    if (error?.code === 'AUTH_REJECTED') {
      const dead = await deadLogin(accountId, auth.refreshToken, options);
      if (dead) error = deadLoginError(dead);
    }
    // A failed refresh must not discard a good previous reading - the panel is
    // more useful showing a stale number with its age than showing nothing.
    return usageFailure(accountId, cached, error, options);
  }
}

async function usageFailure(accountId, cached, error, options = {}) {
  if (error?.code === 'ACCOUNT_IDENTITY_MISMATCH') return {
    accountId, error: error.message, identityMismatch: true, windows: [],
    fetchedAt: new Date().toISOString()
  };
  const state = failureState(error);
  // An earlier read in the same renewal gap may have been recorded as a
  // rejected login. It was not one, and a reading with no windows has nothing
  // left worth keeping.
  if (state.renewingLogin && cached) {
    cached = (cached.windows || []).length > 0 ? withoutAuthenticationFailure(cached) : null;
  }
  const result = cached
    ? { ...cached, fromCache: true, staleReason: error.message, ...state }
    : {
        accountId,
        error: error.message,
        ...state,
        credentialIdentity: options.credentialIdentity,
        fetchedAt: new Date().toISOString(),
        windows: []
      };

  // Confirmed authentication and entitlement failures must survive an offline
  // reload of the extension. Persist only our bounded status codes and safe,
  // user-facing message; provider response bodies never enter this cache.
  if (state.authenticationFailure || state.usageAccessFailure) {
    result.statusCheckedAt = new Date().toISOString();
    await writeQuotaCache(accountId, withoutRuntimeFields(result), options);
  }
  return result;
}

function failureState(error) {
  const authenticationFailure = error?.code === 'AUTH_EXPIRED' || error?.code === 'AUTH_REJECTED'
    ? error.code
    : undefined;
  if (authenticationFailure) return {
    authenticationFailure,
    // Which refusal it was, as a provider code, so the card can say why.
    authenticationReason: authenticationFailure === 'AUTH_EXPIRED' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.reason || '')
      ? error.reason
      : undefined,
    requiresSignIn: authenticationFailure === 'AUTH_EXPIRED',
    requiresRevalidation: authenticationFailure === 'AUTH_REJECTED'
  };
  if (error?.code === 'USAGE_PERMISSION_DENIED') {
    return { usageAccessFailure: 'USAGE_PERMISSION_DENIED' };
  }
  if (error?.code === CLAUDE_RENEWING) return { renewingLogin: true };
  return {};
}

function withoutRuntimeFields(usage) {
  const { fromCache, ...persisted } = usage;
  return persisted;
}

function withoutAuthenticationFailure(usage) {
  const {
    authenticationFailure,
    authenticationReason,
    requiresSignIn,
    requiresRevalidation,
    statusCheckedAt,
    error,
    ...rest
  } = usage;
  return rest;
}

export async function recordAuthenticationFailure(accountId, failure, options = {}) {
  const error = new Error(failure?.message || failure?.error || 'Authentication failed.');
  error.code = failure?.code;
  error.reason = failure?.reason;
  if (!failureState(error).authenticationFailure) return null;
  return usageFailure(accountId, await readQuotaCache(accountId, options), error, options);
}

export async function getCodexUsage(accountId, options = {}) {
  const identity = await checkUsageIdentity(accountId, 'codex', options);
  if (identity?.identityMismatch) return identity;
  options = { ...options, credentialIdentity: identity };
  // Renew before reading, exactly as the Claude path does. An idle account is
  // renewed inside the proactive window before its access token expires. The
  // active account is left for Codex to refresh. A caller can still override
  // refreshSkewMs.
  //
  // Renewing early is a convenience, and it needs every Codex client closed. An
  // open Codex extension in any editor would otherwise turn every read of an
  // idle account into a stale reading for the last three days of a token that
  // still works. So when only the early renewal is blocked, read with the
  // current token; once it has actually expired, the block stands.
  const read = async (id, opts) => {
    try {
      return await ensureCodexAccessToken(id, { refreshSkewMs: CODEX_PROACTIVE_REFRESH_MS, ...opts });
    } catch (error) {
      if (error?.code !== 'PROVIDER_RUNNING' || Number.isFinite(opts.refreshSkewMs)) throw error;
      return ensureCodexAccessToken(id, opts);
    }
  };
  const usage = await getUsage(accountId, read, fetchCodexUsage, options);
  await reconcileUsagePlan(accountId, usage, options);
  return usage;
}

export async function getClaudeUsage(accountId, options = {}) {
  const identity = await checkUsageIdentity(accountId, 'claude', options);
  if (identity?.identityMismatch) return identity;
  options = { ...options, credentialIdentity: identity };
  const usage = await getUsage(
    accountId,
    readClaudeForUsage,
    (auth, opts) => fetchClaudeUsageForAccount(accountId, auth, opts),
    options
  );
  await reconcileUsagePlan(accountId, usage, options);
  return usage;
}

// Turntrail holds no Copilot credential. An editor host supplies
// `readCopilotAuth(accountId)`, which borrows the editor's GitHub sign-in and
// falls back to a login already on this machine; without a host (the CLI),
// the account's terminal login - Copilot CLI, `gh`, or a token variable - is
// read for this one request. Either returns `{ accessToken, login }`, or
// nothing when the account is not signed in anywhere.
export async function getCopilotUsage(accountId, options = {}) {
  const read = async (id, opts) => {
    const account = await getAccount(id, opts);
    const auth = typeof opts.readCopilotAuth === 'function'
      ? await opts.readCopilotAuth(id, opts)
      : await readCopilotTerminalAuth(account, opts);
    return auth ? { githubAccountId: account?.githubAccountId, ...auth } : auth;
  };
  const usage = await getUsage(accountId, read, fetchCopilotUsage, options);
  await reconcileUsagePlan(accountId, usage, options);
  return usage;
}

async function checkUsageIdentity(accountId, provider, options) {
  try {
    const auth = provider === 'codex'
      ? await readCodexAuth(codexHome(accountId, options))
      : await readClaudeAuth(claudeHome(accountId, options), options);
    await assertManagedCredentialIdentity(accountId, provider, auth, options);
    return auth ? JSON.stringify(credentialIdentity(provider, auth)) : undefined;
  } catch (error) {
    if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') return usageFailure(accountId, null, error, options);
    throw error;
  }
}

async function reconcileUsagePlan(accountId, usage, options = {}) {
  const plan = typeof usage?.plan === 'string' ? usage.plan.trim() : '';
  if (!plan || usage.fromCache) return;

  try {
    const account = await getAccount(accountId, options);
    if (!account || (account.plan === plan && account.planUpdatedAt)) return;
    await updateAccount(accountId, {
      plan,
      planUpdatedAt: usage.fetchedAt || new Date().toISOString()
    }, options);
  } catch {
    // Quota is still useful when optional registry metadata cannot be updated.
    // A later successful network read will try the reconciliation again.
  }
}

// The active login is Claude Code's to renew, every eight hours, and Turntrail
// must not (see ensureClaudeAccessToken). Between the token expiring and Claude
// renewing it the live token is simply dead, and that gap grows when several
// Claude processes share one login and queue for Claude's refresh lock. A read
// in that gap would be rejected and recorded as a login needing repair, when
// all it needs is for Claude Code to finish. While Claude Code is running, the
// gap is shown as a stale reading and nothing is persisted. With no Claude
// process left to renew it, a rejection is reported as before.
const CLAUDE_RENEWING = 'CLAUDE_RENEWING';
const CLAUDE_EXPIRY_SKEW_MS = 60 * 1000;

async function readClaudeForUsage(accountId, options) {
  const auth = await ensureClaudeAccessToken(accountId, options);
  if (auth?.accessToken && claudeTokenExpired(auth) && (await claudeRenewsThisLogin(accountId, options))) {
    throw claudeRenewingError();
  }
  return auth;
}

async function fetchClaudeUsageForAccount(accountId, auth, options) {
  try {
    return await fetchClaudeUsage(auth, options);
  } catch (error) {
    if (error?.code !== 'AUTH_REJECTED' || options.allowActiveRefresh) throw error;
    if (!(await isActiveClaudeAccount(accountId, options))) throw error;
    // Claude Code may have renewed the login while the request was in flight.
    const live = await readClaudeAuth(defaultClaudeHome(options), options);
    await assertManagedCredentialIdentity(accountId, 'claude', live, options);
    assertSameCredentialIdentity('claude', auth, live);
    if (live?.accessToken && live.accessToken !== auth.accessToken) return fetchClaudeUsage(live, options);
    if (claudeTokenExpired(live || auth) && (await claudeIsRunning(options))) throw claudeRenewingError();
    throw error;
  }
}

async function claudeRenewsThisLogin(accountId, options) {
  if (options.allowActiveRefresh) return false;
  return (await isActiveClaudeAccount(accountId, options)) && (await claudeIsRunning(options));
}

// Maintenance has already looked, so it says; otherwise look now. Only an
// expired active login gets this far, so the process listing is rare. If the
// listing fails, the login is not called broken on the strength of not knowing.
async function claudeIsRunning(options) {
  if (typeof options.claudeRunning === 'boolean') return options.claudeRunning;
  try {
    return matchingAgentProcesses('claude', await listAgentProcesses(options)).length > 0;
  } catch {
    return true;
  }
}

function claudeTokenExpired(auth) {
  const expiresAt = Number(auth?.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt - CLAUDE_EXPIRY_SKEW_MS <= Date.now();
}

function claudeRenewingError() {
  const error = new Error('Waiting for Claude Code to renew this login. Limits update once it has.');
  error.code = CLAUDE_RENEWING;
  return error;
}

export async function fetchClaudeUsage(auth, options = {}) {
  const response = await providerFetch(options.usageUrl || CLAUDE_USAGE_URL, {
    headers: claudeApiHeaders(auth.accessToken, options)
  }, options);
  if (!response.ok) {
    const payload = await readOptionalResponseJson(response);
    const errorType = String(payload?.error?.type || payload?.type || '');
    if (response.status === 401 || errorType === 'authentication_error') {
      const error = new Error('Claude rejected this access token. Turntrail will try its saved refresh token; sign in again if renewal fails.');
      error.code = 'AUTH_REJECTED';
      throw error;
    }
    if (response.status === 403 && errorType === 'permission_error') {
      const error = new Error('Claude denied access to subscription usage. The login is valid, but its Pro, Max, Team, or Enterprise entitlement may be inactive.');
      error.code = 'USAGE_PERMISSION_DENIED';
      throw error;
    }
    throw new Error(`Usage request failed: ${response.status} ${response.statusText || ''}`.trim());
  }

  const payload = await readResponseJson(response, 'claude', 'usage response');
  const usage = validateUsagePayload('claude', payload, normalizeClaudeUsage(payload));
  return { ...usage, plan: auth.plan, email: auth.email };
}

// Claude's usage payload has a known shape, so it is read directly rather than
// walked the way Codex's is.
//
// `limits` is the authoritative list: it is the curated set the client itself
// renders, already carrying a kind, a percentage, a severity and a reset. The
// top-level keys beside it include codenamed buckets that are not limits the
// user has - reading those generically invents windows sitting at 100%
// remaining and drags the headline number up with them.
const CLAUDE_WINDOW_SECONDS = { session: 5 * 3600, five_hour: 5 * 3600, weekly: 7 * 86400, seven_day: 7 * 86400 };

const CLAUDE_WINDOW_LABELS = {
  session: '5h',
  five_hour: '5h',
  weekly_all: 'weekly',
  seven_day: 'weekly',
  weekly_opus: 'weekly · Opus',
  seven_day_opus: 'weekly · Opus',
  weekly_sonnet: 'weekly · Sonnet',
  seven_day_sonnet: 'weekly · Sonnet'
};

// Only the named windows are read in the fallback. Anything else in the payload
// is deliberately ignored - see above.
const CLAUDE_FALLBACK_KEYS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];

export function normalizeClaudeUsage(payload) {
  const windows = [];

  if (Array.isArray(payload?.limits) && payload.limits.length > 0) {
    for (const limit of payload.limits) {
      const usedPercent = firstNumber(limit?.percent, limit?.utilization);
      if (usedPercent === undefined) continue;
      const key = String(limit.kind || limit.group || 'window');
      windows.push(claudeWindow(key, usedPercent, limit.resets_at, limit.severity));
    }
  } else {
    for (const key of CLAUDE_FALLBACK_KEYS) {
      const node = payload?.[key];
      const usedPercent = firstNumber(node?.utilization);
      if (usedPercent === undefined) continue;
      windows.push(claudeWindow(key, usedPercent, node.resets_at));
    }
  }

  const rank = (window) => window.windowSeconds ?? Number.MAX_SAFE_INTEGER;
  windows.sort((a, b) => rank(a) - rank(b));

  return {
    fetchedAt: new Date().toISOString(),
    windows,
    // The provider states severity outright; trust it over inferring from a
    // percentage, which disagrees at the boundary.
    limitReached: windows.some((window) => window.usedPercent >= 100 || window.severity === 'exceeded'),
    credits: readClaudeCredits(payload)
  };
}

function claudeWindow(key, usedPercent, resetsAt, severity) {
  const group = key.replace(/^weekly_.*/, 'weekly').replace(/^seven_day.*/, 'weekly');
  return {
    key,
    label: CLAUDE_WINDOW_LABELS[key] || key.replace(/_/g, ' '),
    usedPercent: clampPercent(usedPercent),
    remainingPercent: clampPercent(100 - usedPercent),
    resetsAt: typeof resetsAt === 'string' && Number.isFinite(Date.parse(resetsAt))
      ? new Date(resetsAt).toISOString()
      : undefined,
    windowSeconds: CLAUDE_WINDOW_SECONDS[key] || CLAUDE_WINDOW_SECONDS[group],
    severity
  };
}

// Extra usage is a second axis, exactly as credits are for Codex: a plan can be
// out of quota and still able to send.
function readClaudeCredits(payload) {
  const extra = payload?.extra_usage;
  const spend = payload?.spend;
  const enabled = Boolean(extra?.is_enabled ?? spend?.enabled);
  if (!enabled) return undefined;
  const balance = Number(spend?.balance ?? extra?.used_credits);
  return {
    hasCredits: enabled && !spend?.spend_limit_reached,
    unlimited: false,
    balance: Number.isFinite(balance) ? balance : undefined
  };
}

export async function fetchCodexUsage(auth, options = {}) {
  const headers = codexHeaders(auth, options);

  const response = await providerFetch(options.usageUrl || CODEX_USAGE_URL, { headers }, options);
  if (!response.ok) {
    if (response.status === 401) {
      const error = new Error('OpenAI rejected this Codex access token. Repair the login or sign in again.');
      error.code = 'AUTH_REJECTED';
      throw error;
    }
    throw new Error(`Usage request failed: ${response.status} ${response.statusText || ''}`.trim());
  }

  const payload = await readResponseJson(response, 'codex', 'usage response');
  assertSameCredentialIdentity('codex', auth, { accountId: payload?.account_id, claims: { email: payload?.email } });
  const usage = validateUsagePayload('codex', payload, normalizeCodexUsage(payload));

  // The usage response carries the count but not necessarily the individual
  // expiry dates. Only fetch details when there is something to show, and keep
  // a valid usage reading if that optional request fails.
  if (usage.resetCredits?.availableCount > 0 && options.includeResetCreditDetails !== false) {
    try {
      const details = await fetchCodexResetCredits(auth, options);
      usage.resetCredits = {
        ...usage.resetCredits,
        availableCount: details.availableCount,
        credits: details.credits,
        nextExpiresAt: details.nextExpiresAt
      };
    } catch (error) {
      usage.resetCredits.detailsError = error.message;
    }
  }

  return usage;
}

export async function fetchCodexResetCredits(auth, options = {}) {
  if (!auth?.accessToken) throw new Error('A Codex OAuth login is required to read banked resets.');
  const response = await providerFetch(options.resetCreditsUrl || CODEX_RESET_CREDITS_URL, {
    headers: codexHeaders(auth, options)
  }, options);
  if (!response.ok) {
    if (response.status === 401) throw new Error('This Codex login has expired. Sign in again.');
    throw new Error(`Banked-reset request failed: ${response.status} ${response.statusText || ''}`.trim());
  }
  const payload = await readResponseJson(response, 'codex', 'banked-reset details response');
  return normalizeCodexResetCredits(payload);
}

export async function consumeCodexResetCredit(accountId, options = {}) {
  const auth = await ensureCodexAccessToken(accountId, {
    refreshSkewMs: CODEX_PROACTIVE_REFRESH_MS,
    ...options
  });
  if (!auth?.accessToken) {
    throw new Error(auth?.apiKey
      ? 'Banked resets are unavailable for API-key authentication.'
      : 'This Codex account is not signed in.');
  }

  const redeemRequestId = options.redeemRequestId || crypto.randomUUID();
  const body = { redeem_request_id: redeemRequestId };
  if (options.creditId) body.credit_id = options.creditId;

  // This mutates account state. Make exactly one request: providerFetch bounds
  // its duration but deliberately performs no retries.
  let response;
  try {
    response = await providerFetch(options.consumeResetCreditUrl || CODEX_RESET_CREDIT_CONSUME_URL, {
      method: 'POST',
      headers: {
        ...codexHeaders(auth, options),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }, options);
  } catch (error) {
    if (error?.code === 'ETIMEDOUT' || error?.name === 'AbortError') {
      throw new Error(
        'The banked-reset request did not return a result. It may have succeeded; refresh quota before trying again.'
      );
    }
    throw error;
  }
  if (!response.ok) {
    if (response.status === 401) throw new Error('This Codex login has expired. Sign in again.');
    throw new Error(`Banked reset could not be used: ${response.status} ${response.statusText || ''}`.trim());
  }

  const payload = await readResponseJson(response, 'codex', 'banked-reset response');
  const code = String(payload?.code || '');
  const outcomes = new Set(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed']);
  if (!outcomes.has(code)) throw new ProviderContractError('codex', 'banked-reset response');

  if (code === 'reset') await clearQuotaCache(accountId, options);
  return {
    code,
    windowsReset: Number.isFinite(Number(payload.windows_reset)) ? Number(payload.windows_reset) : undefined,
    redeemRequestId
  };
}

function codexHeaders(auth, options = {}) {
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
    'User-Agent': options.userAgent || 'turntrail'
  };
  const accountId = auth.accountId || auth.claims?.accountId;
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  return headers;
}

async function readResponseJson(response, provider, operation) {
  try {
    return await response.json();
  } catch {
    throw new ProviderContractError(provider, operation);
  }
}

async function readOptionalResponseJson(response) {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

const USED_PERCENT_KEYS = ['used_percent', 'usedPercent', 'percent_used', 'percentUsed'];
// Expressed 0-1 rather than 0-100, so it needs scaling before use.
const UTILIZATION_KEYS = ['utilization', 'usage_fraction'];
const RESET_KEYS = ['resets_at', 'resetsAt', 'reset_at', 'resetAt', 'resets_in_seconds', 'resetsInSeconds'];
const WINDOW_KEYS = ['limit_window_seconds', 'limitWindowSeconds', 'window_seconds', 'windowSeconds', 'window_minutes'];
const PLAN_KEYS = ['plan_type', 'planType', 'plan', 'chatgpt_plan_type'];

const ADDITIONAL_LIMIT_KEYS = new Set(['additional_rate_limits', 'additionalRateLimits']);

// The response shape is observed from the wire, not from a published contract,
// and it differs between providers and over time. Rather than guessing at one
// nesting, walk the payload and collect every object that carries a usage
// percentage. Additional named pools are deliberately excluded here: they are
// independent allowances, not extra windows that constrain the main quota.
export function normalizeCodexUsage(payload) {
  let plan;
  const windows = collectWindows(payload, {
    skipKeys: ADDITIONAL_LIMIT_KEYS,
    onObject(node) {
      for (const planKey of PLAN_KEYS) {
        if (!plan && typeof node[planKey] === 'string') plan = node[planKey];
      }
    }
  });

  return {
    fetchedAt: new Date().toISOString(),
    windows,
    additionalLimits: readAdditionalLimits(payload),
    plan,
    email: typeof payload?.email === 'string' ? payload.email : undefined,
    ...readLimitState(payload),
    credits: readCredits(payload),
    resetCredits: normalizeCodexResetCredits(
      payload?.rate_limit_reset_credits ?? payload?.rateLimitResetCredits
    )
  };
}

export function normalizeCodexResetCredits(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;

  const credits = Array.isArray(payload.credits)
    ? payload.credits.flatMap((credit) => {
        if (!credit || typeof credit !== 'object') return [];
        const id = firstString(credit.id);
        if (!id) return [];
        const status = firstString(credit.status) || 'unknown';
        const expiresAt = timestampToIso(credit.expires_at ?? credit.expiresAt);
        const grantedAt = timestampToIso(credit.granted_at ?? credit.grantedAt);
        return [{
          id,
          status,
          resetType: firstString(credit.reset_type, credit.resetType),
          title: firstString(credit.title),
          description: firstString(credit.description),
          grantedAt,
          expiresAt
        }];
      })
    : [];

  const availableDetails = credits.filter((credit) => credit.status === 'available');
  const availableCount = nonNegativeInteger(
    payload.available_count ?? payload.availableCount,
    availableDetails.length
  );
  const applicableAvailableCount = optionalNonNegativeInteger(
    payload.applicable_available_count ?? payload.applicableAvailableCount
  );
  const expiries = availableDetails
    .map((credit) => Date.parse(credit.expiresAt || ''))
    .filter(Number.isFinite);

  return {
    availableCount,
    applicableAvailableCount,
    credits: availableDetails,
    nextExpiresAt: expiries.length > 0 ? new Date(Math.min(...expiries)).toISOString() : undefined
  };
}

function collectWindows(root, options = {}) {
  const windows = [];
  const seen = new Set();

  const visit = (node, key, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;

    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${key || 'window'}_${index + 1}`, depth + 1));
      return;
    }

    options.onObject?.(node);
    const window = readWindow(node, key);
    if (window) {
      const identity = `${window.key}:${window.usedPercent}:${window.windowSeconds ?? ''}`;
      if (!seen.has(identity)) {
        seen.add(identity);
        windows.push(window);
      }
      return;
    }

    for (const [childKey, value] of Object.entries(node)) {
      if (!options.skipKeys?.has(childKey)) visit(value, childKey, depth + 1);
    }
  };

  visit(root, undefined, 0);
  const rank = (window) => window.windowSeconds ?? Number.MAX_SAFE_INTEGER;
  windows.sort((a, b) => rank(a) - rank(b));
  return windows;
}

function readAdditionalLimits(payload) {
  const raw = payload?.additional_rate_limits ?? payload?.additionalRateLimits;
  if (!Array.isArray(raw)) return [];

  return raw.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const name = firstString(item.limit_name, item.limitName, item.name);
    const meteredFeature = firstString(item.metered_feature, item.meteredFeature, item.id);
    const windows = collectWindows(item.rate_limit ?? item.rateLimit);
    if (!name && !meteredFeature && windows.length === 0) return [];
    const display = describeAdditionalLimit(name, meteredFeature, index);

    return [{
      id: meteredFeature || name || `additional-${index + 1}`,
      name: name || meteredFeature || `additional-${index + 1}`,
      label: display.label,
      description: display.description,
      meteredFeature,
      windows,
      ...readLimitState(item)
    }];
  });
}

// The provider states outright whether the subscription is currently blocked.
// Trust that over inferring it from a percentage: the two can disagree at the
// boundary, and being told "you may not send" is the useful fact.
function readLimitState(payload) {
  const limit = payload?.rate_limit || payload?.rateLimit;
  if (!limit || typeof limit !== 'object') return {};
  const reached = limit.limit_reached ?? limit.limitReached;
  const allowed = limit.allowed;
  if (typeof reached !== 'boolean' && typeof allowed !== 'boolean') return {};
  return { limitReached: typeof reached === 'boolean' ? reached : allowed === false };
}

// Credits are a second axis: a subscription can be out of quota but still able
// to send if it holds credits, so the panel must not present quota alone as the
// whole picture.
function readCredits(payload) {
  const credits = payload?.credits;
  if (!credits || typeof credits !== 'object') return undefined;
  const balance = Number(credits.balance);
  return {
    hasCredits: Boolean(credits.has_credits ?? credits.hasCredits),
    unlimited: Boolean(credits.unlimited),
    balance: Number.isFinite(balance) ? balance : undefined
  };
}

function readWindow(node, key) {
  let usedPercent = firstNumber(...USED_PERCENT_KEYS.map((name) => node[name]));

  if (usedPercent === undefined) {
    const utilization = firstNumber(...UTILIZATION_KEYS.map((name) => node[name]));
    // A utilization is a 0-1 fraction; anything above 1 is already a percentage
    // that happens to use the same key name.
    if (utilization !== undefined) usedPercent = utilization <= 1 ? utilization * 100 : utilization;
  }
  if (usedPercent === undefined) return null;

  const minutes = firstNumber(node.window_minutes, node.windowMinutes);
  const windowSeconds = firstNumber(...WINDOW_KEYS.map((name) => node[name])) ?? (minutes ? minutes * 60 : undefined);
  const name = node.key || node.name || node.window || node.id || key;

  return {
    key: String(name || 'window'),
    label: windowLabel(name, windowSeconds),
    usedPercent: clampPercent(usedPercent),
    remainingPercent: clampPercent(100 - usedPercent),
    resetsAt: toIso(firstNumber(...RESET_KEYS.map((name2) => node[name2])), node),
    windowSeconds
  };
}

// When a blocked account starts working again.
//
// This is deliberately not "the next reset". Two things make that wrong:
//
//   - a window with room to spare can reset sooner than the one that is
//     actually blocking you, so the earliest reset can be an hour away while
//     you stay blocked for days, and
//   - when several windows are exhausted you are held by the *last* of them to
//     clear, not the first.
//
// So: take the windows that are actually exhausted and report the latest reset
// among them. If the provider says the limit is reached but no single window
// reads as exhausted, fall back to the tightest window, which is the one that
// stopped you.
export function resumesAt(usage) {
  const windows = usage?.windows || [];
  const exhausted = windows.filter(
    (window) => window.remainingPercent <= 0 || window.usedPercent >= 100 || window.severity === 'exceeded'
  );
  const blocking = exhausted.length > 0 ? exhausted : usage?.limitReached ? windows.slice(0, 1) : [];

  const times = blocking
    .map((window) => Date.parse(window.resetsAt || ''))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : undefined;
}

// The next time anything at all resets. Useful as a general "check back then"
// for an account that still has room; never as the answer to "when am I
// unblocked" - `resumesAt` answers that.
export function nextResetAt(usage) {
  const times = (usage?.windows || [])
    .map((window) => Date.parse(window.resetsAt || ''))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined;
}

// The headline number for a panel: the tightest window is the one that will
// actually stop you, so the account's "remaining" is its worst window.
export function headlineRemaining(usage) {
  const values = (usage?.windows || [])
    .map((window) => window.remainingPercent)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  return values.length > 0 ? Math.min(...values) : undefined;
}

function windowLabel(key, windowSeconds) {
  if (Number.isFinite(windowSeconds)) {
    if (windowSeconds >= 31_000_000) return 'annual';
    if (windowSeconds >= 2_400_000) return 'monthly';
    if (windowSeconds >= 500_000) return 'weekly';
    const hours = Math.round(windowSeconds / 3600);
    if (hours >= 1) return `${hours}h`;
  }
  return String(key || 'window').replace(/_/g, ' ');
}

function firstNumber(...values) {
  for (const value of values) {
    const num = Number(value);
    if (value !== null && value !== undefined && value !== '' && Number.isFinite(num)) return num;
  }
  return undefined;
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim();
}

function optionalNonNegativeInteger(value) {
  const number = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(number)) return undefined;
  return Math.max(0, Math.trunc(number));
}

function nonNegativeInteger(value, fallback = 0) {
  return optionalNonNegativeInteger(value) ?? fallback;
}

function timestampToIso(value) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  const date = new Date(number < 10_000_000_000 ? number * 1000 : number);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function humanizeLimitName(value) {
  return String(value)
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .replace(/\b(Gpt|Api)\b/g, (word) => word.toUpperCase());
}

function describeAdditionalLimit(name, meteredFeature, index) {
  const source = name || meteredFeature || `Additional limit ${index + 1}`;
  const normalized = String(source).toLowerCase().replace(/_/g, '-');
  if (normalized === 'gpt-reserve') {
    return {
      label: 'Luna Reserve',
      description: 'Fallback allowance for GPT-5.6 Luna'
    };
  }
  if (/^gpt-[a-z0-9.]+-codex-spark$/.test(normalized)) {
    return {
      label: normalized.replace(/^gpt-/, 'GPT-').replace('-codex-spark', '-Codex-Spark'),
      description: 'Separate allowance for the real-time Codex-Spark model'
    };
  }
  return { label: humanizeLimitName(source), description: 'Separate allowance' };
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function toIso(seconds, node) {
  // Some payloads carry the reset as an ISO string instead of a number.
  for (const key of RESET_KEYS) {
    const value = node?.[key];
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  }
  if (!Number.isFinite(seconds)) return undefined;
  // Values too small to be an epoch are a duration until reset, not a timestamp.
  const ms = seconds < 315_360_000 ? Date.now() + seconds * 1000 : seconds * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
