import fs from 'node:fs/promises';
import path from 'node:path';
import { listAccounts } from './store.js';
import { describeProcesses, inspectClients, listAgentProcesses, matchingAgentProcesses } from './processes.js';

// Whether an account's saved refresh token can be spent while other clients of
// its provider are running.
//
// A refresh token works once. If a running client holds the same login, either
// side's renewal leaves the other with a spent token, and the provider may end
// the login for both. But a client signed in as another account has nothing to
// do with this one, and making it stop would leave every idle account stale for
// as long as an editor is open. So each running client has to be shown not to
// hold this login, and one that cannot be shown to still blocks:
//
// - One whose home is another account's managed directory never had it.
// - One on the default home reads the login there, which now belongs to another
//   account. It may still remember the login it started with, so it must have
//   started after Turntrail put that account there, and this one must not have
//   been there since. Only where Turntrail never switched, and never saw this
//   login in the default home, does the start time not matter. The write-back
//   guard is not enough here: it protects the file, and says nothing about
//   which token a client sends.
// - Any other home, or one that cannot be read, proves nothing.
export async function assertLoginIdle(provider, accountId, homes, options = {}) {
  const running = matchingAgentProcesses(provider, await listAgentProcesses(options));
  if (running.length === 0) return;

  const accounts = await listAccounts({ ...options, provider });
  const own = accounts.find((account) => account.id === accountId);
  const liveId = await homes.activeId(accounts).catch(() => undefined);
  const live = accounts.find((account) => account.id === liveId);
  const context = {
    defaultHome: await realPath(homes.defaultHome),
    otherHomes: new Set(await Promise.all(
      accounts.filter((account) => account.id !== accountId).map((account) => realPath(homes.managedHome(account.id)))
    )),
    liveIsOther: Boolean(live && live.id !== accountId),
    // When this login was last known to be in the default home, and since when
    // the one there now has been.
    lastLive: latest(own?.lastUsedAt, own?.lastSeenActiveAt),
    replacedAt: latest(live?.lastUsedAt)
  };

  const clients = await inspectClients(provider, running, options);
  const holders = [];
  for (const item of running) {
    if (!(await cannotHold(clients.get(item.pid), context))) holders.push(item);
  }
  if (holders.length === 0) return;

  const label = provider === 'claude' ? 'Claude' : 'Codex';
  // Restarting only helps where a client's start time can be read.
  const them = holders.length === 1 ? 'it' : 'them';
  const advice = (options.platform || process.platform) === 'darwin'
    ? `Close ${them}, and any editor hosting ${them}, then retry. `
    : `Restart or close ${them} (reload the window for an editor), then retry. `;
  const error = new Error(
    `${label} is still running: ${describeProcesses(holders)}, and may hold this account's login. ` +
      advice +
      'Turntrail did not renew or change the login.'
  );
  error.code = 'PROVIDER_RUNNING';
  error.requiresAllStopped = true;
  throw error;
}

async function cannotHold(client, context) {
  if (!client?.home) return false;
  const home = await realPath(client.home);
  if (context.otherHomes.has(home)) return true;
  if (home !== context.defaultHome || !context.liveIsOther) return false;
  const { lastLive, replacedAt } = context;
  if (replacedAt === undefined) return lastLive === undefined;
  return client.startedAt > replacedAt && (lastLive === undefined || replacedAt >= lastLive);
}

function latest(...times) {
  const known = times.map((time) => Date.parse(time || '')).filter(Number.isFinite);
  return known.length > 0 ? Math.max(...known) : undefined;
}

export async function sameHome(left, right) {
  return await realPath(left) === await realPath(right);
}

// Homes are often reached through links, and a client may name either end.
async function realPath(home) {
  const resolved = path.resolve(home);
  return fs.realpath(resolved).catch(() => resolved);
}
