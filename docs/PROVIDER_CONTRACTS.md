# Provider Contracts

Turntrail's handoff path is provider-neutral and offline. The optional account panel is different:
it reads provider credential files and usage services, and its Claude sign-in performs an OAuth exchange.

These interfaces are **observed private contracts**, not stable APIs promised to Turntrail. Their URLs,
client identifiers, request formats, credential layouts, and response fields may change when Codex or Claude
changes. The current assumptions are centralized and versioned in
`packages/core/src/accounts/provider-contracts.js`.

## Claude Code's login on macOS

On macOS Claude Code keeps its login in the login Keychain: a generic password whose service is
`Claude Code-credentials` and whose account is the macOS user name, holding the same JSON as
`.credentials.json`, written compactly. It reads the file only when there is no such item. With
`CLAUDE_CONFIG_DIR` set the item has another name, which Turntrail does not guess; it keeps the file there.

Turntrail reaches the item only through `/usr/bin/security`, as Claude Code does:

- `find-generic-password -a <user> -s <service> -w` reads it. `security` prints a printable ASCII value as
  text and any other value as hex; exit code 44 means no item, and any other failure stops the operation,
  because a Keychain that cannot be read must never look like a signed-out one.
- `security -i` takes `add-generic-password -U -a <user> -s <service> -X <hex>` on stdin to write it. A
  line longer than its buffer (somewhere between 4,068 and 4,128 bytes on macOS 26) is cut, not refused, and
  the cut command can still store a truncated value, so writes over 4,000 bytes are refused. Every write is
  read back, and a switch whose write reads back wrong puts the previous login back.

Claude Code keeps MCP server logins (`mcpOAuth`) in the same item, and with many of them the item outgrows
that limit (about 1,950 bytes of JSON); Claude Code then writes it on its command line. Turntrail never puts
a secret on a command line, so before idle maintenance spends a refresh token it checks that the renewed login
will fit. If it will not, the renewal is left to Claude Code, and maintenance reports the login as stale with
that reason. If a write still fails after a renewal, the renewed login is kept in Turntrail's copy of the
account and written back on the next pass.

Deleting the active account's credentials removes the item and, if there is one, a `~/.claude/.credentials.json`
left by an earlier Turntrail switch, which Claude Code would otherwise fall back to. Both are backed up first.

## Failure behavior

Every successful token, profile, credential, and quota boundary is validated before its data is used. A
response that no longer has a recognized shape fails with:

```text
PROVIDER_CONTRACT_CHANGED
```

The error names the provider, operation, and local contract version. It never includes the response body or
credential value. Quota reads keep a previous valid cache as stale data; without a prior reading, the account
panel reports the compatibility error. Unrecognized successful responses are not cached as zero usage.

The pure usage normalizers remain tolerant so captured fixtures can be inspected during maintenance. Network
fetch functions apply the strict boundary check.

## Updating a contract

1. Reproduce the failure without sharing credentials or provider response bodies.
2. Update only the affected entry and validator in `provider-contracts.js`.
3. Increment that provider's observed contract version.
4. Add sanitized synthetic fixtures for the old failure and accepted new shape.
5. Run `npm test`, `npm run lint`, and the extension-host suite.

Do not test refresh flows with live tokens. Both providers rotate refresh tokens, so an exploratory request can
invalidate the login used by an official client. Prefer delegating new sign-in integrations to the provider's
official CLI whenever it exposes a non-interactive flow.

## Candidate: native Codex OAuth

The official open-source Codex client publishes enough implementation detail to reproduce its PKCE
loopback and device-code flows without launching the CLI. This is technically viable and would
remove the binary prerequisite from subscription sign-in. It is not a drop-in refactor: Turntrail
would begin handling Codex authorization codes, access tokens, rotating refresh tokens, callback
state, scopes, and credential serialization itself.

Before implementing it, require synthetic tests for PKCE and state validation, loopback binding and
expiry, single-use code exchange, cancellation, token-response validation, refresh-token rotation,
atomic `auth.json` writes, rollback, and upstream contract drift. Keep the existing auth-file import
as the no-network, CLI-free fallback.
