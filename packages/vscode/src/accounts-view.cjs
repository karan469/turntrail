const crypto = require('node:crypto');
const vscode = require('vscode');
const { classifyAccountHealth, recommendAccount } = require('./account-health.cjs');

// Subscriptions, for both agents.
//
// Split into a store (what we know) and a webview (how it looks). The panel is
// a webview rather than a tree because the useful presentation here is a
// meter: a percentage is much easier to judge against a filled bar than as a
// number, and a TreeItem cannot render one.
//
// Codex and Claude are kept in separate sections rather than one merged list.
// Their quotas are not the same currency and switching one has no effect on the
// other, so a single pooled number across both would be meaningless.

const PROVIDERS = [
  { id: 'codex', title: 'Codex', noun: 'subscription' },
  { id: 'claude', title: 'Claude Code', noun: 'account' },
  { id: 'copilot', title: 'GitHub Copilot', noun: 'account' }
];

// Copilot follows the GitHub account chosen in the editor's own Accounts menu,
// so Turntrail shows its usage but never switches, renews or copies its login.
function switchable(provider) {
  return provider === 'codex' || provider === 'claude';
}

function loginNeedsUpdate(account, activeId, hasAuthenticationIssue = false) {
  const signedInAt = Date.parse(account.signedInAt || '');
  const lastUsedAt = Date.parse(account.lastUsedAt || '');
  return !hasAuthenticationIssue && account.id === activeId &&
    Number.isFinite(signedInAt) && Number.isFinite(lastUsedAt) && signedInAt > lastUsedAt;
}

// "Sign in again" when the refresh token itself was refused, saying why where
// the provider did; "repair" when only an access token was turned away and a
// renewal may still fix it.
const SIGN_IN_REASONS = {
  refresh_token_expired: 'Login expired · sign in again',
  refresh_token_reused: 'Login renewed by another copy · sign in again',
  refresh_token_invalidated: 'Signed out or signed in elsewhere · sign in again',
  invalid_grant: 'Login expired or renewed elsewhere · sign in again'
};

function authenticationFailureLabel(code, reason) {
  if (code === 'AUTH_EXPIRED') return SIGN_IN_REASONS[reason] || 'Authentication expired (AUTH_EXPIRED)';
  if (code === 'AUTH_REJECTED') return 'Authentication rejected (AUTH_REJECTED)';
  return undefined;
}

class AccountsStore {
  constructor(core, options = {}) {
    this.core = core;
    this.copilot = options.copilot;
    // The Copilot section only appears once Copilot is in use on this machine
    // or an account has been added, so people who do not use it never see it.
    this.copilotDetected = false;
    this.usage = new Map();
    this.activeIds = {};
    this.handoff = undefined;
    this.emitter = new vscode.EventEmitter();
    this.onDidChange = this.emitter.event;
  }

  async accounts(provider) {
    const { listAccounts } = await this.core();
    return listAccounts(provider ? { provider } : {});
  }

  setCopilotDetected(value) {
    const detected = Boolean(value);
    if (detected === this.copilotDetected) return;
    this.copilotDetected = detected;
    this.refresh().catch(() => {});
  }

  async reloadActive(provider, known) {
    if (!switchable(provider)) {
      this.activeIds[provider] = undefined;
      return undefined;
    }
    const { activeCodexAccountId, activeClaudeAccountId } = await this.core();
    const accounts = known || (await this.accounts(provider));
    const resolve = provider === 'claude' ? activeClaudeAccountId : activeCodexAccountId;
    this.activeIds[provider] = await resolve(accounts).catch(() => undefined);
    return this.activeIds[provider];
  }

  // How one provider's usage is read. Copilot's token is borrowed from the
  // editor's GitHub sign-in for each read rather than kept on disk.
  usageReader(providerId, api) {
    if (providerId === 'claude') return api.getClaudeUsage;
    if (providerId === 'copilot') {
      return (accountId, options) => api.getCopilotUsage(accountId, {
        ...options,
        readCopilotAuth: this.copilot ? (id) => this.copilot.readAuth(id) : undefined
      });
    }
    return api.getCodexUsage;
  }

  signedInCheck(providerId, api) {
    if (providerId === 'claude') return api.isClaudeSignedIn;
    if (providerId === 'copilot') return (id) => (this.copilot ? this.copilot.isSignedIn(id) : Promise.resolve(false));
    return api.isSignedIn;
  }

  async reloadUsage(options = {}) {
    const api = await this.core();
    const all = [];

    // A refresh can be scoped to one provider, so refreshing Codex's pool does
    // not also poll every Claude account.
    const providers = options.providerId ? PROVIDERS.filter((p) => p.id === options.providerId) : PROVIDERS;
    for (const provider of providers) {
      const accounts = await this.accounts(provider.id);
      const read = this.usageReader(provider.id, api);
      await Promise.all(
        accounts.map(async (account) => {
          try {
            this.usage.set(account.id, await read(account.id, { renewalSource: 'panel', ...options }));
          } catch (error) {
            this.usage.set(account.id, { error: error.message, windows: [] });
          }
        })
      );
      await this.reloadActive(provider.id, accounts);
      all.push(...accounts);
    }

    this.emitter.fire(await this.viewModel());
    return all;
  }

  // Refresh one account's quota without touching the others. This is the read
  // behind a card's own refresh button - and because a Codex read renews the
  // token, it doubles as "wake this one account up" for a login gone stale.
  async reloadUsageOne(accountId, providerId, options = {}) {
    const read = this.usageReader(providerId, await this.core());
    try {
      this.usage.set(accountId, await read(accountId, { renewalSource: 'panel', ...options }));
    } catch (error) {
      this.usage.set(accountId, { error: error.message, windows: [] });
    }
    await this.reloadActive(providerId);
    this.emitter.fire(await this.viewModel());
    return this.usage.get(accountId);
  }

  async reloadStaleUsage(options = {}) {
    const model = await this.viewModel();
    const stale = model.sections
      .flatMap((section) => section.rows)
      .filter((row) => row.health.id === 'usage-stale');
    await Promise.all(stale.map((row) => this.reloadUsageOne(row.id, row.provider, {
      ...options,
      force: true
    })));
    return stale.map((row) => row.id);
  }

  async markAuthenticationFailure(accountId, failure) {
    const code = failure?.code;
    if (code !== 'AUTH_EXPIRED' && code !== 'AUTH_REJECTED') return false;

    const api = await this.core();
    const persisted = typeof api.recordAuthenticationFailure === 'function'
      ? await api.recordAuthenticationFailure(accountId, failure)
      : undefined;
    const current = persisted || this.usage.get(accountId) || { accountId, windows: [] };
    this.usage.set(accountId, {
      ...current,
      accountId,
      staleReason: failure.message || failure.error,
      authenticationFailure: code,
      authenticationReason: code === 'AUTH_EXPIRED' ? persisted?.authenticationReason : undefined,
      requiresSignIn: code === 'AUTH_EXPIRED',
      requiresRevalidation: code === 'AUTH_REJECTED'
    });
    await this.refresh();
    return true;
  }

  async refresh() {
    this.emitter.fire(await this.viewModel());
  }

  async moveAccount(id, targetId, after) {
    try {
      const api = await this.core();
      await api.moveAccount(id, targetId, { after: after === true });
    } finally {
      await this.refresh();
    }
  }

  // The last handoff, so the panel can offer to reopen or re-copy it. Owned by
  // the extension (it lives in globalState), pushed in here for rendering.
  setHandoff(latest) {
    this.handoff = latest;
    this.refresh().catch(() => {});
  }

