import * as vscode from 'vscode';
import { getConfiguredAuthProviderId, getSessionFromVSCode } from '@microsoft/vscode-azext-azureauth';
import { createFoundrySignIn } from '../ai/providers/foundryAuth';
import type { SecretStore } from '../ports';
import type { Logger } from '../utils/log';

const key = (id: string) => `dataLineageViz.ai.foundry.${id}`;

/** VS Code manages consent, token freshness and sign-out of the Microsoft account. */
export function foundrySignIn(secrets: SecretStore, logger: Pick<Logger, 'info' | 'warn' | 'debug'>) {
  return createFoundrySignIn({
    async authorize(scope) {
      const session = await getSessionFromVSCode(scope, undefined, { createIfNone: true, clearSessionPreference: true });
      if (!session) throw new Error('Microsoft session unavailable.');
      return session.account.id;
    },
    async acquire(scope, id) {
      const accounts = await vscode.authentication.getAccounts(getConfiguredAuthProviderId());
      const account = accounts.find(candidate => candidate.id === id);
      const session = account && await getSessionFromVSCode(scope, undefined, { account, silent: true });
      if (!session) throw new Error('Microsoft session unavailable.');
      return { accountId: session.account.id, accessToken: session.accessToken };
    },
    async read(id) {
      const value = await secrets.get(key(id));
      return value && JSON.parse(value);
    },
    write: (id, binding) => secrets.store(key(id), JSON.stringify(binding)),
    remove: id => secrets.delete(key(id)),
    observe({ stage, outcome, durationMs, status }) {
      const message = `Foundry auth stage=${stage} outcome=${outcome} durationMs=${durationMs}${status ? ` status=${status}` : ''}`;
      if (outcome !== 'success') logger.warn(message);
      else if (stage === 'acquire' || stage === 'renew') logger.debug(message);
      else logger.info(message);
    },
  });
}
