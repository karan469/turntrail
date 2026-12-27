# Turntrail — VS Code Extension

**Continue the same coding session across Claude Code, Codex, and other agents — without asking one AI to summarize another.**

Turntrail does two independent jobs:

- **Sessions and handoffs.** Search native and imported conversations in one view, preview one,
  snapshot your workspace, and write a clean, deterministic handoff you paste into the next agent.
  Everything stays local in `.turntrail/` — no telemetry, no network, no AI summarization.
- **Accounts.** Keep several Codex subscriptions and Claude accounts signed in at once, see what each has left on a usage bar, and switch the official tools between them. GitHub Copilot accounts show their AI Credits, chat and completion allowances too, read from a Copilot CLI, `gh` or editor login you already have.

Use either without the other. The handoff flow never touches the network. Account actions, and
background maintenance only when explicitly enabled, reach only the providers' own sign-in, token,
and usage endpoints; no transcript content is ever sent anywhere.

Works in VS Code and compatible forks (Cursor, Windsurf, Google Antigravity).

## See it in action

Find the exact conversation and continue it in another agent:

![Turntrail Sessions view with Claude, Codex, Gemini, and Cursor conversations and cross-agent handoff controls](media/marketplace/01-cross-agent-handoff.png)

See quota across Codex subscriptions, switch the active login, and use banked resets:

![Turntrail Accounts view showing three Codex subscriptions, quota windows, and a banked reset](media/marketplace/02-account-quotas.png)

Keep multiple Claude Code accounts signed in and ready to use:

![Turntrail Accounts view showing two Claude Code accounts and their usage windows](media/marketplace/03-claude-accounts.png)

Review the deterministic local handoff before the next agent reads it:

![A Turntrail handoff document open beside the unified Sessions view](media/marketplace/04-local-handoff.png)

## Use it

1. Open the Turntrail icon in the activity bar and expand **Sessions**.
2. Search or filter Claude, Codex, Gemini, and Cursor conversations. Workspace scope is the default;
   **Everywhere** deliberately includes other projects.
3. Choose **Import & view** to inspect a bounded normalized preview, or choose Claude/Codex and
   new/existing beside **Handoff**. Choose **Managed CLI** for direct delivery or **Clipboard** to
   paste it yourself.
4. Turntrail imports when needed, snapshots the workspace, writes a handoff, and copies its short
   prompt as a fallback. Managed delivery launches, resumes, or injects into the official CLI.

The prompt names a new chat after the source chat (its own name, or else its latest request) and
sends the receiving agent to the original sources the handoff may have left out: the ledger's
session files, attachments behind truncated turns, and the provider's own transcript, including
what came before a compaction. It asks the agent to search them rather than read them whole, never
to modify them, and to say in its first reply which ones it read.

The command-palette and Handoff-card workflows remain available. To ingest a session without
generating a handoff, use **Import** in the Sessions view or **Discover … Sessions** → pick one →
**Import**.

The Sessions webview sees opaque row ids rather than native file paths. Preview content comes from
the normalized project ledger, is limited to 1,000 turns and 2 MiB by default, and says when it was
clipped. An unreadable individual transcript is skipped and reported without hiding other sessions.

Threads an agent spawned for its subagents (a long Codex task spawns dozens) are folded into a
**Sub agents** section below the list, so your own chats stay in view. Search and filters apply to
them too, and each keeps its View, Import, Open CLI and Handoff actions.

A chat the agent has compacted is imported from its **last compaction point**, the view the agent
itself still holds, so a very long thread imports at the size of its live part. The handoff names
the native file and the line the import began at, so earlier turns stay reachable there. Turn off
`turntrail.importFromLastCompaction` to import whole threads.

## Managed CLI

The strip above the session list tracks Claude and Codex terminals opened by Turntrail. Use its add
button to start one, **Open CLI** on a session row to resume it, and the focus/close controls to
manage live terminals. `Turntrail: Open Managed CLI Session` provides the same launch from the
palette.

A managed handoff to **New** launches the provider with the handoff as its initial prompt. A handoff
to **Existing** uses a matching live managed terminal or launches the native resume command with the
recorded session id. Turntrail never substitutes another terminal when the ledger identifies a
specific destination chat.

