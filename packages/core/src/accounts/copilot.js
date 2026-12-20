import { providerFetch } from './http.js';
import { ProviderContractError, PROVIDER_CONTRACTS, validateUsagePayload } from './provider-contracts.js';

// GitHub Copilot quota, read from the endpoint Copilot's own clients use for
// their status display. Unlike Codex and Claude, Turntrail never holds a Copilot
// credential: the editor's GitHub sign-in owns the token, the host hands one to
// `getCopilotUsage` per read, and nothing token-shaped is written to disk.
export const COPILOT_USAGE_URL = PROVIDER_CONTRACTS.copilot.usage.url;
export const COPILOT_GITHUB_SCOPES = Object.freeze([...PROVIDER_CONTRACTS.copilot.credentials.scopes]);

const QUOTA_LABELS = {
  premium_interactions: 'Premium requests',
  chat: 'Chat',
  completions: 'Completions'
};
// Premium requests first: on paid plans it is the only allowance that runs out.
const QUOTA_ORDER = ['premium_interactions', 'chat', 'completions'];

export function copilotApiHeaders(accessToken, options = {}) {
  return {
    Authorization: `token ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': options.userAgent || 'turntrail'
  };
}

export async function fetchCopilotUsage(auth, options = {}) {
  const response = await providerFetch(options.usageUrl || COPILOT_USAGE_URL, {
    headers: copilotApiHeaders(auth.accessToken, options)
  }, options);
  if (!response.ok) {
    if (response.status === 401) {
      const error = new Error('GitHub rejected this sign-in. Sign in to the GitHub account again.');
      error.code = 'AUTH_EXPIRED';
      throw error;
    }
    if (response.status === 403 || response.status === 404) {
      const error = new Error(
        'GitHub did not return Copilot usage for this account. It may have no active Copilot plan.'
      );
      error.code = 'USAGE_PERMISSION_DENIED';
      throw error;
    }
    throw new Error(`Usage request failed: ${response.status} ${response.statusText || ''}`.trim());
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ProviderContractError('copilot', 'usage response');
  }

  const login = typeof payload?.login === 'string' ? payload.login : undefined;
  const answeredId = payload?.id === undefined || payload?.id === null ? undefined : String(payload.id);
  const wrongId = answeredId && auth.githubAccountId && answeredId !== String(auth.githubAccountId);
  const wrongLogin = login && auth.login && login.toLowerCase() !== String(auth.login).toLowerCase();
  if (wrongId || wrongLogin) {
    // The editor handed over a different GitHub account's session. Reading its
    // quota onto this card would show another account's numbers.
    const error = new Error(
      `GitHub answered for "${login || 'another account'}", not "${auth.login || 'this account'}". Sign in to the right GitHub account again.`
    );
    error.code = 'AUTH_EXPIRED';
    throw error;
  }
  return validateUsagePayload('copilot', payload, normalizeCopilotUsage(payload));
}

// The payload is observed, not published, so every field is read defensively.
// Paid plans report `quota_snapshots`; the free plan has also been seen to
// report remaining counts in `limited_user_quotas` beside `monthly_quotas`.
//
// Since June 2026 most plans are billed in GitHub AI Credits rather than
// premium requests. Such a payload says `token_based_billing: true`, and its
// `premium_interactions` snapshot then counts credits (`credits_used`, with
// `entitlement` and `remaining` in credits), so it is labelled AI Credits.
// Annual Pro and Pro+ plans keep premium requests until they renew.
export function normalizeCopilotUsage(payload, options = {}) {
  const resetsAt = copilotResetAt(payload);
  const windowSeconds = monthWindowSeconds(resetsAt);
  const tokenBilling = payload?.token_based_billing === true;
  const windows = [];

  const snapshots = payload?.quota_snapshots;
  if (snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots)) {
    const keys = [
      ...QUOTA_ORDER.filter((key) => key in snapshots),
      ...Object.keys(snapshots).filter((key) => !QUOTA_ORDER.includes(key)).sort()
    ];
    for (const key of keys) {
      const window = snapshotWindow(key, snapshots[key], resetsAt, windowSeconds, tokenBilling);
      if (window) windows.push(window);
    }
  }

  if (windows.length === 0) {
    const remaining = payload?.limited_user_quotas;
    const monthly = payload?.monthly_quotas;
    for (const key of ['chat', 'completions']) {
      const window = countWindow(key, remaining?.[key], monthly?.[key], resetsAt, windowSeconds);
      if (window) windows.push(window);
    }
  }

  return {
    fetchedAt: (options.now ? new Date(options.now) : new Date()).toISOString(),
    windows,
    // Running past the allowance only stops work when overage is not allowed.
    limitReached: windows.some((window) => window.exhausted && !window.overagePermitted),
    plan: copilotPlan(payload),
    email: typeof payload?.login === 'string' ? payload.login : undefined
  };
}

// GitHub names plans by billing SKU. The SKUs seen so far are mapped to the
// names on GitHub's pricing page; anything else is shown as GitHub sent it.
export function copilotPlan(payload) {
  const sku = typeof payload?.access_type_sku === 'string' ? payload.access_type_sku.toLowerCase() : '';
  const plan = typeof payload?.copilot_plan === 'string' ? payload.copilot_plan.trim() : '';
  if (sku.includes('free') || plan.toLowerCase() === 'free') return 'Free';
  if (/pro_?plus|proplus|pro\+/.test(sku)) return 'Pro+';
  if (/business/.test(sku) || plan.toLowerCase() === 'business') return 'Business';
  if (/enterprise/.test(sku) || plan.toLowerCase() === 'enterprise') return 'Enterprise';
  if (/pro|individual/.test(sku) || plan.toLowerCase() === 'individual') return 'Pro';
  return plan || undefined;
}

function snapshotWindow(key, node, resetsAt, windowSeconds, tokenBilling) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const entitlement = finite(node.entitlement);
  const remaining = finite(node.remaining ?? node.quota_remaining);
  const unlimited = node.unlimited === true || entitlement === -1;
  const credits = key === 'premium_interactions' &&
    (node.token_based_billing === true || (tokenBilling && node.token_based_billing !== false));
  const creditsUsed = finite(node.credits_used);
  const overagePermitted = node.overage_permitted === true;
  const overageCount = finite(node.overage_count);

  // A plan without this allowance reports none of none - Copilot Free has no
  // premium requests or credits. That is not a spent allowance.
  if (!unlimited && entitlement === 0 && !(creditsUsed > 0) && !(overageCount > 0)) return undefined;

  let remainingPercent;
  let exhausted = false;
  if (unlimited) {
    // An organization's pooled credits show as unlimited for each member;
    // `has_quota: false` is how a spent pool has been seen to read.
    exhausted = credits && node.has_quota === false;
    remainingPercent = exhausted ? 0 : 100;
  } else if (finite(node.percent_remaining) !== undefined) remainingPercent = finite(node.percent_remaining);
  else if (entitlement > 0 && remaining !== undefined) remainingPercent = (remaining / entitlement) * 100;
  else return undefined;
  if (!unlimited) exhausted = remainingPercent <= 0;

  return buildWindow(key, {
    remainingPercent,
    resetsAt,
    windowSeconds,
    unlimited,
    credits,
    creditsUsed: creditsUsed > 0 ? creditsUsed : credits ? 0 : undefined,
    exhausted,
    entitlement: unlimited ? undefined : entitlement,
    remaining: unlimited ? undefined : remaining,
    overagePermitted,
    overageCount: overageCount > 0 ? overageCount : undefined
  });
}

function countWindow(key, remainingValue, entitlementValue, resetsAt, windowSeconds) {
  const remaining = finite(remainingValue);
  const entitlement = finite(entitlementValue);
  if (remaining === undefined || !(entitlement > 0)) return undefined;
  return buildWindow(key, {
    remainingPercent: (remaining / entitlement) * 100,
    resetsAt,
    windowSeconds,
    unlimited: false,
    entitlement,
    remaining,
    exhausted: remaining <= 0,
    overagePermitted: false
  });
}

function buildWindow(key, fields) {
  const remainingPercent = roundPercent(fields.remainingPercent);
  return withoutUndefined({
    key,
    label: fields.credits ? 'AI Credits' : QUOTA_LABELS[key] || humanize(key),
    usedPercent: roundPercent(100 - remainingPercent),
    remainingPercent,
    resetsAt: fields.resetsAt,
    windowSeconds: fields.windowSeconds,
    unlimited: fields.unlimited || undefined,
    credits: fields.credits || undefined,
    creditsUsed: fields.creditsUsed,
    exhausted: fields.exhausted || undefined,
    entitlement: fields.entitlement,
    remaining: fields.remaining,
    overagePermitted: fields.overagePermitted || undefined,
    overageCount: fields.overageCount,
    detail: describe(fields)
  });
}

// One AI Credit is one US cent.
function dollars(credits) {
  return `$${(credits / 100).toFixed(2)}`;
}

function describe({ unlimited, credits, creditsUsed, exhausted, remaining, entitlement, overagePermitted, overageCount }) {
  if (credits) {
    if (unlimited) {
      const used = `${count(creditsUsed || 0)} credits used (${dollars(creditsUsed || 0)}) · shared pool`;
      return exhausted ? `${used} used up` : used;
    }
    const parts = [];
    if (remaining !== undefined && entitlement !== undefined) {
      parts.push(`${count(Math.max(remaining, 0))} of ${count(entitlement)} credits left`);
    } else if (creditsUsed !== undefined) {
      parts.push(`${count(creditsUsed)} credits used (${dollars(creditsUsed)})`);
    }
    if (overageCount) parts.push(`${count(overageCount)} over`);
    else if (overagePermitted && exhausted) parts.push('overage billing on');
    return parts.join(' · ') || undefined;
  }
  if (unlimited) return 'Unlimited';
  const parts = [];
  if (remaining !== undefined && entitlement !== undefined) {
    parts.push(`${count(Math.max(remaining, 0))} of ${count(entitlement)} left`);
  }
  if (overageCount) parts.push(`${count(overageCount)} over`);
  else if (overagePermitted && remaining !== undefined && remaining <= 0) parts.push('overage billing on');
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function copilotResetAt(payload) {
  for (const value of [payload?.quota_reset_date_utc, payload?.quota_reset_date, payload?.limited_user_reset_date]) {
    const iso = toIso(value);
    if (iso) return iso;
  }
  return undefined;
}

function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value !== 'string' || !value.trim()) return undefined;
  // A bare date is the start of that day in UTC, which is when GitHub resets.
  const text = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00Z` : value.trim();
  const at = Date.parse(text);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

// Copilot allowances are monthly and reset on a calendar date, so the window is
// the month leading up to the reset rather than a fixed thirty days.
function monthWindowSeconds(resetsAt) {
  const end = Date.parse(resetsAt || '');
  if (!Number.isFinite(end)) return undefined;
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 1);
  return Math.round((end - start.getTime()) / 1000);
}

function finite(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : undefined;
}

function roundPercent(value) {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function count(value) {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toFixed(1);
}

function humanize(key) {
  const text = String(key).replace(/_/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Limit';
}

function withoutUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
