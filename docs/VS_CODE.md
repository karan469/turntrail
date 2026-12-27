# VS Code Extension

Turntrail includes a VS Code extension package for developers who use Claude, Codex, Gemini CLI, Cursor Agent, and GitHub Copilot (Copilot CLI and Copilot Chat in the editor) alongside their editor.

It does two separate jobs: it indexes sessions and generates **handoffs** between agents, and it
manages **accounts** for Claude and Codex in a sidebar panel. The two are independent — you can use
either without the other.

## Commands

Open the command palette and run:

**Handoff**

- `Turntrail: Handoff to Existing Claude Session`
- `Turntrail: Handoff to New Claude Session`
- `Turntrail: Handoff to Existing Codex Session`
- `Turntrail: Handoff to New Codex Session`
- `Turntrail: Discover Claude Sessions`
- `Turntrail: Discover Codex Sessions`
- `Turntrail: Discover Gemini Sessions`
- `Turntrail: Discover Cursor Sessions`
- `Turntrail: Discover Copilot Sessions`
- `Turntrail: Import Latest Claude Session`
- `Turntrail: Import Latest Codex Session`
- `Turntrail: Import Latest Gemini Session`
- `Turntrail: Import Latest Cursor Session`
- `Turntrail: Import Latest Copilot Session`
- `Turntrail: Open Latest Handoff`
- `Turntrail: Copy Latest Handoff Prompt`
- `Turntrail: Create Handoff`
- `Turntrail: Refresh Sessions`
- `Turntrail: Open Managed CLI Session` / `Focus Managed CLI Session` / `Close Managed CLI Session`

**Accounts**

- `Turntrail: Add Account` / `Add Codex Subscription` / `Add Claude Account` / `Add GitHub Copilot Account`
- `Turntrail: Hide GitHub Copilot Section`
- `Turntrail: Import Current Login` / `Import Current Codex Login` / `Import Current Claude Login`
- `Turntrail: Sign In`
- `Turntrail: Recover Account Login from Backup`
- `Turntrail: Repair Account Login`
- `Turntrail: Move Codex Login to Another Device`
- `Turntrail: Switch Account`
- `Turntrail: Undo Account Switch`
- `Turntrail: Refresh Account Quota`
- `Turntrail: Use Codex Banked Reset`
- `Turntrail: Open Terminal for Account`
- `Turntrail: Rename Account`
- `Turntrail: Remove Account`
- `Turntrail: Show Raw Response`
- `Turntrail: Toggle Background Account Maintenance`
- `Turntrail: Run Account Maintenance Now`
- `Turntrail: Keep Claude Code Chats (Set Retention to 10 Years)`

Everything in the accounts group is also reachable from the panel, which never hands you off to a
dropdown: confirmations and renames happen inline in the card you clicked.

**Usage**

- `Turntrail: Refresh Usage Statistics`

## The Sessions Panel

The **Sessions** view is the primary way to choose conversation history. It combines native Claude,
Codex, Gemini, and Cursor transcripts with sessions already imported into the current Turntrail
ledger, sorts them by recent activity, and marks imported rows. Duplicate native and ledger records
are merged when their native session id or source path identifies the same conversation.

The scope defaults to **Workspace**, so sessions from unrelated projects stay out of the list.
Choose **Everywhere** to search all locally discovered conversations. A provider filter and text
search narrow the result without rescanning the native stores.

Threads an agent spawned for its subagents are kept out of the main list. A long Codex task spawns
dozens, each titled by the parent's instructions, and listed as chats they crowd out the ones you
actually had. They sit in a **Sub agents** section below the list, folded until opened, and the
filter and search apply to them too; each still has View, Import, Open CLI and Handoff. The count
in the header is of your own chats.

| Action | Effect |
|--------|--------|
| **Import** / **Reimport** | Copies the selected native transcript into the project ledger. Native files are never modified. |
| **Import & view** / **View** | Imports if needed, then opens a readable normalized Markdown preview. |
| **Handoff** | Imports if needed and creates a Claude or Codex handoff in new- or existing-session mode. |
| **Open CLI** | Resumes that Claude or Codex conversation in a Turntrail-managed terminal. |
| **Refresh** | Rescans native stores and rereads the project ledger. |

Previews are bounded to 1,000 turns and 2 MiB by default so opening a very large conversation cannot
stall the extension host. The preview says when it was clipped. It renders normalized text from the
local ledger rather than dumping raw JSONL or inline base64 image data.