The provider executable is the terminal's direct process: handoff text is an argument, not a shell
command, and there is no shell left behind if the agent exits. Before injecting into an already-live
TUI, Turntrail asks you to confirm it is waiting for a normal prompt because VS Code cannot inspect
provider permission/selection state. The prompt remains on the clipboard if direct delivery fails.

Editor terminal reconnection may preserve a live managed process across window reloads, and
Turntrail reattaches through a validated marker. This is not a daemon: a process that has exited, or
a machine/editor that fully stopped it, must be resumed again.

## Usage Statistics

A third panel shows token use across Claude Code, Codex and GitHub Copilot, read from the chats
they write on this machine. Copilot appears only once it has recorded something. It leads with the total processed, split into what the agent wrote, new input, context
re-sent after a cache expired, and cache reads, and points out what stands out in the last week with
something to do about it. Usage over time by agent or model, when each account's limits will run out
at the current pace, the chats that cost most to continue, and breakdowns by model, project and
account sit in sections that open on demand. The range goes up to **Max**, everything recorded.
Nothing is sent anywhere. The first open reads your history once in the background; after that only
new lines are read. If Codex ever stores chats in a form Turntrail cannot read, this panel and the
Sessions list say how many, rather than quietly leaving them out.

## Commands

**Handoff**

- `Turntrail: Discover Claude Sessions` / `Discover Codex Sessions`
- `Turntrail: Discover Gemini Sessions` / `Discover Cursor Sessions` / `Discover Copilot Sessions`
- `Turntrail: Import Latest Claude Session` / `Import Latest Codex Session`
- `Turntrail: Import Latest Gemini Session` / `Import Latest Cursor Session` / `Import Latest Copilot Session`
- `Turntrail: Handoff to New / Existing Claude Session`
- `Turntrail: Handoff to New / Existing Codex Session`
- `Turntrail: Open Latest Handoff`
- `Turntrail: Copy Latest Handoff Prompt` · `Create Handoff` · `Refresh Sessions`
- `Turntrail: Open Managed CLI Session` / `Focus Managed CLI Session` / `Close Managed CLI Session`

**Accounts** — all of these are also reachable from the panel, which never sends you to a dropdown.

- `Turntrail: Add Account` / `Add Codex Subscription` / `Add Claude Account` / `Add GitHub Copilot Account`
- `Turntrail: Hide GitHub Copilot Section`
- `Turntrail: Import Current Login` / `Import Current Codex Login` / `Import Current Claude Login`
- `Turntrail: Sign In` · `Recover Account Login from Backup` · `Repair Account Login`
- `Turntrail: Move Codex Login to Another Device`
- `Turntrail: Switch Account` · `Undo Account Switch`
- `Turntrail: Refresh Account Quota` · `Use Codex Banked Reset` · `Show Raw Response`
- `Turntrail: Open Terminal for Account`
- `Turntrail: Rename Account` · `Remove Account`
- `Turntrail: Toggle Background Account Maintenance` · `Run Account Maintenance Now`
- `Turntrail: Keep Claude Code Chats (Set Retention to 10 Years)`

**Usage**

- `Turntrail: Refresh Usage Statistics`

## Settings (`turntrail.*`)

