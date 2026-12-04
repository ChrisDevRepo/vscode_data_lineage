/**
 * Sign-in for `ai.models` entries with `auth: "sign-in"`: Microsoft sign-in (VS Code's Microsoft
 * account) for `azure` entries and Sign in with ChatGPT for `openai` entries. The model port asks
 * {@link ModelSignIn.token} for a fresh bearer token on every request, as both kinds rotate.
 */

import { ModelPortError } from '../ai/model/modelPort';
import { signInAccountOf, type NamedModelEntry, type SignInAccount } from '../ai/providers/modelEntries';
import { errorMessage } from '../utils/errorMessage';
import { sanitizeProviderError } from '../ai/support/text';
import type { Logger } from '../utils/log';
import { MicrosoftSignInError } from '../engine/db/dbSession';
import { ChatgptSignIn, SignInError, type SecretStore } from './chatgptSignIn';
import { acquireSession } from './entraSignIn';

/**
 * Inference from Microsoft's Azure OpenAI Entra ID documentation: the Azure AI Foundry and Azure
 * OpenAI resource endpoints accept a token for the Cognitive Services audience.
 */
const AZURE_AI_RESOURCE = 'https://cognitiveservices.azure.com/';

/** What the wizard and the chat need of a sign-in. */
export class ModelSignIn {
  private readonly chatgpt: ChatgptSignIn;
  /** The directory the last Microsoft sign-in used, so a request never lists directories again. */
  private tenantId: string | undefined;

  constructor(secrets: SecretStore, private readonly logger: Logger) {
    this.chatgpt = new ChatgptSignIn(secrets, logger);
  }

  /**
   * Signs the user in, opening the browser or VS Code's account prompt.
   * @returns The account name to show, when the sign-in reports one.
   * @throws {@link SignInError} when the user cancels or the sign-in fails.
   */
  async signIn(account: SignInAccount, signal: AbortSignal): Promise<string | undefined> {
    if (account === 'chatgpt') return this.chatgpt.signIn(signal);
    this.logger.info('Microsoft sign-in started');
    try {
      const { session, tenantId } = await acquireSession(AZURE_AI_RESOURCE, {}, this.logger, { createIfNone: true });
      this.tenantId = tenantId;
      this.logger.info('Microsoft sign-in succeeded');
      return session.account.label;
    } catch (error) {
      this.logger.error(`Microsoft sign-in failed — provider=azure step=sign-in message="${sanitizeProviderError(errorMessage(error))}"`, error);
      throw new SignInError(error instanceof MicrosoftSignInError ? error.message : `Microsoft sign-in did not complete: ${errorMessage(error)}`);
    }
  }

  /**
   * Signs in like {@link signIn} unless the account already holds a valid session, which is reused:
   * a stored ChatGPT sign-in, or the Microsoft session VS Code's account prompt returns.
   * @returns The account name to show, when known.
   * @throws {@link SignInError} when the user cancels or the sign-in fails; `ModelPortError`
   * `provider_error` when a due refresh of the stored ChatGPT sign-in fails.
   */
  async signInOrReuse(account: SignInAccount, signal: AbortSignal): Promise<string | undefined> {
    const stored = account === 'chatgpt' ? await this.chatgpt.storedSession() : undefined;
    if (!stored) return this.signIn(account, signal);
    this.logger.info('ChatGPT sign-in reused');
    return stored.email;
  }

  /**
   * Signs ChatGPT out. A Microsoft session belongs to VS Code's account list, which the user
   * manages there.
   */
  signOutChatgpt(): Promise<void> {
    return this.chatgpt.signOut();
  }

  /**
   * The bearer token of `account` for the next request; it never prompts.
   * @throws {@link ModelPortError} `no_permission` when the user is not signed in.
   */
  async accountToken(account: SignInAccount): Promise<string> {
    if (account === 'chatgpt') return this.chatgpt.accessToken();
    const acquired = await acquireSession(AZURE_AI_RESOURCE, { tenantId: this.tenantId }, this.logger, { silent: true });
    this.logger.debug(`Microsoft token: ${acquired ? 'available' : 'no session'}`);
    if (acquired) {
      this.tenantId = acquired.tenantId;
      return acquired.session.accessToken;
    }
    throw new ModelPortError('no_permission', 'Not signed in to Microsoft. Run "Data Lineage: Update AI Model Key" to sign in.');
  }

  /** The bearer token for `entry`'s next request, from the account its provider signs in with. */
  async token(entry: NamedModelEntry): Promise<string> {
    const account = signInAccountOf(entry.provider);
    if (!account) throw new ModelPortError('invalid_request', `Model entry "${entry.id}" does not use sign-in.`);
    return this.accountToken(account);
  }
}

const instances = new WeakMap<object, ModelSignIn>();

/**
 * The one {@link ModelSignIn} of a SecretStorage, so refreshes of a rotating token never overlap.
 */
export function modelSignIn(secrets: SecretStore, logger: Logger): ModelSignIn {
  let instance = instances.get(secrets);
  if (!instance) instances.set(secrets, instance = new ModelSignIn(secrets, logger));
  return instance;
}