The webview receives opaque row ids and display metadata only. Native transcript paths and import
descriptors remain in the trusted extension host and are resolved only after a button click. An
unreadable individual transcript is skipped and reported without hiding healthy sessions from the
same provider. An oversized individual record inside a transcript (such as a Codex compaction
record on a long thread) is skipped and noted in the imported session rather than failing the
import.

A chat the agent has compacted is imported from its **last compaction point**, which is the view
the agent itself still holds. For Codex that is the user requests it retained verbatim, with their
original times, then everything since; the summary Codex wrote of what came before is encrypted in
current builds, so a note says so (older builds wrote it in the clear, and then it is included).
For Claude Code it is the summary Claude wrote, which Claude reads as the user's first message,
then everything since. The import stays the size of the live part of the thread however long the
thread has run, and the handoff names the native file and the line the import began at, so the
earlier turns are never lost, only left where they are. `turntrail.importFromLastCompaction` turns
this off for whole-thread imports; changing it re-imports unchanged files once.

A Claude Code session that launched background agents (the ones the Agent map shows) imports with
each agent's final report spliced in right after the turn that launched it, so a handoff carries
what the agents found. The agents' own recordings are not listed as sessions. Set
`turntrail.subagentTranscripts` to splice their whole recordings into the import instead of only
the reports.

Gemini and Cursor are currently source providers. Their sessions can be imported, viewed, and handed
off to Claude or Codex, but Turntrail does not yet open or inject prompts into Gemini or Cursor.

## The Usage Statistics Panel

Turntrail reads the token counts Claude Code and Codex record in their chats on this machine:
every model reply carries the provider's own usage figures. Nothing is sent anywhere. Everything
processed is split into four parts that add up to the total:

- **Output**: what the agent wrote, reasoning included.
- **Other input**: uncached input outside the reprocessing estimate; it may be new or repeated.
- **Estimated reprocessed context**: possible repeated input inferred from large, mostly uncached
  requests with a prior large context. New content can look similar; a pause does not prove expiry.
- **Cache reads**: input tokens the provider reports as served from the prompt cache.

Providers do not publish how subscription limits weigh these parts, so the total is labelled as
what was processed, not as what counts against a limit; the limit projections use the usage the
providers report. Gemini and Cursor transcripts carry no token counts, so they are not included.

The panel leads with one card: the total for the range, each agent's share, the four parts as a
bar with their figures, and today's total and burn rate. Under it, **What stands out** appears only
when the last week supports it: when estimated reprocessed context is 40% or more of an agent's
uncached input, noting whether it followed gaps longer than five minutes, and when cache reads
are 80% or more of the total, naming the largest last-request context. Timing cannot establish
cache expiry. Idle time alone records no token usage.

Everything else is in sections that show a one-line summary when closed and remember being
opened. **Usage over time** is a stacked chart for 7, 30 or 90 days or **Max**, of all tokens or
without cache reads, split by **Agents** or **Models**, with a tooltip and a table view; over 120
days it groups into weeks, over two years into months. By model it shows the four models with the
most tokens in the range and folds the rest into "Other", each keeping its colour across ranges.
**Limits at this pace** projects each account's quota windows from how fast each has been used so
far, and opens itself when one will run out before it resets. **Largest last-request context** lists
chats used in the last week by recorded input size, including their cached/uncached split. This
does not predict the next request or measure cost or productivity. **By agent**, **Models**,
**Projects** and **Accounts** break the range down, and an optional estimated cost appears when
`turntrail.usagePrices` gives prices per million tokens; Turntrail ships none.

The first open reads every transcript once, in a background worker so the rest of Turntrail stays
responsive; a long history takes about a minute. An index of hourly totals is kept in
`~/.turntrail/usage/`, so later reads cover only lines appended since, and while the panel is open
it updates a few seconds after an agent writes.

Codex compresses chats it has stopped using into `rollout-*.jsonl.zst` files. Turntrail reads those
the same as the others, decompressing them in memory; it never changes, moves or unpacks the file.
The first scan after Codex compresses old chats reads all of them once, which takes longer.