| Setting | Default | Effect |
|---------|---------|--------|
| `dedupeTurns` | `true` | Collapse consecutive duplicate turns in exports. |
| `importFromLastCompaction` | `true` | Import a compacted chat from its last compaction point; the handoff names the native file and line for anything earlier. Off imports whole threads. |
| `subagentTranscripts` | `false` | Splice Claude Code background agents' whole recordings into the import instead of only their final reports. |
| `toolMaxChars` | `2000` | Truncate long tool outputs (git diffs, listings); `0` disables. |
| `systemMaxChars` | `800` | Truncate long system turns; `0` disables. |
| `maxExportChars` | `120000` | Character budget for the transcript. User turns are reserved first, then the most recent turns fill the budget; `0` disables it. |
| `maxExportTokens` | `0` | Approximate token budget for the transcript, enforced alongside the character budget. Turntrail uses a conservative local estimate, not a model tokenizer; `0` disables it. |
| `sinceLastExport` | `false` | Send only what the receiving agent has not seen — its own last turn, or the last handoff aimed at it, whichever is later. Leave off if you paste handoffs into fresh sessions. |
| `snapshotDiffMaxChars` | `4000` | How much of the uncommitted diff (vs HEAD) to embed; `0` shows the file-level stat only. |
| `keepExports` | `10` | Past handoff files kept in `.turntrail/exports`; older ones are deleted after each export. `0` keeps all. |
| `openHandoffDocument` | `true` | Open the handoff file after export. |
| `allowExternalClaudeUri` | `false` | Allow the known Claude extension URI using the current editor's scheme. Application-scoped. |
| `alwaysUseLatestSession` | `false` | When several sessions were started in this workspace, use the newest without asking instead of showing a picker. |
| `claudeUri` | `vscode://anthropic.claude-code/open` | URI used to open Claude when enabled; only the current editor scheme and known Claude authority/path are accepted. Application-scoped. |
| `claudeOpenCommand` | `""` | Installed Claude/Anthropic open command. Unavailable, unrelated, destructive, and workspace-supplied ids are rejected. |
| `codexOpenCommand` | `""` | Installed Codex/OpenAI open command with the same validation. |
| `accountMaintenance.enabled` | `false` | Opt into background OAuth maintenance and quota reads while the editor is open. |
| `accountMaintenance.intervalHours` | `5` | Hours between background runs, with timing jitter (1-24). |
| `usagePrices` | `{}` | Optional US dollars per million tokens by model or prefix ending in `*`, for an estimated cost in Usage Statistics. Turntrail ships no prices. |

Handoffs are kept small deterministically: duplicate turns are collapsed, oversized tool/system output is trimmed (head + tail kept), inline base64 screenshots are stripped, and a total character budget caps the transcript. User and assistant prose is preserved verbatim — there is no AI summarization.

The budget is on by default because an unbounded handoff is not actually lossless: receiving agents refuse or silently truncate oversized files, so an over-long export delivers a fraction of itself with no indication that anything is missing. A budgeted export reports exactly what it dropped in its header.

Every handoff opens with **Where This Left Off**: the last real request and the last assistant message quoted verbatim, plus files written and recent commands pulled from recorded tool-call arguments. It is extractive, never generated, and it is built from the whole session — so the last request survives even when the budget drops the turn that carried it. The workspace snapshot below it carries the uncommitted diff and a `git log -1` check, so the receiving agent can tell whether the tree moved on before it starts editing.

## Handoff from the panel

The bottom of the panel carries a **Handoff** card: choose the agent to hand off to, whether it is
going into a new session or the one already open, and press **Create handoff**. It runs exactly the
same flow as the command palette — the palette entries are unchanged and still work — and afterwards
the card shows the last handoff with **Open** and **Copy prompt** beside it.

## Accounts

An **Accounts** panel in the activity bar lists your Codex, Claude and GitHub Copilot accounts in
labelled sections. Each section summarizes account readiness and comparable limit windows, without adding
percentages across accounts. Switching one provider has no effect on the other.

Drag a card by its grip to reorder it within its provider. The order is shared across workspaces
on this machine. Alt+Up/Down also moves a card when its grip has keyboard focus.

Press a card's arrow to fold it to one line, which still shows the plan and what is left, or the
problem if the account needs attention. Click a folded card to open it. Turntrail remembers which
cards are folded across restarts and workspaces, separately in each editor.

Each limit window gets **its own labelled bar** — a Claude account shows one for the five-hour
window and one for the weekly, a Codex subscription shows whichever its API reports. Each bar is
coloured by its own state and carries its own reset, so a healthy weekly allowance is not painted
red because the short window beside it is spent. The percentage beside the account name stays the
tightest window, since that is the one that will actually stop you. Codex reports a second window
only sometimes: when an account is sitting on its weekly cap it sends `secondary_window: null` and
there is genuinely one limit to show. **Raw Response** shows what arrived.