  // Everything the panel and the status bar draw, resolved in one place so the
  // two can never disagree about which subscription is in use.
  async viewModel() {
    const api = await this.core();
    const { resumesAt, codexLoginTimeline } = api;

    const sections = [];
    for (const provider of PROVIDERS) {
      const accounts = await this.accounts(provider.id);
      if (provider.id === 'copilot' && accounts.length === 0 && !this.copilotDetected) continue;
      if (this.activeIds[provider.id] === undefined && accounts.length > 0) {
        await this.reloadActive(provider.id, accounts);
      }

      // Read sign-in state from disk rather than inferring it from a quota
      // result: an account that has never been polled has no usage record at
      // all, and treating that as signed in offered "Use this" on an account
      // that could not possibly be switched to.
      const check = this.signedInCheck(provider.id, api);
      const signedIn = new Map(
        await Promise.all(accounts.map(async (item) => [item.id, await check(item.id).catch((error) => {
          if (error.code === 'ACCOUNT_IDENTITY_MISMATCH') this.usage.set(item.id, {
            accountId: item.id, identityMismatch: true, error: error.message, windows: []
          });
          return false;
        })]))
      );

      // When each Codex login was renewed and when its access token lapses.
      // A local file read; nothing is sent.
      const timelines = new Map(provider.id === 'codex' && typeof codexLoginTimeline === 'function'
        ? await Promise.all(accounts.map(async (item) => [item.id, await codexLoginTimeline(item.id).catch(() => undefined)]))
        : []);
      const rows = accounts.map((account) => this.row(account, provider, signedIn, resumesAt, timelines));
      const recommended = recommendAccount(rows);
      const presentedRows = rows.map((row) => ({ ...row, recommended: row.id === recommended?.id }));
      const section = { ...provider, rows: presentedRows, summary: summarizeAccounts(presentedRows) };
      if (provider.id === 'claude') section.retention = await this.claudeRetention();
      sections.push(section);
    }

    return { sections, handoff: this.handoff };
  }

  // Whether Claude Code is set to keep chats. Without the setting it deletes
  // any chat idle for 30 days, which is the one way the agent's own history
  // disappears without anything in Turntrail having touched it.
  async claudeRetention() {
    try {
      const { readClaudeRetention } = await this.core();
      if (typeof readClaudeRetention !== 'function') return undefined;
      const retention = await readClaudeRetention();
      return {
        days: retention.days,
        source: retention.source,
        settingsState: retention.settingsState
      };
    } catch {
      return undefined;
    }
  }

  row(account, provider, signedIn, resumesAt, timelines = new Map()) {
    const usage = this.usage.get(account.id);
    const requiresSignIn = usage?.requiresSignIn === true;
    const requiresRevalidation = usage?.requiresRevalidation === true;
    const identityMismatch = usage?.identityMismatch === true;
    const hasAuthenticationIssue = requiresSignIn || requiresRevalidation || identityMismatch;
    const usageAccessFailure = usage?.usageAccessFailure;
    const hasUsageAccessIssue = Boolean(usageAccessFailure);
    // Limits describe a login. With no saved login (signed out, moved, or its
    // credential deleted) the last reading describes nothing this card can use,
    // so it is not shown, counted in the summary or used for a suggestion.
    const loggedIn = signedIn.get(account.id) === true;
    const showsLimits = loggedIn && !hasAuthenticationIssue && !hasUsageAccessIssue;
    const windows = showsLimits ? (usage?.windows || []) : [];
    const needsActivation = loginNeedsUpdate(
      account,
      this.activeIds[provider.id],
      hasAuthenticationIssue || hasUsageAccessIssue
    );
    const row = {
      id: account.id,
      provider: provider.id,
      switchable: switchable(provider.id),
      label: account.label,
      plan: effectivePlan(account, identityMismatch ? undefined : usage),
      email: identityMismatch ? account.email : usage?.email || account.email,
      active: !identityMismatch && account.id === this.activeIds[provider.id],
      needsActivation,
      signedIn: loggedIn && !hasAuthenticationIssue,
      login: loggedIn && !hasAuthenticationIssue ? timelines.get(account.id) : undefined,
      movedAt: loggedIn ? undefined : account.movedAt,
      requiresSignIn,
      requiresRevalidation,
      identityMismatch,
      authenticationFailure: usage?.authenticationFailure,
      authenticationFailureLabel: authenticationFailureLabel(usage?.authenticationFailure, usage?.authenticationReason),
      usageAccessFailure,
      error: usage?.error === 'not-signed-in' ? undefined : usage?.error,
      limitReached: showsLimits && Boolean(usage?.limitReached),
      credits: showsLimits ? usage?.credits : undefined,
      resetCredits: provider.id === 'codex' && showsLimits ? usage?.resetCredits : undefined,
      remaining: showsLimits ? remainingOf(usage) : undefined,
      resetsAt: nextReset(windows),
      // When a blocked account starts working again, which is not the same as
      // its next reset - see resumesAt() in core.
      resumesAt: resumesAt ? resumesAt(usage) : undefined,
      fetchedAt: usage?.fetchedAt,
      staleReason: usage?.staleReason,
      renewingLogin: usage?.renewingLogin === true,
      loaded: Boolean(usage),
      windows: windows.map((window) => ({
        label: window.label,
        remaining: window.remainingPercent,
        resetsAt: window.resetsAt,
        detail: typeof window.detail === 'string' ? window.detail : undefined
      })),
      additionalLimits: (showsLimits ? (usage?.additionalLimits || []) : []).map((limit) => ({
        id: limit.id,
        label: limit.label,
        description: limit.description,
        limitReached: Boolean(limit.limitReached),
        windows: (limit.windows || []).map((window) => ({
          label: window.label,
          remaining: window.remainingPercent,
          resetsAt: window.resetsAt
        }))
      }))
    };
    return { ...row, health: classifyAccountHealth(row) };
  }

  async recommendation(providerId, options = {}) {
    if (!PROVIDERS.some((provider) => provider.id === providerId)) return undefined;
    if (options.refresh) {
      await this.reloadUsage({ force: true, providerId, signal: options.signal });
    }
    const model = await this.viewModel();
    return model.sections.find((section) => section.id === providerId)?.rows.find((row) => row.recommended);
  }

  // The status bar shows one agent at a time. Codex wins when both are set,
  // because that is the one whose switch is machine-global and easy to forget.
  // The account in use for every agent that has one, each with its limits.
  // The status bar shows one of them, chosen by which agent is being used; it
  // used to take the first here, which was always Codex.
  async summaries() {
    const { resumesAt } = await this.core();
    const result = [];
    for (const provider of PROVIDERS) {
      const accounts = await this.accounts(provider.id);
      const active = accounts.find((account) => account.id === this.activeIds[provider.id]);
      if (!active) continue;
      const usage = this.usage.get(active.id);
      result.push({
        provider: provider.id,
        title: provider.title,
        label: active.label,
        remaining: remainingOf(usage),
        limitReached: Boolean(usage?.limitReached),
        resumesAt: resumesAt(usage)
      });
    }
    return result;
  }
}

function effectivePlan(account, usage) {
  const stored = typeof account?.plan === 'string' ? account.plan.trim() : '';
  const observed = typeof usage?.plan === 'string' ? usage.plan.trim() : '';
  if (!observed) return stored ? planLabel(stored) : undefined;
  if (!stored) return planLabel(observed);

  const observedAt = Date.parse(usage?.fetchedAt || '');
  const storedAt = Date.parse(account?.planUpdatedAt || account?.signedInAt || account?.lastRefreshedAt || '');
  const current = Number.isFinite(storedAt) && Number.isFinite(observedAt) && storedAt > observedAt
    ? stored
    : observed;
  return planLabel(current);
}

function summarizeAccounts(rows) {
  const summary = {
    count: rows.length,
    ready: 0,
    stale: 0,
    signIn: 0,
    blocked: 0,
    moved: 0,
    unknown: 0,
    limits: summarizeLimitFamilies(rows)
  };

  for (const row of rows) {
    const health = row.health?.id;
    if (health === 'healthy' || health === 'low-quota') summary.ready++;
    else if (health === 'usage-stale') summary.stale++;
    else if (health === 'needs-sign-in' || health === 'needs-repair') summary.signIn++;
    else if (health === 'limit-reached' || health === 'subscription-unavailable') summary.blocked++;
    else if (health === 'moved') summary.moved++;
    else summary.unknown++;
  }

  const suggested = rows.find((row) => row.recommended);
  if (suggested) summary.suggested = { label: suggested.label, plan: suggested.plan };
  return summary;
}

function summarizeLimitFamilies(rows) {
  const families = new Map();
  for (const row of rows) {
    const perAccount = new Map();
    for (const window of row.windows || []) {
      const label = String(window.label || 'Limit');
      const key = label.toLowerCase();
      const previous = perAccount.get(key);
      if (!previous || window.remaining < previous.remaining) perAccount.set(key, { label, remaining: window.remaining });
    }

    for (const [key, window] of perAccount) {
      const family = families.get(key) || { label: window.label, eligible: 0, ready: 0, best: undefined };
      family.eligible++;
      const rowReady = row.health?.id === 'healthy' || row.health?.id === 'low-quota';
      if (rowReady && typeof window.remaining === 'number' && window.remaining > 0) {
        family.ready++;
        family.best = family.best === undefined ? window.remaining : Math.max(family.best, window.remaining);
      }
      families.set(key, family);
    }
  }

  const order = new Map([['5h', 1], ['daily', 2], ['weekly', 3], ['monthly', 4]]);
  return [...families.entries()]
    .sort(([left], [right]) => (order.get(left) || 99) - (order.get(right) || 99) || left.localeCompare(right))
    .map(([, family]) => family);
}

