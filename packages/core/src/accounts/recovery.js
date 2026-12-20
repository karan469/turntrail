import fs from 'node:fs/promises';
import { getAccount } from './store.js';
import { codexAuthPath, codexHome, importCodexAuthText } from './codex.js';
import { claudeCredentialsPath, claudeHome, importClaudeAuthText, parseClaudeAuthText } from './claude.js';
import { fetchClaudeProfile } from './claude-oauth.js';
import { credentialBytes, withCredentialTransaction } from './credential-safety.js';
import { validateClaudeCredentialPayload } from './provider-contracts.js';
import { clearQuotaCache } from './quota.js';

// Restore only the selected managed account. Never refresh a candidate token or
// write the provider's live home to find out whether a backup is the right one.
export async function recoverAccountCredential(accountId, file, options = {}) {
  const account = await getAccount(accountId, options);
  if (!account || !['codex', 'claude'].includes(account.provider)) throw new Error('Choose an existing Codex or Claude account.');
  // A backup of a moved login is the same login the other machine now renews.
  if (account.movedAt) {
    throw new Error('This login was moved to another device. Restoring a backup here would put the same login on two machines, and one would strand the other. ' +
      'Bring the current auth.json from that device with "Paste an existing login" after closing Codex there, or sign in again.');
  }
  return withCredentialTransaction(account.provider, async () => {
    options.signal?.throwIfAborted();
    if ((await fs.stat(file)).size > 1024 * 1024) throw new Error('This file is too large to be a credential backup. Choose the individual login JSON file.');
    const bytes = await credentialBytes(file);
    if (!bytes || bytes.length > 1024 * 1024) throw new Error('Choose a readable credential backup JSON file.');
    const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
    const claude = account.provider === 'claude';
    const target = claude ? claudeCredentialsPath(claudeHome(accountId, options)) : codexAuthPath(codexHome(accountId, options));
    const expectedCredentialBytes = await credentialBytes(target);
    let auth;
    if (claude) {
      const value = parseClaudeAuthText(text);
      validateClaudeCredentialPayload(value);
      let profile;
      try {
        profile = await fetchClaudeProfile(value.claudeAiOauth.accessToken, options);
      } catch {
        throw new Error('Could not verify the Claude backup identity. Its access token may have expired or the profile endpoint is unavailable. Nothing was replaced or refreshed. Sign in again, or choose a newer backup.');
      }
      options.signal?.throwIfAborted();
      auth = await importClaudeAuthText(accountId, text, { ...options, profile, expectedCredentialBytes });
    } else {
      options.signal?.throwIfAborted();
      auth = await importCodexAuthText(accountId, text, { ...options, expectedCredentialBytes });
    }
    await clearQuotaCache(accountId, options);
    return auth;
  }, options);
}