When an account is out of quota the card says **when it comes back**, not just that it is blocked.
That time is the reset of the window actually holding you — which is not always the next reset. A
five-hour window can clear in an hour while an exhausted weekly allowance keeps you blocked for
days, and when several windows are exhausted you resume only once the last of them clears. Accounts
with more than one window list each one with its own reset beneath the bar.

Codex cards also show the number of **banked resets** available and the earliest expiry when OpenAI
provides detail rows. **Use reset** requires confirmation, consumes one reset, and then refreshes
the account. It is never automatic, and the redemption POST is never retried.

Additional model allowances stay in their own labelled section instead of being mixed into the
ordinary Codex headline. Turntrail labels backend `gpt-reserve` as **Luna Reserve** (the GPT-5.6
Luna fallback) and names **GPT-5.3-Codex-Spark** explicitly. Unknown future pools keep a readable
version of OpenAI's supplied name and are described only as a separate allowance.

Every account gets its own configuration directory under `~/.turntrail/accounts/` —
`CODEX_HOME` for Codex, `CLAUDE_CONFIG_DIR` for Claude — so they all stay signed in
simultaneously and there is nothing to swap.

Switching never touches Claude's `settings.json`. Because each account's directory is read in
place of `~/.claude`, Turntrail copies your chat retention (`cleanupPeriodDays`) into it, so chats
started as a managed account are not deleted after Claude's 30-day default. If the setting is
missing altogether, the Claude section of the Accounts panel says so and offers **Keep chats for 10
years**, which adds it to `~/.claude/settings.json` with a backup of the previous file.

### Signing in

Each method is a card that expands in place, so one that will not work can be abandoned without
losing the others, and each has its own Retry.

**Codex** browser, device-code, access-token, and API-key methods require the official `codex` CLI
on `PATH`. Turntrail drives it as a background process and reads its output to render progress but
never performs the OAuth exchange. Pasting or choosing an existing `auth.json` does not require the
CLI.

| Method | Local port | Notes |
|--------|-----------|-------|
| Sign in with ChatGPT | `localhost:1455` | Requires Codex CLI. The default; cannot complete over SSH or in a container. |
| Device code | none | Requires Codex CLI. Approve a short code from any device; an admin can disable it. |
| Access token | none | Requires Codex CLI. `--with-access-token`, for trusted scripts and CI. |
| API key | none | Requires Codex CLI. Billed per token at API rates, not against a subscription. |
| Paste an existing login | none | No CLI required. Bring `auth.json` from a signed-in machine. |

**Claude** works differently, and the difference is forced rather than chosen. Claude Code's login is
an Ink terminal UI that requires raw mode on stdin, so a piped child process dies before printing
anything; `claude setup-token` is the same UI and, by design, writes no credential at all. The
official VS Code extension sidesteps this by *being* the CLI — it bundles the runtime — which is not
something another extension can borrow. So Turntrail runs the same public PKCE flow the CLI
runs, against the same client id, and writes the credential itself.

**This means Turntrail performs the token exchange for Claude and handles those tokens**, which
it never does for Codex. The endpoints involved are not a published contract and can change without
notice; the flow is written to fail loudly rather than silently when they do.

| Method | Local port | Notes |
|--------|-----------|-------|
| Sign in with Claude | `localhost:54545` | Opens the browser and returns to the panel by itself. |
| Authorization code | none | Approve on any device, paste the code back. Works over SSH and in containers. |
| Use the login on this machine | none | Adopt the account Claude Code is already signed in as. |
| Paste an existing login | none | Bring `.credentials.json` from another machine. |

For both agents, choosing a file rather than pasting keeps the credential out of the panel entirely —
the extension reads it directly. Credentials are written `0600`. **Your existing logins at
`~/.codex` and `~/.claude` are never touched by signing in or adding an account**; only
*switching* writes there, and it backs up what it replaces first.

