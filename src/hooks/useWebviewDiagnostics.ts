import { useMemo } from 'react';
import { useHost } from '../contexts/HostContext';
import type { GraphDiagnostics } from '../engine/graphBuilder';
import type { DatabaseModel } from '../engine/types';
import type { LogCategory } from '../engine/shared/bridgeContract';
import { notifyUser } from '../utils/notify';
import { refuseOverObjectLimit } from '../utils/objectLimitGuard';
import { webLog } from '../utils/webLog';

/** Binds warnings and logs to the nearest host, including work that finishes asynchronously. */
export function useWebviewDiagnostics(settingName?: (key: string) => string) {
  const host = useHost();
  return useMemo(() => {
    const log: GraphDiagnostics['log'] = (category, level, text) => webLog(category, level, text, host);
    const warn = (text: string) => notifyUser(text, host);
    const graphDiagnostics: GraphDiagnostics = {
      log,
      onLayoutFailure: layout => warn(
        `The ${layout.toLowerCase()} failed, so the graph cannot be positioned.`,
      ),
    };
    return {
      webLog: log,
      notifyUser: warn,
      graphDiagnostics,
      refuseOverObjectLimit: (model: DatabaseModel, maxNodes: number, category: LogCategory) =>
        refuseOverObjectLimit(host, model, maxNodes, category, settingName),
    };
  }, [host, settingName]);
}