class AccountsWebview {
  // `options.maintenance` reports the background maintenance state so the
  // panel can offer the switch itself. The one-time prompt at startup is easy
  // to miss, and a setting nobody can find is as good as no setting.
  constructor(store, options = {}) {
    this.store = store;
    this.options = options;
    this.view = undefined;
    this.refreshedVisibleSession = false;
    store.onDidChange((model) => this.post(model));
  }

  async refresh() {
    this.post(await this.store.viewModel());
  }

  async resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = html(view.webview);

    view.webview.onDidReceiveMessage((message) => {
      // The page says when it is listening. VS Code rebuilds a view's page
      // each time it is shown again, and the state posted below can arrive
      // before the new page's script runs; that message is simply lost and the
      // panel stayed on "Loading subscriptions…". Answering this cannot be.
      if (message?.type === 'ready') {
        this.store.viewModel().then((model) => this.post(model, { force: true })).catch(() => {});
        return;
      }
      if (message?.type === 'move') {
        return this.store.moveAccount(message.id, message.targetId, message.after).catch(() => {
          view.webview.postMessage({ type: 'orderError', message: 'Could not save account order. Try again.' });
        });
      }
      if (message?.type === 'collapse') {
        // The page has already folded the card; this only remembers it.
        return Promise.resolve(this.options.collapsed?.set(message.id, message.collapsed === true)).catch(() => {});
      }
      const commands = {
        switch: 'turntrail.switchAccount',
        signin: 'turntrail.signInAccount',
        recover: 'turntrail.recoverAccountLogin',
        moveLogin: 'turntrail.moveAccountLogin',
        hideCopilot: 'turntrail.hideCopilotSection',
        terminal: 'turntrail.openAccountTerminal',
        raw: 'turntrail.showRawUsage',
        forget: 'turntrail.forgetAccount',
        purge: 'turntrail.forgetAccount',
        rename: 'turntrail.renameAccount',
        add: 'turntrail.addAccount',
        import: 'turntrail.importAccount',
        refresh: 'turntrail.refreshAccountQuota',
        useReset: 'turntrail.useCodexReset',
        repair: 'turntrail.repairAccountLogin',
        toggleMaintenance: 'turntrail.toggleAccountMaintenance',
        runMaintenance: 'turntrail.runAccountMaintenance',
        keepClaudeChats: 'turntrail.keepClaudeChats',
        handoff: 'turntrail.createHandoff',
        openHandoff: 'turntrail.openLatestHandoff',
        copyHandoff: 'turntrail.copyLatestHandoffPrompt'
      };
      const command = commands[message?.type];
      if (!command) return;
      // `confirmed` tells the handler the panel already asked in the card, so
      // it must not raise a dialog of its own.
      vscode.commands.executeCommand(command, {
        accountId: message.id,
        provider: message.provider,
        confirmed: true,
        purge: Boolean(message.purge),
        label: message.label,
        target: message.target,
        mode: message.mode
      });
    });

    // Refresh six-hour-stale cards once per visible period. The store scopes
    // the forced reads to those accounts, so fresh accounts never get polled.
    view.onDidChangeVisibility(() => {
      if (!view.visible) {
        this.refreshedVisibleSession = false;
        return;
      }
      this.refresh().catch(() => {});
      this.refreshStaleOnOpen();
    });
    this.post(await this.store.viewModel());
    this.refreshStaleOnOpen();
  }

  refreshStaleOnOpen() {
    if (!this.view?.visible || this.refreshedVisibleSession) return;
    this.refreshedVisibleSession = true;
    this.store.reloadStaleUsage().catch(() => this.store.refresh());
  }

  post(model, options = {}) {
    if (!this.view || (!this.view.visible && !options.force)) return;
    let maintenance;
    try {
      maintenance = this.options.maintenance?.();
    } catch {
      maintenance = undefined;
    }
    const collapsed = new Set(this.options.collapsed?.get() || []);
    const shown = collapsed.size === 0 ? model : {
      ...model,
      sections: model.sections.map((section) => ({
        ...section,
        rows: section.rows.map((row) => collapsed.has(row.id) ? { ...row, collapsed: true } : row)
      }))
    };
    this.view.webview.postMessage({ type: 'state', model: maintenance ? { ...shown, maintenance } : shown });
  }
}

function remainingOf(usage) {
  const values = (usage?.windows || [])
    .map((window) => window.remainingPercent)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  return values.length > 0 ? Math.min(...values) : undefined;
}

function nextReset(windows) {
  const times = (windows || [])
    .map((window) => Date.parse(window.resetsAt || ''))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined;
}