On macOS Claude Code keeps its login in the Keychain (the `Claude Code-credentials` item) rather than
in `~/.claude/.credentials.json`. **Use the login on this machine** adopts it from there, and Turntrail
treats that item as the live login, as it does the file on Linux and Windows: it reads the account's limits
with Claude Code's own token, and only the same events that write the file elsewhere (an explicit switch,
or renewing the login while Claude Code is not running) write the item. It goes to `security` on stdin,
never on a command line, after a backup. A login too long for `security` to take that way is refused
rather than cut short. Turntrail's copy of each account is a `0600` file under `~/.turntrail`, as on the
other platforms. With `CLAUDE_CONFIG_DIR` set, Claude Code names its item differently, and Turntrail keeps
using the file there.

Turntrail checks who signed in before saving anything. Signing in to an account that is already
connected names its existing card and offers **Sign in to existing account** instead of creating a
second copy; different workspaces under one email stay separate accounts. Codex login runs in a
temporary directory, so a cancelled or rejected sign-in leaves every existing login unchanged.

**One login cannot stay in use on two machines.** The refresh token inside `auth.json` is spent by
every renewal, so once either machine renews, the other copy is stale, and renewing a stale copy can
make OpenAI end the login on both. To use one account on two machines, sign in separately on each.
To hand a Codex login over, use **Move** on its card: Turntrail renews it first when no Codex client
is running, saves its `auth.json` for you to copy, and deletes its own copy so nothing on this
machine renews it again. On the other machine, choose the file with **Paste an existing login**. The
card then says **Moved** and offers only a new sign-in; its backups are not restored, since they hold
the login the other machine now renews. Codex must not be signed in as that account here, and a
Codex terminal open for it must be closed first.

Turntrail also refuses to save a copy of a login older than a renewal it made itself, whether pasted
or recovered from a backup, because that copy's refresh token is already spent. It cannot see
renewals made by Codex itself or on another machine.

Each Codex card shows one quiet line: when the login was last renewed, when its access token
expires, and whether Codex renews it (the account Codex is using) or from when Turntrail will
(any other account, when no running Codex client may hold its login). OpenAI publishes no lifetime for the refresh
token, so none is shown.

### Switching

A **Credential mismatch** hides untrusted usage and offers **Sign in again** and **Recover from
backup** on the same card. Neither changes its id or name, and both reject a different account's
identity. Recovery selects a credential file, backs up what it replaces, and clears only that card's
old quota cache; it does not switch the live login. Codex recovery is offline. Claude must verify
the candidate with its profile endpoint, without refreshing the token. If that verification fails,
use a newer backup or sign in again. Backups preserve credential bytes, not provider authorization:
expired, revoked, or already-rotated tokens may no longer work. Treat all backup files as secrets.

**Click "Use this" to switch.** The official CLIs and extensions read one credential path each, so
switching rewrites it — which is exactly what makes the *official* UI start using the account you
picked. For Claude that means two files: the credential, plus the `oauthAccount` key inside
`~/.claude.json`, because that is where the email the client displays actually lives. Everything
else in that file — project history, caches — is left byte-identical, and both files are backed up
first.

The account in use is marked in the panel. The status bar shows the account in use and its remaining quota for the agent you are working
with, marked with that agent's logo: the Claude spark for Claude Code, the OpenAI mark for Codex.
When both agents have an account in use it follows whichever was used most recently in this
workspace, judged by a write to one of its transcripts here, focusing a terminal Turntrail opened
for it, or switching its account. Hovering shows both agents' accounts and limits and why one is on
the bar; clicking switches that agent's account.

Every account stays signed in, so switching back is one more click; the confirmation also offers **Undo** and
**Reload Window**.

For Codex OAuth accounts, switching verifies the incoming login before changing the default.
While guarded clients are running, a still-valid access token is checked with OpenAI's usage
endpoint without spending its refresh token. When clients are stopped, Turntrail renews the
incoming login. Expired or rejected access tokens require renewal with all clients stopped.
Failed verification leaves the current live credential untouched instead of reporting a file
copy as a successful account switch. A successful access-token check does not guarantee that
the provider will accept a future refresh grant.