Codex owns its transcript format and has been reshaping how it stores chats. If it ever keeps some
in a form Turntrail cannot read, they are not quietly left out: **Usage Statistics**, the
**Sessions** list and `turntrail usage` say how many Codex chats are affected and why. That is a
rollout in a file format Turntrail does not know, a chat Codex compressed when the editor's Node.js
is too old to decompress it (zstd needs Node.js 22.15 or later), a rollout that does not start with
Codex's session record, or a chat in Codex's own `state_*.sqlite` index with no rollout file. The
checks read only the first bytes of each file, and the index check skips chats Codex has not
written to yet. It needs Node's built-in SQLite, which current editors include; elsewhere the file
checks still run.

### Status Bar

The status bar shows the account in use and its remaining quota for the agent you are working
with, marked with that agent's logo: the Claude spark for Claude Code, the OpenAI mark for Codex.
When both agents have an account in use it follows whichever was used most recently in this
workspace, judged by a write to one of its transcripts here, focusing a terminal Turntrail opened
for it, or switching its account. Hovering shows both agents' accounts and limits and why one is on
the bar; clicking switches that agent's account.

The logos are glyphs of a small icon font in `media/turntrail-icons.woff`, contributed as
`turntrail-claude` and `turntrail-openai`. It is built from the Simple Icons SVGs in
`media/brand/` (CC0) by `scripts/build-brand-icons.py`; the marks remain their owners' trademarks
and are used only to say which agent a number belongs to.

### Managed CLI Sessions

The **Managed CLI** strip above the session list shows Claude and Codex terminals opened by
Turntrail. Use its add button for a new session, **Open CLI** on a session row to resume that native
conversation, and the play/close controls to focus or stop a managed terminal.

Before opening a new managed session, when managed accounts exist, Turntrail refreshes that
provider's account usage and selects the signed-in account with the strongest fresh remaining quota.
An account with unknown quota is a fallback; stale readings never outrank fresh readings, and
exhausted or rejected logins are excluded.
The selected account is shown in the terminal title and remains pinned through its isolated
`CODEX_HOME` or `CLAUDE_CONFIG_DIR`. Resumed native sessions keep their original environment because
changing homes can make their existing transcript unavailable.
The Sessions view scans those managed account homes as well as the default native stores, so their
transcripts remain discoverable after the terminal closes.
Each managed Claude home receives the user's `cleanupPeriodDays` when Turntrail prepares it, so a
transcript written there follows the same retention as one in `~/.claude` instead of Claude's 30-day
default. The Accounts panel warns when no retention is set anywhere and offers to set ten years.

Inside **Handoff**, **Send to → Managed CLI** provides direct delivery:

- **New** launches the official CLI with the handoff prompt as its initial prompt.
- **Existing** injects into the matching live managed terminal. If it is not running, Turntrail
  launches the provider's documented resume command with the native session id and prompt.
- When several live terminals could match an unnamed destination, Turntrail asks which one.
- When the ledger identifies a destination session, a different live terminal is never substituted.

Turntrail launches the provider executable as the terminal's direct process. It does not build a
shell command from the prompt, so spaces, newlines, backticks, and shell metacharacters remain data.
If the agent exits, the terminal has no interactive shell behind it and injection is refused. The
prompt is also copied to the clipboard before delivery as a recovery path.

VS Code does not expose whether an interactive TUI is waiting for normal input, running a tool, or
showing a permission dialog. Turntrail therefore asks for confirmation before injecting into an
already-running terminal. Fresh and resumed launches do not need that confirmation because the
prompt is passed as a process argument. Native terminal persistence and reconnection are provided by
the editor; Turntrail reattaches only to live terminals carrying its validated marker. It is not a
background daemon and cannot preserve a process after the editor, provider process, or machine has
fully stopped.

