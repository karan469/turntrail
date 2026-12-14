// Keep process recovery beside the activation that can discover a late blocker.
// Never retry by weakening the core's guard or silently terminating a session.
async function switchWithProcessRecovery(account, api, { window, progressLocation, queueSwitch }) {
  const provider = account.provider;
  const agent = provider === 'claude' ? 'Claude Code' : 'Codex';
  const processes = await api.listAgentProcesses();
  let running = api.matchingAgentProcesses(provider, processes).length > 0;
  const inspect = async (all, strict = false) => {
    const matches = strict ? api.matchingAgentProcesses(provider, all) : await window.withProgress(
      { location: progressLocation.Window, title: `Turntrail: checking running ${agent} processes` },
      () => api.unguardedAgentProcesses(provider, all)
    );
    const pids = new Set(matches.map(item => item.pid));
    return api.classifyAgentProcesses(provider, all).filter(item => pids.has(item.pid));
  };
  const recover = async (blockers, strict) => {
    // Stopping the desktop host as well prevents it from respawning codex.exe.
    const stopAll = provider === 'codex' || strict;
    const stopLabel = provider === 'codex' ? 'Stop Codex & ChatGPT and switch' : 'Stop Claude and switch';
    const listed = blockers.slice(0, 4).map(item =>
      `${item.name || 'process'} (PID ${item.pid})${item.editor ? ` in ${item.editor}` : item.client ? ` in ${item.client}` : ''}`
    );
    if (blockers.length > 4) listed.push(`and ${blockers.length - 4} more`);
    const reason = strict
      ? 'This login needs token renewal. Even guarded clients must stop so they cannot spend the same refresh token.'
      : 'Turntrail cannot verify that these clients protect a changed login from being overwritten.';
    const scope = provider === 'codex'
      ? 'Stops all detected Codex CLI and IDE services and the Codex desktop app (including its ChatGPT.exe host). Editors and unrelated ChatGPT installations stay open.'
      : stopAll ? 'Stops all detected Claude processes. Editors stay open.' : 'Stops only the listed blocking Claude processes. Editors stay open.';
    const choice = await window.showWarningMessage(
      `Switch to "${account.label}" requires stopping ${agent}.`,
      { modal: true, detail: `${listed.join('\n')}\n\n${reason}\n\n${scope}\nActive tasks in stopped processes will be interrupted. Nothing is stopped unless you choose the stop action.\n\nChoose "Wait for me to close them" to leave your work running and queue the switch for up to 15 minutes.` },
      stopLabel, 'Wait for me to close them'
    );
    if (choice === 'Wait for me to close them') {
      await queueSwitch(account, blockers, { waitForAll: stopAll });
      return false;
    }
    if (choice !== stopLabel) return false;
    const stopped = await window.withProgress(
      { location: progressLocation.Notification, title: `Stopping ${agent} processes`, cancellable: false },
      () => api.terminateAgentProcesses(provider, { onlyUnguarded: !stopAll })
    );
    if (stopped.remaining.length) {
      await queueSwitch(account, stopped.remaining, { waitForAll: stopAll });
      window.showWarningMessage(`Turntrail: ${agent} restarted before the switch. The switch is queued; close or disable the client that keeps restarting it.`);
      return false;
    }
    if (stopAll) running = false;
    return true;
  };

  const initial = await inspect(processes);
  if (initial.length && !(await recover(initial, false))) return undefined;
  const activate = provider === 'claude' ? api.activateClaudeAccount : api.activateCodexAccount;
  let result;
  // One explicit recovery attempt. Repeated process restarts must never cause
  // an unbounded kill loop or a retry that bypasses validation.
  try {
    result = await activate(account.id);
  } catch (error) {
    if (error.code !== 'PROVIDER_RUNNING') throw error;
    const strict = error.requiresAllStopped === true;
    const blockers = await inspect(await api.listAgentProcesses(), strict);
    if (blockers.length && !(await recover(blockers, strict))) return undefined;
    try {
      result = await activate(account.id);
    } catch (retryError) {
      if (retryError.code !== 'PROVIDER_RUNNING') throw retryError;
      const strictRetry = retryError.requiresAllStopped === true;
      const remaining = await inspect(await api.listAgentProcesses(), strictRetry);
      await queueSwitch(account, remaining, { waitForAll: strictRetry || provider === 'codex' });
      window.showWarningMessage(`Turntrail: ${agent} restarted before the switch. The switch is queued; no further processes were stopped.`);
      return undefined;
    }
  }
  return { result, running };
}

module.exports = { switchWithProcessRecovery };