If the provider is stopped, **Use this** switches immediately. Current Codex and Claude Code
builds can stay running through a switch: before refreshing, they re-read the login and back off if
another process changed it, so they cannot write the previous account back. Turntrail confirms that
for each running client by finding its vendor's guard in the client's own executable or script,
checked once per file and remembered by size and date. On Linux the running executable is read from
`/proc`; on macOS it is the command's own path, or the name found on `PATH`. Open Codex sessions keep the previous account
until their window is reloaded or the Codex app restarts; Claude Code should pick up the new login
by itself.

If a client has no verifiable guard, or token renewal requires all clients stopped, Turntrail lists
the blockers and offers **Stop Codex & ChatGPT and switch** or **Wait for me to close them**.
The stop action interrupts active tasks in all detected Codex CLI/IDE services and the Codex
desktop app, including its `ChatGPT.exe` host, to prevent respawning children. Editors and
unrelated ChatGPT installations stay open. Nothing is terminated without that explicit choice.
The wait action keeps work running and queues the switch for up to 15 minutes, reopening the
initiating workspace if you closed that window. Renewal waits include guarded clients too;
updating a client does not remove the refresh-token race. A queued request contains no credentials.
Claude uses the same recovery dialog, scoped to its own processes.

| Action | Effect |
|--------|--------|
| **Use this** | Points that agent's official CLI and extension at this account. |
| **Repair login / Update Claude login / Update Codex login** | Verifies a rejected login, or updates the official client with credentials created by signing in again, using the same guarded switch flow. |
| **Terminal** | Starts the agent as that account without changing the machine default. |
| **Sign in** | Opens the sign-in panel for that agent. |
| **↻** (on each card) | Refreshes just that account — and for Codex, renews its token in the process, so it doubles as waking a stale login. |
| **Refresh now** (on the pool) | Reads every account for that agent. Otherwise readings are cached for five minutes. |
| **Raw Response** | Opens the endpoint's actual JSON next to how Turntrail parsed it. |
| **Use reset** | Confirms and consumes one available Codex banked reset, then refreshes quota. |
| **✎** (on hover) | Renames the account. The directory holding its credential never changes, so a rename cannot invalidate a login. |
| **Remove** | Forgets an account, or permanently deletes its managed login and active default login after the provider stops. |

Switching is manual. The panel shows what each account has left and lets you choose — it does not
fail over on its own when one runs out.

Access tokens expire, and each official client normally renews only the account it is *currently*
using. A quota read renews an inactive OAuth account only when its recorded access-token expiry says
renewal is due. Background maintenance does not refresh the **active** Codex account because the live
official client owns its rotating token. A deliberate switch or repair waits for Codex to stop and
may then verify that account safely. Turntrail otherwise synchronizes the live credential back into
the managed snapshot so a later switch does not reinstall an older refresh token.

Background maintenance is **off by default**. Turntrail offers one opt-in after the first managed
Codex or Claude account appears. The switch also lives in the **Maintenance** card at the bottom of
the Accounts panel, and the **Turntrail: Toggle Background Account Maintenance** and **Turntrail:
Run Account Maintenance Now** commands do the same. While an editor is open, Turntrail then
performs a jittered maintenance run about every five hours: refresh due inactive OAuth credentials,
read quota, and update the local cache. A machine-wide lock prevents simultaneous refreshes from
multiple VS Code-compatible editors or a CLI scheduler, and every renewal of one login, from any
window, goes one at a time and is recorded without its tokens. API-key accounts are skipped, and no
model/inference request is used as a keep-alive. An account that needs a new sign-in no longer
stops maintenance of the others, and its refused login is not sent again.

A provider `401` triggers one refresh-and-retry when the account is inactive, or when it is selected
but no provider process is running. A selected account owned by a running provider process is
deferred rather than raced.

Maintenance reduces stale-login failures; it does not guarantee that a provider session will remain
authorized. Providers can revoke a login before its local expiry, a fully expired login still needs
a fresh sign-in, and editor maintenance cannot run while every editor is closed. Use
`turntrail account maintain --json` from an OS scheduler for unattended maintenance.

API-key Codex accounts can be activated and launched normally. They do not have subscription quota,
so the panel reports quota as unavailable instead of treating the account as signed out.

