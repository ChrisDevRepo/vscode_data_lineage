/** Sign in with ChatGPT for OpenAI entries. Tokens refresh on demand and stay in SecretStorage. */
import { ModelPortError } from '../ai/model/modelPort';
import { signInAccountOf, type NamedModelEntry } from '../ai/providers/modelEntries';
import type { Logger } from '../utils/log';
import { ChatgptSignIn, type SecretStore } from './chatgptSignIn';

/** What the wizard and the chat need of a sign-in. */
export class ModelSignIn {
  private readonly chatgpt: ChatgptSignIn;

  constructor(secrets: SecretStore, logger: Logger) {
    this.chatgpt = new ChatgptSignIn(secrets, logger);
  }

  /** Opens the browser sign-in and returns the account name if available. */
  signIn(signal: AbortSignal): Promise<string | undefined> {
    return this.chatgpt.signIn(signal);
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