function planLabel(plan) {
  return String(plan).replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

// Colours come from the editor's own theme tokens, so the panel follows
// whatever theme is active - including the high-contrast ones - instead of
// shipping a palette that only suits the default dark. The two section edges
// are the deliberate exception: they identify the agent, so they must stay
// recognisable rather than blend in.
function html(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root {
    --gap: 10px;
    --radius: 6px;
    --hairline: var(--vscode-panel-border, rgba(128,128,128,0.25));
    --dim: var(--vscode-descriptionForeground);
    /* Claude's own orange, which reads on both grounds, so one value serves
       both themes. Codex has no such colour, so its edge is the theme's
       opposite - white on dark, black on light - and is defined per theme. */
    --edge-claude: #d97757;
    --edge-codex: var(--vscode-foreground);
    --edge-copilot: var(--vscode-charts-purple, #8957e5);
  }
  body.vscode-dark { --edge-codex: #ffffff; }
  body.vscode-light { --edge-codex: #000000; }
  body.vscode-high-contrast { --edge-codex: var(--vscode-contrastBorder, #ffffff); }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: var(--gap) 0 18px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: transparent;
  }
  .agents { display: flex; flex-direction: column; gap: 16px; }
  /* The section box. The edge carries the agent's identity, so it is drawn at
     partial strength rather than full: a solid white rectangle in a dark theme
     outweighs everything inside it. */
  .agent {
    position: relative;
    margin: 0 var(--gap);
    padding: 16px 10px 12px;
    border: 1px solid color-mix(in srgb, var(--edge) 55%, transparent);
    border-radius: 9px;
  }
  .agent[data-provider="codex"] { --edge: var(--edge-codex); }
  .agent[data-provider="claude"] { --edge: var(--edge-claude); }
  .agent[data-provider="copilot"] { --edge: var(--edge-copilot); }
  .agent[data-provider="handoff"] { --edge: var(--vscode-charts-blue, #3794ff); }
  /* Sitting on the border so the rule reads as a titled frame, not a heading
     that happens to be above a box. */
  .agent-name {
    position: absolute; top: -0.65em; left: 12px;
    padding: 0 7px;
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
    color: var(--edge);
    font-size: 0.72em; font-weight: 700;
    letter-spacing: 0.09em; text-transform: uppercase;
  }
  .pool {
    padding: 10px 12px 11px;
    border: 1px solid var(--hairline);
    border-radius: var(--radius);
    background: var(--vscode-editorWidget-background, transparent);
  }
  .pool-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .pool-title { font-weight: 600; }
  .pool-total { font-variant-numeric: tabular-nums; font-weight: 600; font-size: 1.1em; }
  .pool-sub { color: var(--dim); font-size: 0.9em; margin-top: 2px; }
  .summary-status { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 8px; font-size: 0.82em; color: var(--dim); }
  .summary-status .crit { color: var(--vscode-charts-red); }
  .summary-status .warn { color: var(--vscode-charts-yellow); }
  .limit-summary { margin-top: 9px; padding-top: 7px; border-top: 1px solid var(--hairline); }
  .limit-row {
    display: grid; grid-template-columns: minmax(48px, 0.7fr) minmax(76px, 1fr) auto;
    gap: 8px; align-items: baseline; min-height: 19px; font-size: 0.82em;
  }
  .limit-row span { color: var(--dim); }
  .limit-row .limit-best { font-variant-numeric: tabular-nums; text-align: right; }
  .list { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .item {
    padding: 9px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius);
  }
  .item:hover { background: var(--vscode-list-hoverBackground); }
  .item.active { border-color: var(--edge); background: var(--vscode-list-inactiveSelectionBackground); }
  .item.dragging { opacity: 0.5; }
  .item.drop-before { box-shadow: inset 0 2px var(--vscode-focusBorder); }
  .item.drop-after { box-shadow: inset 0 -2px var(--vscode-focusBorder); }
  .drag-handle {
    flex: none; width: 20px; height: 26px; padding: 0; border: 0;
    background: transparent; color: var(--dim); cursor: grab;
    opacity: 0.55; line-height: 1; font-size: 16px;
  }
  .drag-handle:active { cursor: grabbing; }
  .drag-handle:hover, .drag-handle:focus-visible { opacity: 1; }
  .order-error { color: var(--vscode-errorForeground); padding: 0 10px 8px; }
  .head { display: flex; align-items: center; gap: 9px; }
  .avatar {
    flex: none;
    width: 26px; height: 26px;
    border-radius: 50%;
    display: grid; place-items: center;
    font-size: 0.8em; font-weight: 700;
    color: var(--vscode-editor-background, #1e1e1e);
    background: var(--tint);
  }
  .ident { min-width: 0; flex: 1; }
  /* In a narrow panel the badges wrap under the name instead of squeezing it out. */
  .name { display: flex; flex-wrap: wrap; align-items: center; gap: 1px 6px; }
  .name b { max-width: 100%; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pencil {
    flex: none; padding: 1px 4px; line-height: 1; border-radius: 3px;
    border: none; background: transparent; color: var(--dim);
    cursor: pointer; opacity: 0; transition: opacity 120ms ease;
  }
  .item:hover .pencil, .pencil:focus-visible { opacity: 1; }
  .pencil:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, transparent); }
  .card-refresh {
    flex: none; padding: 1px 5px; line-height: 1; border-radius: 4px; font-size: 0.95em;
    border: none; background: transparent; color: var(--dim);
    cursor: pointer; opacity: 1;
  }
  .card-refresh:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, transparent); }
  /* A folded card is one line. */
  .fold {
    flex: none; width: 20px; height: 20px; padding: 0; border: none; border-radius: 4px;
    display: grid; place-items: center;
    background: transparent; color: var(--dim);
  }
  .fold:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground, transparent); }
  .fold::before {
    content: ''; width: 6px; height: 6px; margin-top: -3px;
    border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
  }
  .fold[aria-expanded="false"]::before { margin: 0 0 0 -3px; transform: rotate(-45deg); }
  .item.collapsed { padding-top: 5px; padding-bottom: 5px; cursor: pointer; }
  .item.collapsed .avatar { width: 20px; height: 20px; font-size: 0.72em; }
  .item.collapsed .drag-handle { height: 20px; }
  .item.collapsed .name { flex-wrap: nowrap; }
  .item.collapsed .health { flex: none; font-size: 0.82em; }
  .rename { display: flex; gap: 6px; align-items: center; }
  .rename input {
    flex: 1; min-width: 0; font-family: inherit; font-size: 0.95em; padding: 3px 7px; border-radius: 4px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-focusBorder);
  }
  .pool-refresh {
    margin-left: auto; padding: 2px 8px; border-radius: 4px; font-size: 0.8em;
    border: 1px solid var(--hairline); background: transparent; color: var(--dim); cursor: pointer;
  }
  .pool-refresh:hover { color: var(--vscode-foreground); background: var(--vscode-list-hoverBackground); }
  .pool-foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; color: var(--dim); font-size: 0.82em; }
  .plan {
    flex: none;
    font-size: 0.75em; letter-spacing: 0.02em;
    padding: 1px 6px; border-radius: 999px;
    border: 1px solid var(--hairline); color: var(--dim);
  }
  .email { color: var(--dim); font-size: 0.85em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pct { flex: none; font-variant-numeric: tabular-nums; font-weight: 600; }
  .pct.warn { color: var(--vscode-charts-yellow); }
  .pct.crit { color: var(--vscode-charts-red); }
  /* The track must not carry opacity: it applies to the fill inside too, which
     washed every bar out to 35%. Dim the track's own colour instead. */
  .bar {
    position: relative; overflow: hidden;
    height: 5px; margin-top: 8px;
    border-radius: 999px;
    background: var(--vscode-scrollbarSlider-background, rgba(128,128,128,0.25));
  }
  .bar > i {
    position: absolute; inset: 0 auto 0 0;
    border-radius: 999px;
    background: var(--fill);
    transition: width 220ms ease;
  }
  .meta {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-top: 6px; color: var(--dim); font-size: 0.85em;
  }
  .badge { color: var(--vscode-charts-green); font-weight: 600; }
  .badge.crit { color: var(--vscode-charts-red); }
  .recommended {
    color: var(--vscode-charts-green); font-size: 0.72em; font-weight: 600;
    border: 1px solid color-mix(in srgb, var(--vscode-charts-green) 45%, transparent);
    border-radius: 4px; padding: 1px 4px;
  }
  .login { margin-top: 3px; color: var(--dim); font-size: 0.8em; opacity: 0.85; }
  .health { font-weight: 600; }
  .health.warn { color: var(--vscode-charts-yellow); }
  .health.crit { color: var(--vscode-charts-red); }
  .health.ok { color: var(--vscode-charts-green); }
  /* Always visible. Hiding actions until hover is what sent people to the
     command palette in the first place. */
  .actions { display: flex; gap: 4px; margin-top: 8px; flex-wrap: wrap; }
  .confirm {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    margin-top: 8px; padding-top: 8px;
    border-top: 1px solid var(--hairline);
    font-size: 0.85em; color: var(--dim);
  }
  .confirm .danger {
    background: var(--vscode-inputValidation-errorBackground, transparent);
    border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-charts-red));
    color: var(--vscode-foreground);
  }
  [hidden] { display: none !important; }
  button {
    font-family: inherit; font-size: 0.85em;
    padding: 3px 9px; border-radius: 4px; cursor: pointer;
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  .retention { margin: 4px 0 8px; padding: 7px 9px; border-radius: 4px; border: 1px solid var(--vscode-charts-yellow); line-height: 1.45; font-size: 0.9em; }
  .retention-text { margin-bottom: 6px; }
  .retention code { font-size: 0.95em; }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .add {
    margin-top: 8px;
    width: 100%;
    text-align: center; padding: 7px;
    border: 1px dashed color-mix(in srgb, var(--edge) 45%, transparent);
    background: transparent; color: var(--dim);
  }
  .add:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
  .adopt {
    border-style: solid;
    border-color: color-mix(in srgb, var(--edge) 35%, transparent);
    color: var(--vscode-foreground);
  }
  .empty { padding: 4px 2px 8px; color: var(--dim); line-height: 1.5; font-size: 0.9em; }
  /* One meter per limit window. A single bar could only ever show the tightest
     one, which hides the fact that a healthy 5h window sits behind an exhausted
     weekly one - or the reverse. */
  .meters { display: flex; flex-direction: column; gap: 7px; margin-top: 9px; }
  .meter-top {
    display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
    margin-bottom: 3px;
  }
  .meter-label { color: var(--dim); font-size: 0.82em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meter-label b { color: var(--vscode-foreground); font-weight: 600; }
  .meter .bar { margin-top: 0; }
  .additional-limits {
    display: flex; flex-direction: column; gap: 9px;
    margin-top: 10px; padding-top: 9px;
    border-top: 1px solid var(--hairline);
  }
  .additional-title { display: flex; flex-direction: column; gap: 2px; }
  .additional-title b { font-size: 0.88em; font-weight: 600; }
  .additional-title span, .additional-status { color: var(--dim); font-size: 0.78em; line-height: 1.35; }
  .additional-limit .meters { margin-top: 6px; }
  .reset-credits {
    display: flex; align-items: center; gap: 8px;
    margin-top: 10px; padding-top: 9px;
    border-top: 1px solid var(--hairline);
  }
  .reset-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  .reset-copy b { font-size: 0.88em; font-weight: 600; }
  .reset-copy span { color: var(--dim); font-size: 0.78em; }
  button:disabled { opacity: 0.55; cursor: default; }
  button:disabled:hover { background: var(--vscode-button-secondaryBackground); }

  /* Handoff */
  .handoff { display: flex; flex-direction: column; gap: 10px; }
  .handoff-lede { color: var(--dim); font-size: 0.88em; line-height: 1.45; }
  .choice { display: flex; flex-direction: column; gap: 4px; }
  .choice-label { color: var(--dim); font-size: 0.78em; letter-spacing: 0.04em; text-transform: uppercase; }
  .segmented { display: flex; gap: 0; }
  .segmented button {
    flex: 1; border-radius: 0; margin: 0;
    border: 1px solid var(--hairline); border-right-width: 0;
    background: transparent; color: var(--dim);
  }
  .segmented button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .segmented button:last-child { border-radius: 0 var(--radius) var(--radius) 0; border-right-width: 1px; }
  .segmented button[aria-pressed="true"] {
    background: color-mix(in srgb, var(--edge) 18%, transparent);
    border-color: color-mix(in srgb, var(--edge) 55%, transparent);
    color: var(--vscode-foreground); font-weight: 600;
  }
  .segmented button:hover { color: var(--vscode-foreground); }
  .go { width: 100%; padding: 7px; }
  .last {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
    padding-top: 9px; border-top: 1px solid var(--hairline);
    color: var(--dim); font-size: 0.85em;
  }
  .last span { flex: 1; min-width: 0; }
  @media (prefers-reduced-motion: reduce) { .bar > i { transition: none; } }
</style>
</head>
<body>
<div id="root"><div class="empty" style="padding-left:12px">Loading subscriptions…</div></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const TINTS = ['--vscode-charts-blue','--vscode-charts-purple','--vscode-charts-green','--vscode-charts-orange','--vscode-charts-red','--vscode-charts-yellow'];

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pct(value) {
  if (typeof value !== 'number' || !isFinite(value)) return '—';
  return (Number.isInteger(value) ? value : value.toFixed(1)) + '%';
}
function tint(id) {
  let hash = 0;
  for (const char of String(id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 'var(' + TINTS[hash % TINTS.length] + ')';
}
// "a subscription" but "an account" - the two agents' nouns differ.
function article(noun) {
  return /^[aeiou]/i.test(noun) ? 'n' : '';
}
function maskEmail(email) {
  if (!email || !email.includes('@')) return email || '';
  const [name, domain] = email.split('@');
  return name.slice(0, 1) + '•••@' + domain;
}
function ago(iso) {
  const at = Date.parse(iso || '');
  if (!isFinite(at)) return 'never';
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + 'm ago';
  const hours = Math.round(minutes / 60);
  return hours < 48 ? hours + 'h ago' : Math.round(hours / 24) + 'd ago';
}
function until(iso) {
  const at = Date.parse(iso || '');
  if (!isFinite(at)) return '';
  const minutes = Math.round((at - Date.now()) / 60000);
  // A reset time already well in the past does not mean "resetting now" — it
  // means the reading predates it. Fresh data always resets in the future, so a
  // past reset time is a stale reading whose percentage no longer holds; say so
  // rather than dressing it up as an imminent reset.
  if (minutes < -2) return 'stale · refresh';
  if (minutes <= 0) return 'resetting now';
  if (minutes < 60) return 'resets in ' + minutes + 'm';
  const hours = Math.round(minutes / 60);
  if (hours < 48) return 'resets in ' + hours + 'h';
  return 'resets in ' + Math.round(hours / 24) + 'd';
}

function expires(iso) {
  const at = Date.parse(iso || '');
  if (!isFinite(at)) return '';
  const minutes = Math.round((at - Date.now()) / 60000);
  if (minutes <= 0) return 'expiry pending refresh';
  if (minutes < 60) return 'expires in ' + minutes + 'm';
  const hours = Math.round(minutes / 60);
  if (hours < 48) return 'expires in ' + hours + 'h';
  return 'expires in ' + Math.round(hours / 24) + 'd';
}
// A date close enough to now to need the hour gets the hour; anything else, the day.
function when(iso) {
  const at = Date.parse(iso || '');
  if (!isFinite(at)) return '';
  const date = new Date(at);
  return Math.abs(at - Date.now()) < 20 * 3600000
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
// One quiet line: when the login was last renewed, when its access token
// lapses, and who renews it next. The refresh token has no published lifetime,
// so the line never claims one; the tooltip says why.
function loginLine(row) {
  const login = row.login;
  if (!login || (!login.renewedAt && !login.expiresAt)) return '';
  const now = Date.now();
  const parts = [];
  if (login.renewedAt) parts.push('Renewed ' + when(login.renewedAt));
  const expiresAt = Date.parse(login.expiresAt || '');
  if (isFinite(expiresAt)) parts.push((expiresAt > now ? 'valid to ' : 'expired ') + when(login.expiresAt));
  if (row.active) parts.push('Codex renews it');
  else if (Date.parse(login.renewsAfter || '') > now) parts.push('Turntrail renews after ' + when(login.renewsAfter));
  else if (isFinite(expiresAt)) parts.push('renewal due');
  const title = 'The access token sets these dates. The refresh token has no published lifetime, and every renewal replaces it, ' +
    'on this machine or any other holding the same login. Turntrail renews an idle login only when no running Codex client may hold it.';
  return '<div class="login" title="' + esc(title) + '">' + esc(parts.join(' · ')) + '</div>';
}
function level(row) {
  if (row.limitReached || (typeof row.remaining === 'number' && row.remaining <= 5)) return 'crit';
  if (typeof row.remaining === 'number' && row.remaining <= 20) return 'warn';
  return 'ok';
}
function fillColor(name) {
  return name === 'crit' ? 'var(--vscode-charts-red)'
    : name === 'warn' ? 'var(--vscode-charts-yellow)'
    : 'var(--vscode-charts-green)';
}

// Bar width: a non-zero remainder must still paint something, or 0.4% and 0%
// look identical.
function barWidth(value) {
  return typeof value === 'number' ? Math.max(value, value > 0 ? 2 : 0) : 0;
}

function levelOf(remaining) {
  if (typeof remaining !== 'number') return 'ok';
  if (remaining <= 5) return 'crit';
  if (remaining <= 20) return 'warn';
  return 'ok';
}

// One labelled meter for one limit window. Each is coloured by its own state,
// not the account's: a weekly allowance at 60% should not be painted red
// because the five-hour window beside it is spent.
function renderMeter(window) {
  const state = levelOf(window.remaining);
  const reset = window.resetsAt ? until(window.resetsAt) : '';
  const detail = window.detail ? ' · ' + esc(window.detail) : '';
  return '<div class="meter">' +
    '<div class="meter-top">' +
      '<span class="meter-label"><b>' + esc(window.label) + '</b>' + detail + (reset ? ' · ' + esc(reset) : '') + '</span>' +
      '<span class="pct ' + (state === 'ok' ? '' : state) + '">' + pct(window.remaining) + '</span>' +
    '</div>' +
    '<div class="bar"><i style="width:' + barWidth(window.remaining) + '%;--fill:' + fillColor(state) + '"></i></div>' +
  '</div>';
}

function renderAdditionalLimit(limit) {
  const meters = (limit.windows || []).map(renderMeter).join('');
  return '<div class="additional-limit">' +
    '<div class="additional-title"><b>' + esc(limit.label) + '</b>' +
      '<span>' + esc(limit.description || 'Separate allowance') + '</span></div>' +
    (limit.limitReached ? '<div class="additional-status">Limit reached</div>' : '') +
    (meters ? '<div class="meters">' + meters + '</div>' : '<div class="additional-status">Quota unavailable</div>') +
  '</div>';
}

function renderResetCredits(row) {
  const reset = row.resetCredits;
  if (!reset || reset.availableCount <= 0) return '';
  const count = reset.availableCount;
  const expiry = reset.nextExpiresAt ? expires(reset.nextExpiresAt) : '';
  return '<div class="reset-credits">' +
    '<span class="reset-copy"><b>' + count + ' banked reset' + (count === 1 ? '' : 's') + '</b>' +
      (expiry ? '<span>' + esc(expiry) + '</span>' : '') + '</span>' +
    '<button data-act="useReset" data-id="' + esc(row.id) + '" data-provider="codex">Use reset</button>' +
  '</div>';
}

// The chevron that folds a card to one line or opens it again.
function foldButton(row) {
  const action = row.collapsed ? 'Expand' : 'Collapse';
  return '<button class="fold" data-fold="' + esc(row.id) + '" aria-expanded="' + !row.collapsed +
    '" title="' + action + '" aria-label="' + action + ' ' + esc(row.label) + '"></button>';
}

// Folded, a card still answers "can I use this one?": what is left, or the
// problem when there is one, which takes the plan's place so the name still
// fits. Healthy and low speak through the percentage.
function renderCollapsedRow(row) {
  const state = level(row);
  const id = esc(row.id);
  const health = row.health || { label: 'Quota unknown', tone: 'neutral' };
  const hasPct = row.signedIn && typeof row.remaining === 'number';
  const quiet = hasPct && ['healthy', 'low-quota', 'limit-reached'].includes(health.id);
  return '<li class="item collapsed' + (row.active ? ' active' : '') + '" data-account="' + id +
    '" data-provider="' + esc(row.provider) + '" title="' + esc(row.label + ' · ' + maskEmail(row.email) + ' · ' + health.label) + '">' +
    '<div class="head">' +
      '<button class="drag-handle" draggable="true" data-drag="' + id + '" title="Reorder account" aria-label="Reorder ' + esc(row.label) + '" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">&#8942;&#8942;</button>' +
      '<span class="avatar" style="--tint:' + tint(row.id) + '">' + esc((row.label || '?').slice(0, 1).toUpperCase()) + '</span>' +
      '<span class="ident"><span class="name"><b>' + esc(row.label) + '</b>' +
        (quiet && row.plan ? '<span class="plan">' + esc(row.plan) + '</span>' : '') + '</span></span>' +
      (quiet ? '' : '<span class="health ' + esc(health.tone) + '">' + esc(health.label) + '</span>') +
      (hasPct ? '<span class="pct ' + (state === 'ok' ? '' : state) + '">' + pct(row.remaining) + '</span>' : '') +
      foldButton(row) +
    '</div>' +
  '</li>';
}

function renderRow(row) {
  if (row.collapsed) return renderCollapsedRow(row);
  const state = level(row);
  const width = barWidth(row.remaining);
  const id = esc(row.id);
  const provider = esc(row.provider);
  const health = row.health || { label: 'Quota unknown', tone: 'neutral' };

  let status;
  if (row.identityMismatch) status = esc(row.error || 'Saved login belongs to another account; recover the original credential from a backup.');
  else if (row.needsActivation) status = 'New sign-in ready';
  else if (row.authenticationFailureLabel) status = esc(row.authenticationFailureLabel);
  else if (row.usageAccessFailure === 'USAGE_PERMISSION_DENIED') {
    status = row.provider === 'copilot'
      ? 'GitHub returned no Copilot usage; this account may have no Copilot plan (USAGE_PERMISSION_DENIED)'
      : 'Claude denied access to subscription usage (USAGE_PERMISSION_DENIED)';
  }
  else if (row.requiresRevalidation) status = row.active ? 'Selected login needs repair' : 'Login needs repair';
  else if (row.movedAt && !row.signedIn) status = 'to another device · ' + when(row.movedAt);
  else if (!row.signedIn) status = row.active ? 'Selected login needs sign-in' : 'Not signed in';
  else if (row.renewingLogin) status = 'Waiting for Claude Code to renew this login';
  else if (row.error) status = esc(row.error);
  // A refresh that failed keeps the last good numbers. Say why they are old,
  // or the card just reads "Usage stale" after every press of refresh.
  else if (row.staleReason) status = 'Not refreshed since ' + esc(when(row.fetchedAt)) + ': ' + esc(row.staleReason);
  // "Limit reached" on its own leaves the one question that matters
  // unanswered. The resume time is the whole reason to look at the card; the
  // health label already says the limit was reached.
  else if (row.limitReached) status = row.resumesAt ? until(row.resumesAt) : '';
  else if (!row.loaded) status = 'Quota not read';
  else if (typeof row.remaining !== 'number') status = 'Quota unavailable';
  // The meters already carry each window's reset, so repeating the soonest here
  // would just be the same fact twice.
  else status = (row.windows || []).length > 0 ? '' : until(row.resetsAt);

  const credits = row.credits && row.credits.hasCredits
    ? (row.credits.unlimited ? ' · unlimited credits' : ' · ' + row.credits.balance + ' credits')
    : '';

  // Every window gets its own meter. With nothing to meter - not signed in, or
  // never polled - fall back to one flat bar so the card keeps its shape.
  const meters = (row.windows || []).length > 0
    ? '<div class="meters">' + row.windows.map(renderMeter).join('') + '</div>'
    : '<div class="bar"><i style="width:' + width + '%;--fill:' + fillColor(state) + '"></i></div>';
  const additionalLimits = (row.additionalLimits || []).length > 0
    ? '<div class="additional-limits">' + row.additionalLimits.map(renderAdditionalLimit).join('') + '</div>'
    : '';
  const resetCredits = renderResetCredits(row);
  const authenticationFailure = row.requiresSignIn || row.requiresRevalidation;
  const usageAccessFailure = Boolean(row.usageAccessFailure);
  // Copilot cards have no switch, terminal, backup or stored credential: the
  // editor's GitHub sign-in owns that login.
  const canSwitch = row.switchable !== false;
  // Only a renewable Codex login moves, and never the one Codex is using here.
  const canMove = row.provider === 'codex' && row.signedIn && !row.active && Boolean(row.login);

  const act = (action, text, cls) =>
    '<button class="' + (cls || '') + '" data-act="' + action + '" data-id="' + id +
    '" data-provider="' + provider + '">' + text + '</button>';

  return '<li class="item' + (row.active ? ' active' : '') + '" data-account="' + id + '" data-provider="' + provider + '">' +
    '<div class="head">' +
      '<button class="drag-handle" draggable="true" data-drag="' + id + '" title="Reorder account" aria-label="Reorder ' + esc(row.label) + '" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">&#8942;&#8942;</button>' +
      '<span class="avatar" style="--tint:' + tint(row.id) + '">' + esc((row.label || '?').slice(0, 1).toUpperCase()) + '</span>' +
      '<span class="ident">' +
        '<span class="name" data-name="' + id + '"><b>' + esc(row.label) + '</b>' +
          (row.plan ? '<span class="plan">' + esc(row.plan) + '</span>' : '') +
          (row.recommended ? '<span class="recommended">Suggested</span>' : '') +
          '<button class="pencil" data-rename="' + id + '" title="Rename" aria-label="Rename account">✎</button>' +
        '</span>' +
        '<span class="rename" data-editor="' + id + '" data-provider="' + provider + '" hidden>' +
          '<input type="text" value="' + esc(row.label) + '" aria-label="Account name">' +
          '<button data-save="' + id + '">Save</button>' +
          '<button data-discard="' + id + '">Cancel</button>' +
        '</span>' +
        '<span class="email">' + esc(maskEmail(row.email)) + '</span>' +
      '</span>' +
      '<span class="pct ' + (state === 'ok' ? '' : state) + '">' +
        (row.signedIn && typeof row.remaining === 'number' ? pct(row.remaining) : '—') +
      '</span>' +
      (row.signedIn
        ? '<button class="card-refresh" data-act="refresh" data-id="' + id + '" data-provider="' + provider +
            '" title="Refresh this account’s usage" aria-label="Refresh this account’s usage">↻</button>'
        : '') +
      foldButton(row) +
    '</div>' +
    meters +
    additionalLimits +
    resetCredits +
    '<div class="meta"><span><b class="health ' + esc(health.tone) + '">' + esc(health.label) + '</b>' +
      (status && status !== health.label ? ' &middot; ' + status : '') + esc(credits) + '</span>' +
      (row.active ? '<span class="badge' + (state === 'crit' ? ' crit' : '') + '">' +
        (row.signedIn && !row.needsActivation ? 'In use' : 'Selected') + '</span>' : '') +
    '</div>' +
    loginLine(row) +
    '<div class="actions">' +
      // A rejected access token may only need renewing; a refused refresh
      // token needs a new sign-in.
      (row.identityMismatch ? act('signin', 'Sign in again', 'primary') : row.requiresRevalidation && !row.requiresSignIn
        ? act('repair', 'Repair login', 'primary')
        : authenticationFailure
        ? act('signin', 'Sign in again', 'primary')
        : (usageAccessFailure || !canSwitch
            ? ''
            : row.needsActivation
            ? act('switch', 'Update ' + (row.provider === 'claude' ? 'Claude' : 'Codex') + ' login', 'primary')
            : (row.active || !row.signedIn ? '' : act('switch', 'Use this', 'primary')))) +
      (row.identityMismatch || authenticationFailure || row.signedIn ? ''
        : act('signin', row.movedAt ? 'Sign in again' : 'Sign in', 'primary')) +
      // A moved login's backups are the login the other device now renews.
      (canSwitch && !row.movedAt && (row.identityMismatch || authenticationFailure || !row.signedIn) ? act('recover', 'Recover from backup') : '') +
      (canSwitch && row.signedIn ? act('terminal', 'Terminal') : '') +
      (row.signedIn ? act('raw', 'Raw Response') : '') +
      (canMove ? '<button data-ask="move-' + id + '" title="Move this login to another device">Move</button>' : '') +
      '<button data-ask="' + id + '">Remove</button>' +
    '</div>' +
    (canMove
      ? '<div class="confirm" id="confirm-move-' + id + '" hidden>' +
          '<span>Move this login to another device? Turntrail saves its auth.json for you to copy, then stops using it here.</span>' +
          act('moveLogin', 'Save auth.json…', 'primary') +
          '<button data-cancel="move-' + id + '">Cancel</button>' +
        '</div>'
      : '') +
    '<div class="confirm" id="confirm-' + id + '" hidden>' +
      '<span>Remove this account?</span>' +
      act('forget', 'Forget') +
      (canSwitch ? act('purge', 'Delete credentials', 'danger') : '') +
      '<button data-cancel="' + id + '">Cancel</button>' +
    '</div>' +
  '</li>';
}

function renderSection(section) {
  const summary = section.summary;
  const provider = esc(section.id);
  const noun = esc(section.noun);

  const body = section.rows.length === 0
    ? '<div class="empty">No ' + esc(section.title) + ' ' + noun + 's yet. ' +
        (section.id === 'copilot'
          ? 'A GitHub login that can read Copilot usage is on this machine. Turntrail borrows it for each read and stores no GitHub token.</div>' +
            '<button class="add adopt" data-act="import" data-provider="' + provider + '">' +
              'Show Copilot usage</button>' +
            '<button class="add" data-act="hideCopilot" data-provider="' + provider + '">Hide</button>'
          : 'Existing logins are never picked up on their own — adopt the one on this machine, or sign in to another.</div>' +
            '<button class="add adopt" data-act="import" data-provider="' + provider + '">' +
              'Use the ' + esc(section.title) + ' login on this machine</button>')
    : '<div class="pool">' +
        '<div class="pool-top"><span class="pool-title">Account readiness</span>' +
          '<span class="pool-total">' + summary.ready + '/' + summary.count + ' ready</span></div>' +
        '<div class="pool-sub">' + summary.count + ' connected ' + noun + (summary.count === 1 ? '' : 's') + '</div>' +
        renderReadiness(summary) +
        renderLimitSummary(summary.limits) +
        '<div class="pool-foot"><span>' + renderSuggested(summary.suggested) + '</span>' +
          '<button class="pool-refresh" data-act="refresh" data-provider="' + provider + '">Refresh now</button></div>' +
      '</div>' +
      '<ul class="list">' + section.rows.map(renderRow).join('') + '</ul>';

  return '<section class="agent" data-provider="' + provider + '">' +
    '<span class="agent-name">' + esc(section.title) + '</span>' +
    renderRetention(section.retention) +
    body +
    // An empty Copilot section already offers every way in, so it stays short.
    (section.id === 'copilot' && section.rows.length === 0 ? '' :
      '<button class="add" data-act="add" data-provider="' + provider + '">+ ' +
        (section.rows.length === 0 ? 'Sign in to a' + article(noun) : 'Add another') + ' ' + noun + '</button>') +
  '</section>';
}

// Shown only when Claude Code would delete chats after its 30-day default. The
// card says exactly what the button changes, so the click is the confirmation.
function renderRetention(retention) {
  if (!retention || retention.source !== 'default' || retention.settingsState === 'unreadable') return '';
  return '<div class="retention">' +
    '<div class="retention-text"><b>Claude Code deletes chats idle for ' + esc(String(retention.days)) + ' days.</b> ' +
      'No <code>cleanupPeriodDays</code> is set, so older chats are being removed. ' +
      'Keeping them adds <code>"cleanupPeriodDays": 3650</code> to <code>~/.claude/settings.json</code>, ' +
      'leaves your other settings as they are, and saves a backup first.</div>' +
    '<button class="primary" data-act="keepClaudeChats">Keep chats for 10 years</button>' +
  '</div>';
}

function renderReadiness(summary) {
  const statuses = [];
  if (summary.signIn) statuses.push('<span class="crit">' + summary.signIn + ' sign-in required</span>');
  if (summary.stale) statuses.push('<span class="warn">' + summary.stale + ' stale</span>');
  if (summary.blocked) statuses.push('<span class="crit">' + summary.blocked + ' blocked</span>');
  if (summary.moved) statuses.push('<span>' + summary.moved + ' moved</span>');
  if (summary.unknown) statuses.push('<span>' + summary.unknown + ' unknown</span>');
  if (statuses.length === 0) statuses.push('<span>All connected accounts are ready</span>');
  return '<div class="summary-status">' + statuses.join('') + '</div>';
}

function renderLimitSummary(limits) {
  if (!limits?.length) return '';
  return '<div class="limit-summary">' + limits.map((limit) =>
    '<div class="limit-row"><b>' + esc(limit.label) + '</b>' +
      '<span>' + limit.ready + '/' + limit.eligible + ' ready</span>' +
      '<span class="limit-best">' + (limit.best === undefined ? 'none ready' : 'best ' + pct(limit.best)) + '</span></div>'
  ).join('') + '</div>';
}

function renderSuggested(suggested) {
  if (!suggested) return 'No account is currently suitable';
  return 'Suggested: ' + esc(suggested.label) + (suggested.plan ? ' · ' + esc(suggested.plan) : '');
}

// Handoff, as a card rather than a command you have to remember. The palette
// entries still work and are unchanged - this is a second door, not a
// replacement.
let handoffTarget = 'claude';
let handoffMode = 'new';

function segmented(name, options, current) {
  return '<div class="segmented">' + options.map((option) =>
    '<button data-choose="' + name + '" data-value="' + option.value + '" aria-pressed="' +
    (option.value === current) + '">' + esc(option.label) + '</button>').join('') + '</div>';
}

function renderHandoff(latest) {
  // You hand off *to* the other agent, so the label names where the context is
  // going, and the source is stated rather than left to be inferred.
  const from = handoffTarget === 'claude' ? 'Codex' : 'Claude Code';
  const to = handoffTarget === 'claude' ? 'Claude Code' : 'Codex';

  // Naming the chat the last handoff was aimed at is the difference between
  // knowing where to paste and hunting through a folder of transcripts for it.
  const last = latest
    ? '<div class="last"><span>Last: to ' + esc(latest.target === 'codex' ? 'Codex' : 'Claude Code') +
        (latest.chat ? ' · ' + esc(latest.chat) : '') +
        ' · ' + esc(ago(latest.createdAt)) +
        (latest.words ? ' · ' + latest.words + ' words' : '') + '</span>' +
        '<button data-act="openHandoff">Open</button>' +
        '<button data-act="copyHandoff">Copy prompt</button></div>'
    : '';

  return '<section class="agent" data-provider="handoff">' +
    '<span class="agent-name">Handoff</span>' +
    '<div class="handoff">' +
      '<div class="handoff-lede">Import the latest <b>' + esc(from) + '</b> session, snapshot the workspace, ' +
        'and copy a prompt to paste into <b>' + esc(to) + '</b>.</div>' +
      '<div class="choice"><span class="choice-label">Hand off to</span>' +
        segmented('target', [{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }], handoffTarget) +
      '</div>' +
      '<div class="choice"><span class="choice-label">Into</span>' +
        segmented('mode', [{ value: 'new', label: 'A new session' }, { value: 'existing', label: 'The open one' }], handoffMode) +
      '</div>' +
      '<button class="primary go" data-act="handoff">Create handoff</button>' +
      last +
    '</div>' +
  '</section>';
}

function render(model) {
  const root = document.getElementById('root');
  if (!model || !model.sections || draggingAccount) return;
  const focusedGrip = document.activeElement?.dataset?.drag;
  const focusedFold = document.activeElement?.dataset?.fold;
  root.innerHTML = '<div class="agents">' +
    model.sections.map(renderSection).join('') +
    renderHandoff(model.handoff) +
    renderMaintenance(model.maintenance) +
    '</div>';
  if (focusedGrip) document.querySelector('[data-drag="' + CSS.escape(focusedGrip) + '"]')?.focus();
  if (focusedFold) document.querySelector('[data-fold="' + CSS.escape(focusedFold) + '"]')?.focus();
}

// Fold or open one card. Drawn at once, then remembered by the extension.
function setCollapsed(id, collapsed) {
  const row = lastModel?.sections.flatMap((section) => section.rows).find((item) => item.id === id);
  if (!row) return;
  row.collapsed = collapsed;
  render(lastModel);
  vscode.setState({ ...(vscode.getState() || {}), model: lastModel });
  vscode.postMessage({ type: 'collapse', id, collapsed });
}

let draggingAccount;

function clearDropMarkers() {
  document.querySelectorAll('.drop-before, .drop-after').forEach((item) => item.classList.remove('drop-before', 'drop-after'));
}

function moveRow(id, targetId, after) {
  const section = lastModel?.sections.find((s) => s.rows.some((row) => row.id === id));
  if (!section || id === targetId || !section.rows.some((row) => row.id === targetId)) return;
  const from = section.rows.findIndex((row) => row.id === id);
  const row = section.rows.splice(from, 1)[0];
  const to = section.rows.findIndex((r) => r.id === targetId) + (after ? 1 : 0);
  section.rows.splice(to, 0, row);
  render(lastModel);
  vscode.postMessage({ type: 'move', id, targetId, after });
}

document.addEventListener('dragstart', (event) => {
  const handle = event.target.closest('[data-drag]');
  if (!handle) { event.preventDefault(); return; }
  const item = handle.closest('[data-account]');
  draggingAccount = { id: item.dataset.account, provider: item.dataset.provider };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', draggingAccount.id);
  event.dataTransfer.setDragImage(item, 20, 20);
  item.classList.add('dragging');
});

document.addEventListener('dragover', (event) => {
  clearDropMarkers();
  const item = event.target.closest('[data-account]');
  if (!draggingAccount || !item || item.dataset.provider !== draggingAccount.provider || item.dataset.account === draggingAccount.id) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const rect = item.getBoundingClientRect();
  item.classList.add(event.clientY > rect.top + rect.height / 2 ? 'drop-after' : 'drop-before');
});

document.addEventListener('drop', (event) => {
  const item = event.target.closest('[data-account]');
  if (!draggingAccount || !item || item.dataset.provider !== draggingAccount.provider) return;
  event.preventDefault();
  const id = draggingAccount.id;
  const targetId = item.dataset.account;
  const rect = item.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  draggingAccount = undefined;
  clearDropMarkers();
  moveRow(id, targetId, after);
});

document.addEventListener('dragend', () => {
  draggingAccount = undefined;
  clearDropMarkers();
  render(lastModel);
});

document.addEventListener('keydown', (event) => {
  const handle = event.target.closest('[data-drag]');
  if (!handle || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  const item = handle.closest('[data-account]');
  const sibling = event.key === 'ArrowUp' ? item.previousElementSibling : item.nextElementSibling;
  if (!sibling) return;
  moveRow(item.dataset.account, sibling.dataset.account, event.key === 'ArrowDown');
  document.querySelector('[data-drag="' + CSS.escape(item.dataset.account) + '"]')?.focus();
});

// The switch for background credential maintenance. It is offered once at
// startup in a notification that is gone in seconds; this is where it lives.
function renderMaintenance(maintenance) {
  if (!maintenance) return '';
  const on = maintenance.enabled === true;
  const every = maintenance.intervalHours ? 'about every ' + esc(String(maintenance.intervalHours)) + ' hours' : 'periodically';
  return '<section class="agent" data-provider="maintenance">' +
    '<span class="agent-name">Maintenance</span>' +
    '<div class="handoff">' +
      '<div class="handoff-lede">Background maintenance is <b>' + (on ? 'on' : 'off') + '</b>. ' +
        (on
          ? 'Inactive Codex and Claude logins are renewed and usage is checked ' + every + ' while an editor is open.'
          : 'When on, inactive Codex and Claude logins are renewed and usage is checked ' + every + ' while an editor is open. It contacts only the providers.') +
      '</div>' +
      '<div class="last">' +
        '<button class="primary" data-act="toggleMaintenance">' + (on ? 'Turn off' : 'Turn on') + '</button>' +
        '<button data-act="runMaintenance">Run now</button>' +
      '</div>' +
    '</div>' +
  '</section>';
}

// Confirmation for a destructive action happens here, in the card, so acting on
// something in this panel never hands the user off to a dialog or a picker.
// Renaming edits the label in place. The account id, and therefore the
// directory holding its credential, never changes - so a rename cannot
// invalidate a login or require signing in again.
function editing(id, on) {
  const name = document.querySelector('[data-name="' + CSS.escape(id) + '"]');
  const editor = document.querySelector('[data-editor="' + CSS.escape(id) + '"]');
  if (!name || !editor) return;
  name.hidden = on;
  editor.hidden = !on;
  if (on) {
    const input = editor.querySelector('input');
    input.focus();
    input.select();
  }
}

function commitRename(id) {
  const editor = document.querySelector('[data-editor="' + CSS.escape(id) + '"]');
  const label = editor.querySelector('input').value.trim();
  if (!label) { editor.querySelector('input').focus(); return; }
  vscode.postMessage({ type: 'rename', id, provider: editor.dataset.provider, label });
  editing(id, false);
}

document.addEventListener('keydown', (event) => {
  const editor = event.target.closest('[data-editor]');
  if (!editor) return;
  if (event.key === 'Enter') commitRename(editor.dataset.editor);
  if (event.key === 'Escape') editing(editor.dataset.editor, false);
});

document.addEventListener('click', (event) => {
  const fold = event.target.closest('[data-fold]');
  if (fold) { setCollapsed(fold.dataset.fold, fold.getAttribute('aria-expanded') === 'true'); return; }
  // A folded card has nothing else to press, so anywhere but its grip opens it.
  const folded = event.target.closest('.item.collapsed');
  if (folded) {
    if (!event.target.closest('[data-drag]')) setCollapsed(folded.dataset.account, false);
    return;
  }

  const rename = event.target.closest('[data-rename]');
  if (rename) { editing(rename.dataset.rename, true); return; }
  const save = event.target.closest('[data-save]');
  if (save) { commitRename(save.dataset.save); return; }
  const discard = event.target.closest('[data-discard]');
  if (discard) { editing(discard.dataset.discard, false); return; }

  const ask = event.target.closest('[data-ask]');
  if (ask) {
    const panel = document.getElementById('confirm-' + ask.dataset.ask);
    if (panel) panel.hidden = !panel.hidden;
    return;
  }
  const cancel = event.target.closest('[data-cancel]');
  if (cancel) {
    const panel = document.getElementById('confirm-' + cancel.dataset.cancel);
    if (panel) panel.hidden = true;
    return;
  }
  const choose = event.target.closest('[data-choose]');
  if (choose) {
    if (choose.dataset.choose === 'target') handoffTarget = choose.dataset.value;
    else handoffMode = choose.dataset.value;
    // Remember across a panel reload, which happens whenever the view is hidden.
    vscode.setState({ ...(vscode.getState() || {}), handoffTarget, handoffMode });
    if (lastModel) render(lastModel);
    return;
  }

  const button = event.target.closest('[data-act]');
  if (!button) return;
  const act = button.dataset.act;
  vscode.postMessage({
    type: act,
    id: button.dataset.id,
    provider: button.dataset.provider,
    purge: act === 'purge',
    target: handoffTarget,
    mode: handoffMode
  });
});

let lastModel;
window.addEventListener('message', (event) => {
  if (event.data?.type === 'orderError') {
    const error = document.createElement('div');
    error.className = 'order-error';
    error.setAttribute('role', 'alert');
    error.textContent = event.data.message;
    document.getElementById('root').prepend(error);
    return;
  }
  if (event.data?.type === 'state') {
    lastModel = event.data.model;
    render(lastModel);
    // Kept with the page's state, so a view shown again draws at once from
    // what it last showed instead of waiting on a loading line.
    vscode.setState({ ...(vscode.getState() || {}), model: lastModel });
  }
});

const saved = vscode.getState();
if (saved) {
  handoffTarget = saved.handoffTarget || handoffTarget;
  handoffMode = saved.handoffMode || handoffMode;
  if (saved.model && !lastModel) {
    lastModel = saved.model;
    render(lastModel);
  }
}
// Last, once the listener above exists: ask for the current state.
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

module.exports = {
  AccountsStore,
  AccountsWebview,
  PROVIDERS,
  authenticationFailureLabel,
  effectivePlan,
  loginNeedsUpdate,
  summarizeAccounts
};