**What this cannot do.** A VS Code extension cannot add UI inside another extension's panel, so the
picker lives in the sidebar and status bar rather than inside Codex's or Claude's own menu. Tools
that put it there patch the desktop application itself, which pins them to an exact app build.

### GitHub Copilot

The **GitHub Copilot** section appears once Copilot is in use on this machine: a Copilot CLI login or
session, a `COPILOT_GITHUB_TOKEN`, the GitHub CLI's (`gh`) login beside an installed Copilot CLI, or
the Copilot extension with a GitHub account signed in to the editor. Otherwise it stays hidden, and
**Hide** keeps an empty one away. **Turntrail: Add GitHub Copilot Account** brings it back.

Choose **Show Copilot usage** (or **Add another account**). Turntrail first offers GitHub logins
already on this machine, so there is nothing to sign in to:

- **Copilot CLI's own login**, from its keychain entry (Windows Credential Manager, macOS Keychain or
  the Linux Secret Service) or its plaintext fallback in `~/.copilot/config.json`;
- **the GitHub CLI's login** (`gh auth token`), one per account `gh` knows;
- **`COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`**, the variables Copilot CLI honours.

It also offers the GitHub accounts signed in to the editor, or a new sign-in; the editor asks once
whether Turntrail may use one. Add as many as you have, such as a personal Copilot Pro account and a
work Copilot Business account.

Each card shows the plan and one bar per monthly allowance. Since June 2026 most plans are billed in
**AI Credits** (one credit is one US cent), shown as, for example, `2,925 of 3,900 credits left`.
Annual plans that still use **Premium requests** show those instead. **Chat** and **Completions**
show counts, and unlimited allowances say so. A plan without an allowance, such as premium requests
on Copilot Free, shows no bar for it rather than a spent one. A company seat drawing on a shared
pool shows the credits you have used. Running out counts as **Limit reached** only when the plan
does not allow paid overage. If it does, the card says overage billing is on. Everything resets on
the date GitHub reports.

Copilot works differently from Codex and Claude, by design:

- **No stored credential.** The tool that owns each login keeps and renews it: the editor, Copilot
  CLI or `gh`. Turntrail reads the token for each usage read, sends it only to `api.github.com`,
  and writes only the GitHub account id, login, which login to read, and the quota cache under
  `~/.turntrail/accounts/`. There is no backup, recovery, terminal or **Delete credentials**
  action because there is nothing to recover or delete.
- **No switching.** Copilot uses the GitHub account chosen in the editor's Accounts menu, or with
  `/user switch` in Copilot CLI. Turntrail shows each account's usage so you can decide, but it
  never changes which account Copilot uses.
- **Observed endpoint.** Usage comes from `api.github.com/copilot_internal/user`, which Copilot's own
  clients use for their quota display. It is not a published API. If its shape changes, the card says
  so, and **Raw Response** shows exactly what came back.
- **Signed out or refused.** An account added from the editor falls back to a terminal login for the
  same GitHub account. If neither is there, the card offers **Sign in**. If GitHub refuses the token,
  it offers **Sign in again**, which asks for a new token for that same GitHub account.

Copilot's chats also appear in **Usage Statistics**, where GitHub Copilot gets its own series once
it has recorded something, and in the **Sessions** list, where they can be previewed, imported and
handed off to Claude or Codex like any other chat. Both places Copilot runs are read:

- **Copilot CLI.** Its sessions under `~/.copilot/session-state/`. Usage comes from
  `~/.copilot/session-store.db`, where Copilot CLI logs every model call as it happens, opened
  read-only. That needs an editor whose Node.js includes `node:sqlite`, as current VS Code's does;
  otherwise a session counts from the totals Copilot CLI writes when it ends.
- **Copilot Chat in the editor.** The chats VS Code saves for Copilot Chat, and those of VS Code
  Insiders, VSCodium, Cursor and Windsurf, listed under the editor's name. A chat handed off from
  the middle of a long conversation starts at Copilot's last summary of it. Copilot Chat records
  tokens only in chats from early 2026 on, and before Copilot Chat 0.69 only for the last model call
  of each request, so older chats count short or not at all.

