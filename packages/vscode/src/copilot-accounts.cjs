const vscode = require('vscode');

// GitHub Copilot accounts are GitHub logins that can read Copilot usage: one
// signed in to this editor, or one already on this machine - Copilot CLI's
// own login, the GitHub CLI's (`gh`), or a token variable.
//
// Turntrail keeps no Copilot credential. The editor's GitHub sign-in, or the
// tool that owns a terminal login, keeps and renews each token; Turntrail
// borrows one per usage read and stores only the GitHub account id, login and
// which source to read, beside the quota cache. Switching which account
// Copilot itself uses stays with the editor's Accounts menu and `copilot`'s
// own /user command.

const TERMINAL_TTL_MS = 60 * 1000;
const SOURCE_ORDER = ['copilot-cli', 'gh', 'env'];
const SOURCE_LABELS = {
  'copilot-cli': 'Copilot CLI login',
  gh: 'GitHub CLI (gh) login',
  env: 'token variable'
};

const GITHUB = 'github';

class CopilotAccounts {
  constructor(core, options = {}) {
    this.core = core;
    this.authentication = options.authentication || vscode.authentication;
    this.window = options.window || vscode.window;
    this.silentQueue = Promise.resolve();
    this.interactive = undefined;
    // Reading a terminal login can start a process, so whether one is there
    // is remembered for a minute. Only that it worked is kept, never a token.
    this.terminalSeen = new Map();
  }

  // The editor merges overlapping getSession calls from one extension without
  // regard to the account asked for (and, before 1.99, to silent/interactive),
  // so concurrent reads for two accounts would both receive one account's
  // session. Silent reads therefore run one at a time. A sign-in waits for
  // them to drain, and while it is open - possibly for minutes in a browser -
  // silent reads answer "not signed in" at once rather than queue behind it
  // and stall every panel update.
  getSession(scopes, options) {
    if (options.silent) {
      if (this.interactive) return Promise.resolve(undefined);
      const request = this.silentQueue.then(() =>
        this.interactive ? undefined : this.authentication.getSession(GITHUB, scopes, options)
      );
      this.silentQueue = request.then(ignore, ignore);
      return request;
    }
    const previous = this.interactive || Promise.resolve();
    const request = Promise.all([previous, this.silentQueue]).then(() =>
      this.authentication.getSession(GITHUB, scopes, options)
    );
    const settled = request.then(ignore, ignore);
    this.interactive = settled;
    settled.then(() => {
      if (this.interactive === settled) this.interactive = undefined;
    });
    return request;
  }

  async scopes() {
    const { COPILOT_GITHUB_SCOPES } = await this.core();
    return [...COPILOT_GITHUB_SCOPES];
  }

  async editorAccounts() {
    if (typeof this.authentication.getAccounts !== 'function') return [];
    try {
      return [...(await this.authentication.getAccounts(GITHUB))];
    } catch {
      return [];
    }
  }

  async registered(accountId) {
    const { getAccount } = await this.core();
    const account = await getAccount(accountId);
    if (!account || account.provider !== 'copilot' || !account.githubAccountId) return undefined;
    return account;
  }

  // A session this extension may already use, without prompting. Undefined when
  // the account is signed out of the editor or Turntrail has not been allowed
  // to use it yet.
  async silentSession(account) {
    try {
      return await this.getSession(await this.scopes(), {
        account: githubAccount(account),
        silent: true
      });
    } catch {
      return undefined;
    }
  }

  async isSignedIn(accountId) {
    const account = await this.registered(accountId);
    if (!account) return false;
    if (terminalFirst(account)) {
      const seen = this.terminalSeen.get(account.id);
      if (seen && Date.now() - seen.at < TERMINAL_TTL_MS && seen.ok) return true;
    }
    const session = await this.silentSession(account);
    if (session && sameGitHubAccount(session, account)) return true;
    const seen = this.terminalSeen.get(account.id);
    if (seen && Date.now() - seen.at < TERMINAL_TTL_MS) return seen.ok;
    return Boolean(await this.terminalAuth(account));
  }

  // What getCopilotUsage needs: a token borrowed for this one read, and the
  // login it must belong to. An account added from a terminal login reads
  // that first; one added from the editor falls back to a terminal login of
  // the same GitHub account, so a Copilot CLI user is not asked to sign in to
  // the editor as well.
  async readAuth(accountId) {
    const account = await this.registered(accountId);
    if (!account) return undefined;
    if (terminalFirst(account)) return (await this.terminalAuth(account)) || (await this.editorAuth(account));
    return (await this.editorAuth(account)) || (await this.terminalAuth(account));
  }

  async editorAuth(account) {
    const session = await this.silentSession(account);
    if (!session || !sameGitHubAccount(session, account)) return undefined;
    return { accessToken: session.accessToken, login: session.account.label };
  }

