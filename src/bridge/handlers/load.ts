import type { HandlerState, PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import type { UiToHostMsg } from '../../engine/shared/bridgeContract';
import { createDacpacConnector } from '../connectors/dacpac';
import { createDatabaseConnector } from '../connectors/database';
import { createLoadLifecycle, type LoadHost } from '../connectors/lifecycle';
import { createProjectLoadHandlers } from '../connectors/projectLoad';

type LoadMessage =
  'ready' | 'open-dacpac' | 'load-project' | 'load-demo' | 'dacpac-visualize' | 'db-visualize' | 'db-connect' | 'cancel-load';

/**
 * The handlers that load a model, over both source connectors. A host with one source composes
 * {@link createLoadLifecycle}, that connector and {@link createProjectLoadHandlers} itself and
 * bundles nothing of the other.
 */
export function createLoadHandlers(
  state: HandlerState,
  ports: PortsFor<
    'channel' | 'store' | 'lifetime' | 'db' | 'dacpacs' | 'parseRules' | 'notifier' | 'settingName' | 'panel' | 'loadDemo' | 'migrate',
    keyof LoadHost
  >,
): Pick<MessageHandlers<UiToHostMsg>, LoadMessage> {
  const lifecycle = createLoadLifecycle(state, ports);
  const dacpac = createDacpacConnector(state, ports, lifecycle);
  const database = createDatabaseConnector(state, ports, lifecycle);
  return {
    ...dacpac.handlers,
    ...database.handlers,
    ...createProjectLoadHandlers(state, ports, lifecycle, { dacpac, database }),
  };
}
