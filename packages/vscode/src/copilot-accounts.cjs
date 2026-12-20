const vscode = require('vscode');

// GitHub Copilot accounts are the GitHub accounts signed in to this editor.
//
// Turntrail keeps no Copilot credential. The editor's GitHub sign-in owns each
// token and renews it; Turntrail asks for one per usage read, with the user's
// consent, and stores only the GitHub account id and login beside the quota
// cache. Switching which account Copilot itself uses stays with the editor's
// Accounts menu, which is the only thing Copilot reads.

const GITHUB = 'github';

class CopilotAccounts {
  constructor(core, options = {}) {
    this.core = core;
    this.authentication = options.authentication || vscode.authentication;
    this.window = options.window || vscode.window;
    this.silentQueue = Promise.resolve();
    this.interactive = undefined;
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
    const session = await this.silentSession(account);
    return Boolean(session && sameGitHubAccount(session, account));
  }

  // What getCopilotUsage needs: a token borrowed for this one read, and the
  // login it must belong to.
  async readAuth(accountId) {
    const account = await this.registered(accountId);
    if (!account) return undefined;
    const session = await this.silentSession(account);
    if (!session || !sameGitHubAccount(session, account)) return undefined;
    return { accessToken: session.accessToken, login: session.account.label };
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

  // Asks which GitHub account to add: one already signed in to the editor, or
  // a new sign-in. Returns the session, or undefined when the user backs out.
  async chooseSession(knownIds = new Set()) {
    const scopes = await this.scopes();
    const editorAccounts = (await this.editorAccounts()).filter((account) => !knownIds.has(String(account.id)));
    const another = { label: '$(add) Sign in with another GitHub account…', another: true };

    let picked = another;
    if (editorAccounts.length > 0) {
      picked = await this.window.showQuickPick(
        [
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