  async terminalAuth(account) {
    let auth;
    try {
      const { readCopilotTerminalAuth } = await this.core();
      if (typeof readCopilotTerminalAuth === 'function') auth = await readCopilotTerminalAuth(account);
    } catch {
      auth = undefined;
    }
    this.terminalSeen.set(account.id, { at: Date.now(), ok: Boolean(auth?.accessToken) });
    if (!auth?.accessToken) return undefined;
    return { accessToken: auth.accessToken, login: account.email || account.label };
  }

  forget(accountId) {
    this.terminalSeen.delete(accountId);
  }

  // Sign a registered account in again. `force` asks GitHub for a new token,
  // which is what a token GitHub has already refused needs.
  async signIn(account, options = {}) {
    const scopes = await this.scopes();
    const session = options.force
      ? await this.getSession(scopes, {
          account: githubAccount(account),
          forceNewSession: { detail: `Sign in to GitHub as ${account.email || account.label} to read its Copilot usage.` }
        })
      : await this.getSession(scopes, {
          account: githubAccount(account),
          createIfNone: true
        });
    if (!session) return undefined;
    if (!sameGitHubAccount(session, account)) {
      throw new Error(
        `GitHub signed in as "${session.account.label}", not "${account.email || account.label}". ` +
          'Switch accounts on github.com in your browser, then try again.'
      );
    }
    return session;
  }

  // Logins already on this machine that GitHub accepts for Copilot usage, one
  // per GitHub account, preferring Copilot CLI's own over gh's over a variable.
  async terminalCandidates(knownIds = new Set()) {
    const { identifyCopilotTerminalLogins } = await this.core();
    if (typeof identifyCopilotTerminalLogins !== 'function') return [];
    const find = () => identifyCopilotTerminalLogins().catch(() => []);
    const found = typeof this.window.withProgress === 'function'
      ? await this.window.withProgress({ location: 15, title: 'Turntrail: looking for GitHub logins on this machine…' }, find)
      : await find();
    const byAccount = new Map();
    for (const entry of [...found].sort((a, b) => SOURCE_ORDER.indexOf(a.kind) - SOURCE_ORDER.indexOf(b.kind))) {
      if (!entry?.ok || !entry.githubAccountId || knownIds.has(String(entry.githubAccountId))) continue;
      if (!byAccount.has(String(entry.githubAccountId))) byAccount.set(String(entry.githubAccountId), entry);
    }
    return [...byAccount.values()];
  }

  // Asks which GitHub account to add: a login already on this machine, one
  // signed in to the editor, or a new sign-in. Returns `{ account: { id,
  // label }, loginSource }` (or an editor session), or undefined when the
  // user backs out.
  async chooseSession(knownIds = new Set()) {
    const scopes = await this.scopes();
    const terminal = await this.terminalCandidates(knownIds);
    const terminalIds = new Set(terminal.map((entry) => String(entry.githubAccountId)));
    const editorAccounts = (await this.editorAccounts())
      .filter((account) => !knownIds.has(String(account.id)) && !terminalIds.has(String(account.id)));
    const another = { label: '$(add) Sign in with another GitHub account…', another: true };

    let picked = another;
    if (editorAccounts.length > 0 || terminal.length > 0) {
      picked = await this.window.showQuickPick(
        [
          ...terminal.map((entry) => ({
            label: `$(terminal) ${entry.login}`,
            description: entry.kind === 'env' ? `${entry.variable} ${SOURCE_LABELS.env}` : SOURCE_LABELS[entry.kind],
            detail: 'Already on this machine; no sign-in needed',
            terminal: entry
          })),
          ...editorAccounts.map((account) => ({
            label: `$(github) ${account.label}`,
            description: 'Signed in to this editor',
            account
          })),
          another
        ],
        {
          title: 'Add a GitHub Copilot account',
          placeHolder: 'Which GitHub account’s Copilot usage should Turntrail show?'
        }
      );
      if (!picked) return undefined;
    }

    if (picked.terminal) {
      return {
        account: { id: String(picked.terminal.githubAccountId), label: picked.terminal.login },
        loginSource: picked.terminal.source
      };
    }
    if (picked.account) {
      return this.getSession(scopes, { account: picked.account, createIfNone: true });
    }
    return this.getSession(scopes, {
      forceNewSession: {
        detail: 'GitHub signs in as whichever account your browser is using. Switch accounts on github.com first to add a different one.'
      },
      clearSessionPreference: true
    });
  }
}

function terminalFirst(account) {
  return Boolean(account?.loginSource) && account.loginSource !== 'editor';
}

function ignore() {
  return undefined;
}

function githubAccount(account) {
  return { id: String(account.githubAccountId), label: account.email || account.label };
}

function sameGitHubAccount(session, account) {
  return String(session?.account?.id) === String(account.githubAccountId);
}

module.exports = { CopilotAccounts, GITHUB };