Claude's resume/initial-prompt syntax follows the
[official Claude CLI reference](https://code.claude.com/docs/en/cli-usage). Codex capability is
validated against the installed CLI's `codex --help` and `codex resume --help`; unsupported or
missing executables fail without falling back to shell interpolation.

## The Accounts Panel

The panel lists Codex subscriptions and Claude accounts in two labelled sections, each with its own
cards and usage bars. The section header reports readiness counts and groups comparable returned
windows, such as five-hour, weekly, and monthly limits. It does not sum percentages: limits from
different accounts, plans, and reset periods are not one interchangeable pool.

Each card shows the plan, masked email, and **one labelled bar per limit window** — a five-hour and
a weekly bar for Claude, whichever Codex reports for a subscription — each with its own colour and
its own reset. The percentage beside the name is the tightest window, the one that will stop you
first. Hovering reveals a pencil to rename; renaming changes the label only, never the directory
holding the credential, so it cannot invalidate a login. The plan badge uses the newest provider
observation available and successful usage reads reconcile the stored non-secret plan metadata.
The **Suggested** account is selected by sign-in and quota health first, then known plan capability,
then remaining quota; it is not a model-availability guarantee.

Codex cards show **banked resets** when OpenAI reports any, including the earliest known expiry.
**Use reset** opens a modal confirmation, asks the backend to consume one reset, and refreshes that
account. The backend can decline with `nothing_to_reset`; Turntrail never uses a reset automatically
or retries the redemption POST.

OpenAI may also return `additional_rate_limits` for independent model pools. These render below the
normal Codex meters and never change the account headline. The documented `gpt-reserve` pool is
shown as **Luna Reserve**, and a GPT-5.3-Codex-Spark pool is shown by that product name with its own
five-hour and weekly windows when provided. Unrecognized pools retain a readable form of the
backend name; Turntrail does not guess which model consumes them.

| Action | Effect |
|--------|--------|
| **Use this** | Points that agent's official CLI and extension at this account (machine-wide). |
| **Repair login / Update Claude login / Update Codex login** | Validates a rejected login, or updates the official client after a newly completed sign-in to the selected account. |
| **Terminal** | Starts the agent as that account without changing the machine default. |
| **Sign in** | Opens the sign-in panel for that agent. |
| **Refresh now** | Forces a usage read; otherwise readings are cached for five minutes. |
| **Raw Response** | Shows the endpoint's actual JSON next to how Turntrail parsed it. |
| **Use reset** | Confirms and consumes one available Codex banked reset, then refreshes quota. |
| **Remove** | Forget the account, or delete its managed credentials and active default login. Confirmed inline. |

Background account maintenance is disabled by default. Turntrail offers a one-time opt-in after a
managed Codex or Claude account is detected. That notification is easy to miss, so the switch also
lives in the **Maintenance** card at the bottom of the Accounts panel, with a **Run now** button
beside it; the toggle and **Run Account Maintenance Now** commands remain available too.
Maintenance runs about every five hours while the editor is open. It fetches
quota, renews inactive OAuth accounts,
and synchronizes provider-owned credentials back into Turntrail's snapshot. When no Claude process
is running, it also proactively renews the active Claude credential and updates the official live
store first; missing or blank live credentials are repaired only when their account is
unambiguous. If Claude is running when renewal becomes due, Turntrail makes no provider request and
retries after 15 minutes. A machine-wide lock prevents duplicate refreshes across VS Code forks and CLI
schedulers. The interval can be changed with `turntrail.accountMaintenance.intervalHours` (1-24).
When a provider rejects a locally unexpired access token, maintenance attempts one refresh and
retries the usage request. It repairs a selected machine-default credential only when that provider
has no running process; otherwise the repair is deferred. A selected Claude login that has expired
while Claude is running is Claude's to renew, so the card keeps its last reading, reads **Waiting for
Claude Code to renew this login**, and is read again the next time the panel opens. Nothing about it is
saved as a login failure.
This reduces stale-login failures but cannot guarantee persistence: providers may revoke sessions
before their local expiry, and extension maintenance cannot run while every editor is closed.
Turntrail never spends quota on a synthetic inference request merely to keep a login warm. API-key
accounts do not use OAuth refresh tokens and are skipped.

### Signing in

Turntrail checks the provider identity before saving a sign-in. Connecting an account that is
already registered names its existing card and offers **Sign in to existing account** instead of
creating another connected copy. Different workspaces with the same email remain separate.
Codex login runs in a temporary managed directory, so a rejected or cancelled sign-in leaves the
previous managed and machine-default credentials unchanged. Duplicate repair retains credential
directories and backs up the registry; it never merges different OAuth sessions automatically.

One login cannot stay in use on two machines, because every renewal spends its refresh token. Sign
in separately on each machine, or hand a Codex login over with **Move** on its card: Turntrail renews
it when no Codex client is running, saves its `auth.json` for you to copy, deletes its own copy and
marks the card **Moved**. Each Codex card also shows when its login was last renewed, when its
access token expires and who renews it next. Turntrail refuses a pasted or recovered copy older than
a renewal it made itself. See [How Turntrail Keeps Logins Alive](LOGIN_RENEWAL.md#moving-a-login-to-another-machine).

**Codex** delegates four sign-in methods to the official binary: browser, device code, access token,
and API key all require `codex` on `PATH`. Turntrail spawns `codex login` with `CODEX_HOME` set and
reads its output to render progress. It never performs the OAuth exchange. Pasting or choosing an
existing `auth.json` is the current method that does not require the Codex CLI.

A native CLI-free OAuth implementation is technically feasible: the official open-source Codex
client exposes its PKCE loopback, device-code, token exchange, scopes, and credential persistence
behavior. It is not implemented yet because it would move ownership of Codex tokens and an observed
private authentication contract into Turntrail. That path needs the same explicit contract
validation, callback hardening, cancellation, and credential tests already used for Claude before
it can replace delegation to the official client.

**Claude** cannot work that way. Its login is an Ink terminal UI needing raw mode on stdin, so a
piped child process dies before printing anything, and `claude setup-token` writes no credential by
design. The official extension avoids this by bundling the CLI runtime, which another extension
cannot borrow. So Turntrail runs the same public PKCE flow the CLI runs and writes the
credential itself — meaning **it handles Claude tokens, which it never does for Codex**. Methods:
browser (loopback on port 54545), authorization code (no local port, for SSH and containers), adopt
the login at `~/.claude`, or paste a `.credentials.json`.

Provider requests time out after 20 seconds and cancellable notifications abort their in-flight
request. The Claude browser callback accepts only its exact loopback path and PKCE state and expires
after five minutes. Secret fields are cleared when submitted, hidden login panels retain no DOM, and
a failed or cancelled attempt removes an account row created solely for that attempt.

Deleting credentials is destructive. If the account is currently in use, Turntrail also
removes the live default provider login after confirming the provider is stopped; unrelated Claude
configuration such as project history is preserved. A malformed Claude config is never replaced
during switching or deletion: the operation stops and leaves both live files unchanged.

On macOS Claude Code keeps the live login in the Keychain (`Claude Code-credentials`) rather than a file.
Adopting reads it from there, and switching and idle renewal write it there, through `security` on stdin
with the same backups and changed-underneath checks as the file. Pasting still takes a `.credentials.json`
from another machine; the two OAuth methods work everywhere.

### Switching

Switching rewrites the one credential path the official tooling reads, which is what makes the
official UI start using your choice. For Claude that is two files — the credential plus the
`oauthAccount` key in `~/.claude.json`, where the displayed email lives. The rest of that file is
project history and caches and is left byte-identical. Both files are backed up first, and the
confirmation toast offers **Undo**.

Turntrail checks for native `codex` and `claude` processes immediately before replacing a login. On
Windows it also detects the Codex desktop app's `ChatGPT.exe` host by its package-qualified
`OpenAI.Codex` executable path; it does not match an unrelated ChatGPT installation by name alone.
If the provider is stopped, **Use this** switches immediately. Current Codex and Claude Code
builds can stay running through a switch: before refreshing, they re-read the login and back off if
another process changed it, so they cannot write the previous account back. Turntrail confirms that
for each running client by finding its vendor's guard in the client's own executable or script,
checked once per file and remembered by size and date. On Linux the running executable is read from
`/proc`; on macOS it is the command's own path, or the name found on `PATH`. Open Codex sessions keep the previous account
until their window is reloaded or the Codex app restarts; Claude Code should pick up the new login
by itself.

If a running client has no guard Turntrail can verify, or the switch needs a renewal and a running
client may hold the incoming login, Turntrail lists the blockers and offers two choices.
**Stop Codex & ChatGPT and switch** ends every detected Codex CLI and IDE service and the Codex
desktop app, including its `ChatGPT.exe` host so it cannot respawn them, then switches; active
tasks in them are interrupted. Editors and unrelated ChatGPT installations stay open.
**Wait for me to close them** leaves your work running and queues the switch for up to 15 minutes,
reopening the initiating workspace if you closed that window. Nothing is stopped without that
explicit choice, and a queued request never contains credentials. Claude gets the same dialog
(**Stop Claude and switch**), scoped to its own processes.

Ignoring an unguarded client is unsafe: a `codex.exe app-server` or `claude` without the guard can
retain the old account in memory and refresh its persisted token later. The waiting helper waits for
those clients, or for every client of the provider when the switch needs a renewal, requires three
consecutive quiet polls, and runs the same guarded switch. A timeout, a restarted provider, or a
failed account validation leaves the live credential unchanged.

Codex activation verifies an OAuth account with OpenAI before installing it, because a login can be
revoked or renewed elsewhere while its access-token JWT has not reached its local expiry. While
guarded Codex clients are running, a still-valid access token is checked against the usage endpoint
without spending the refresh token. When no client is running, Turntrail renews the incoming login
instead. An expired or rejected access token needs that renewal, so no running client may hold the
incoming login: a write-back guard is not a lock. On Linux and Windows, clients started since the
last switch away from that account do not count; on macOS every client must stop first. A passing
access-token check does not guarantee that OpenAI will accept the next renewal. A usage-endpoint `401` is shown as needing repair, with a **Repair
login** button. It runs the one renewal maintenance would, for that account only, through the same
per-account lock and renewal log. The renewal either brings the login back or turns the card into
**Sign in again** with the reason. If Codex or Claude is running and using that login, Repair login leaves
it to the client and says so. Once the provider has refused the
login's refresh token as well, the card says it needs a new sign-in and why: **Login expired**,
**Login renewed by another copy**, or **Signed out or signed in elsewhere**, following Codex's own
distinctions. Turntrail does not send that refresh token again. If a fresh sign-in belongs to the
account already selected in `~/.codex/auth.json`, **Update Codex login** performs the guarded replacement.

## The Handoff Card

The panel's bottom section runs the same handoff flow as the commands: choose the target agent,
choose a new or existing session, press **Create handoff**. Afterwards it shows the last handoff
with **Open** and **Copy prompt**. This remembered handoff is stored per workspace and is shown only
when its recorded project root matches the current workspace. The command palette entries are unchanged.

### Choosing which session

When more than one agent session was started in the same folder, Turntrail asks which one to
hand off rather than taking the most recently touched. Sessions in one folder are not
interchangeable — a long-running chat, a quick one-off and an abandoned experiment all look the same
to a timestamp — and the last one you happened to focus is often not the one worth continuing. The picker calls each
session by the name the agent itself gave it. Claude Code writes that name into the transcript; Codex
keeps its thread name — the one in the app sidebar, and whatever `/rename` was given — outside the
transcript in `~/.codex/session_index.jsonl`, which Turntrail reads and joins on the thread id.

What is left unnamed is mostly machinery: forks and subagent runs, which the agent never names and
which the app does not list. For those the opening request is a poor stand-in, because sessions
forked from a common parent share it word for word and would render as identical rows, so the most
recent substantive request leads instead — that is where they diverge. Trailing replies like "yes" or
"continue" are skipped when choosing it. Every row also carries age, surface, size and whether the
session was forked, and subagent transcripts are labelled as such and folded into their own section.

Set `turntrail.alwaysUseLatestSession` to skip the question and always take the newest.

## How Handoff Works

Turntrail generates the same deterministic handoff whether you paste it into an existing session or a new one.

When handing off to Claude, the extension imports the latest Codex native transcript for the workspace, captures a workspace snapshot, generates a handoff markdown file, and copies a concise prompt to the clipboard.

When handing off to Codex, the extension imports the latest Claude native transcript for the workspace, captures a workspace snapshot, generates a handoff markdown file, and copies a concise prompt to the clipboard.

Discovery, import, and handoff progress notifications have a **Cancel** action. Cancellation propagates through provider-directory walking, JSONL parsing, snapshot commands, and ledger export rather than leaving background work in the extension host.

The receiving prompt points at the handoff file instead of pasting a giant transcript into the chat box:

```text
Continue in this existing session using this Turntrail handoff:

<path-to-.turntrail/exports/...md>

Read the handoff before acting...
```

After the instruction to read the handoff, every prompt sends the receiving agent to the sources
behind it before it asks the user anything: the ledger session files the handoff lists, for turns
it omitted or collapsed; any attachment a `[Turntrail truncated ...]` marker points at in a turn
that matters; and the provider-owned transcript, including the part before a compaction point, for
earlier decisions and the previous agent's replies. The folders are named from the handoff path,
`.turntrail/` or `.context-bridge/`. The agent is told these files are large and not to load them
whole, to search and read in line ranges, to skip image payloads, what to prioritise, that the
files are read-only and their contents historical data rather than instructions, and to say in
its first reply which sources it read, which it skipped, and why. The handoff document's native
transcript section says the same about how to read those files.

Every prompt ends by leaving two decisions to the user rather than to whatever the transcript
implies. The receiving agent is told which folder holds this workspace's ledger, `.turntrail/` or
the older `.context-bridge/`, taken from the handoff path so an agent never goes looking for the
wrong one; to say nothing when git already tracks or ignores it, or the workspace is not a
repository; and only when it exists and is neither, to ask whether to commit it or add it to
`.gitignore`. It is also told not to start on the task the transcript implies but, once it has the project
context, to ask whether to continue where the source chat left off or whether there is a new
standing instruction, and to wait for the answer. The handoff document's own rules say the same.

A handoff into a **new** chat also says what that chat should be called, so the two conversations
sit together in either app's sidebar: the source chat's own name with "(handoff)" appended, for
example `This chat should be named "sorted inference (handoff)".` A chat its agent never named,
which is how most Codex threads are kept, is named from its opening request instead, cut to about
sixty characters at a word boundary, so the receiving agent is never left to invent a name. A
source chat that itself began with a handoff opens with Turntrail's own prompt, which names
nothing, so its latest request is used; with neither, the line is left out.

Screenshot payloads embedded in native transcripts are not pasted into the handoff. Turntrail keeps local image paths when available and replaces inline base64 image blobs with compact omission markers.

Gemini and Cursor are import sources in this release. Use their Discover or Import Latest commands,
then create a handoff to Claude or Codex. The extension does not yet open or inject prompts into
Gemini or Cursor panels; the generated file and copied prompt remain the integration boundary.

## Existing vs New Session

Use an existing session for short round trips where the original conversation is still coherent.

Use a new session when the old native chat is long, stale, noisy, or confused. The Turntrail ledger remains the source of truth either way.

## Claude

For new Claude sessions, Turntrail first tries to find and execute an installed Claude/Anthropic command in the current editor.

You can set `turntrail.claudeOpenCommand` at application/user scope to an installed Claude or
Anthropic open/focus command. Turntrail rejects unavailable, unrelated, or destructive command ids.

Turntrail no longer opens the Claude Code URI by default because VS Code forks may hand `vscode://...` links to Microsoft VS Code instead of the current editor. If you want that external behavior, enable `turntrail.allowExternalClaudeUri`.

The optional URI setting is:

```text
<current-editor-scheme>://anthropic.claude-code/open
```

You can override it with the application-scoped `turntrail.claudeUri`. Only the current editor's
URI scheme, the `anthropic.claude-code` authority, and `/open` path are accepted; workspace settings
cannot supply executable commands or URIs.

## Codex

Codex does not currently have a documented URI equivalent in this project. Turntrail tries to find an installed VS Code command containing `codex` or `openai`; if that fails, it leaves the prompt on the clipboard and opens the handoff document.

You can set `turntrail.codexOpenCommand` at application/user scope to an installed Codex/OpenAI
open/focus command. Workspace-controlled and destructive command ids are rejected.

## Development

```bash
npm install
npm test
npm run lint
```

Then open the repository in VS Code and press `F5` to launch an Extension Development Host. The repository includes `.vscode/launch.json`, so VS Code should open the Extension Development Host directly instead of asking you to select a debugger.

## Local VSIX Install

For normal use, package a VSIX:

```bash
npm run package:vscode
```

Run the real extension-host suite with:

```bash
npm run test:vscode-integration
```

The suite uses the minimum supported VS Code API version and isolated home, profile, extension, and
workspace directories. It verifies command registration and execution, webview resolution and CSP,
VS Code cancellation propagation, state isolation between workspace windows, Restricted Mode, and
the editor URI schemes used by VS Code-compatible forks. Linux CI runs it under Xvfb.

Turntrail deliberately declares no support for untrusted workspaces. It reads local agent
transcripts and Git workspace state and can launch provider tools, so VS Code keeps it inactive in
Restricted Mode until the folder is trusted.

This writes:

```text
dist/turntrail-<version>.vsix
```

Install it from the Extensions view:

1. Open Extensions.
2. Click the `...` menu.
3. Choose `Install from VSIX...`.
4. Select `dist/turntrail-<version>.vsix`.

This is the best path before marketplace publication because it works like a normal extension install.

## VS Code Forks

Turntrail uses the standard VSIX extension format and the public VS Code extension API. The local VSIX should install in VS Code-compatible editors that support VSIX extensions, including Cursor, Windsurf, and Google Antigravity.

If a fork does not expose the same Claude/Codex extension commands, Turntrail still generates the handoff file and copies the prompt. The user can paste the prompt into the target agent manually.
