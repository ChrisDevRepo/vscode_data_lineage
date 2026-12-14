/** The optional sign-in lanes the VS Code host registers with the shared model sources. */
import { chatgptLane } from '../ai/providers/chatgptLane';
import type { ModelLane } from '../ai/providers/modelLanes';
import type { SecretStore } from '../ports';
import type { Logger } from '../utils/log';
import { chatgptSignIn } from './chatgptSignIn';

/** ChatGPT sign-in over the extension's SecretStorage. */
export function signInLanes(secrets: SecretStore, logger: Logger): readonly ModelLane[] {
  return [chatgptLane((entry) => chatgptSignIn(secrets, logger).token(entry))];
}