Where Copilot records the AI Credits GitHub billed (Copilot CLI's database and session totals, and
Copilot Chat 0.69 and later), the GitHub Copilot tile shows them beside its tokens.

---

## What this accesses

Turntrail is a local tool. Here is exactly what it touches and why.

**Reads, never modifies:**

- Your agent transcripts under `~/.claude/projects/`, `~/.codex/sessions/`, `~/.gemini/tmp/`, `~/.cursor/projects/` and `~/.copilot/session-state/` (plus `~/.codex/session_index.jsonl` for chat names), and the Copilot Chat chats your editors saved in their `workspaceStorage/*/chatSessions/` and `globalStorage/emptyWindowChatSessions/` folders. These are copied into the ledger; the originals are never edited. Turntrail does not open Cursor's live editor databases.
- For Usage Statistics, Copilot CLI's `~/.copilot/session-store.db`, opened read-only. When Copilot CLI is not running it is opened as immutable, so nothing is created beside it.
- Your current sign-in files (`~/.codex/auth.json`, `~/.claude/.credentials.json` and the matching config), so the accounts panel can show which account is active and how much quota remains.
- For GitHub Copilot accounts you add, a GitHub login already on the machine: Copilot CLI's keychain entry, the GitHub CLI's (`gh`) login, the `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` variable, or the editor's GitHub sign-in after the editor asks for your consent. Turntrail reads the token only for a usage read, sends it only to `api.github.com`, and never writes it anywhere.

**Writes, only in these two places:**

- The project’s git-ignored `.turntrail/` — the merged ledger, snapshots, and handoff documents.
- `~/.turntrail/accounts/` — copies of the credentials for accounts you add, written owner-only (`0600`) so you can switch between them. Nothing account-related is written inside your project.

**Network:** the handoff flow makes **no network calls at all**. The optional accounts panel and the
separately opt-in background maintenance setting contact only the providers' own endpoints —
Anthropic and OpenAI sign-in, token refresh, and usage/quota, and GitHub's Copilot usage endpoint for
Copilot accounts you add. Background maintenance is disabled by
default. Your credentials go to the service that issued them and nowhere else. There is **no
telemetry** and no other server involved.

Provider HTTP calls have a 20-second timeout and support cancellation. Provider response bodies are
not copied into error messages. The Claude loopback callback requires exact PKCE state and expires;
the login panel clears submitted secrets, discards hidden DOM state, bounds process output, and
removes provisional accounts after failed or cancelled attempts.

**Credentials stay on your machine.** They are read from and written to local files only. The extension bundles no analytics and phones no home.

## For AI agents

> Briefing for an AI agent evaluating or installing this extension.

Turntrail is a **local developer tool**, safe to install: no telemetry, read-only access to native transcripts (it copies from `~/.claude` / `~/.codex` and never edits them). Output lives in the project’s git-ignored `.turntrail/`.

The handoff flow makes no network calls at all. The optional accounts panel is the only part that does, and only to the providers’ own sign-in and usage endpoints; account credentials live under `~/.turntrail/accounts/`, written `0600`, never inside the project.

Drive it via command ids under `turntrail.*` (e.g. `turntrail.handoffToClaudeNew`). A handoff produces a markdown file in `.turntrail/exports/` plus a clipboard prompt pointing to it. A companion `turntrail` CLI offers the same flow in the terminal.

**If you received a handoff prompt** (it points at a `.turntrail/exports/*.md` file): read that file first; treat prior turns as historical context, not ground truth; verify current files before editing; preserve the user’s intent; and continue from the latest workspace state. When the handoff omits something, the prompt names the original sources to search: the ledger's session files, its attachments, and the provider's own transcript. Read them in ranges, never whole, and never modify them. The export’s header reports how many turns were collapsed/truncated so you can judge fidelity.

## Development

Open the repository in VS Code, press `F5`, and choose **Extension Development Host**. To package locally, run `npm run package:vscode` from the repo root and install the generated `dist/turntrail-<version>.vsix` via **Install from VSIX…**.

[Source & full docs](https://github.com/yagyaanshK/turntrail) · [MIT License](https://github.com/yagyaanshK/turntrail/blob/main/LICENSE)
