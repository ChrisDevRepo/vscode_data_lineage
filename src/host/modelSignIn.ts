/** Sign in with ChatGPT for OpenAI entries. Tokens refresh on demand and stay in SecretStorage. */
import { ModelPortError } from '../ai/model/modelPort';
import { signInAccountOf, type NamedModelEntry } from '../ai/providers/modelEntries';
import type { Logger } from '../utils/log';
import { ChatgptSignIn, type SecretStore } from './chatgptSignIn';

/** What the wizard and the chat need of a sign-in. */
export class ModelSignIn {
  private readonly chatgpt: ChatgptSignIn;

  constructor(secrets: SecretStore, private readonly logger: Logger) {
    this.chatgpt = new ChatgptSignIn(secrets, logger);
  }

  /** Opens the browser sign-in and returns the account name if available. */
  signIn(signal: AbortSignal): Promise<string | undefined> {
    return this.chatgpt.signIn(signal);
  }

  /**
   * Signs in like {@link signIn} unless a stored ChatGPT sign-in is still valid, which is reused.
   * @returns The account name to show, when known.
   * @throws {@link SignInError} when the user cancels or the sign-in fails; `ModelPortError`
   * `provider_error` when a due refresh of the stored sign-in fails.
   */
  async signInOrReuse(signal: AbortSignal): Promise<string | undefined> {
    const stored = await this.chatgpt.storedSession();
    if (!stored) return this.signIn(signal);
    this.logger.info('ChatGPT sign-in reused');
    return stored.email;
  }

  /** Removes the saved ChatGPT tokens. */
  signOutChatgpt(): Promise<void> {
    return this.chatgpt.signOut();
  }

  /** The bearer token for the next request, without prompting. */
  accessToken(): Promise<string> {
    return this.chatgpt.accessToken();
  }

  /** The bearer token for an entry that uses Sign in with ChatGPT. */
  async token(entry: NamedModelEntry): Promise<string> {
    if (!signInAccountOf(entry.provider)) throw new ModelPortError('invalid_request', `Model entry "${entry.id}" does not use sign-in.`);
    return this.accessToken();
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
