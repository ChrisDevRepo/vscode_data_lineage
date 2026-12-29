import type { ReactNode } from 'react';
import { usePaneDock, usePaneFrames } from '../contexts/PaneDockContext';
import { useBorderBox } from '../hooks/useBorderBox';
import type { ReportPosition } from '../ui/paneLayout';
import { DockPane } from './DockPane';

/** The edge of the report that faces the graph. */
const INNER_EDGE = { right: 'left', left: 'right', bottom: 'top' } as const satisfies Record<ReportPosition, string>;

/** The tabs of all panes; also for a view that stands in for the graph. */
export const PaneTabs = () => usePaneFrames().tabs;

/**
 * The graph, with the tabs of the panes on its right edge, and the report and the host's pane
 * around it. Graph and panes each have their own grid cell.
 */
export function PaneRegion({ report, children }: { report?: ReactNode; children: ReactNode }) {
  const { hostPane, setRegionHeight } = usePaneFrames();
  const { reportPosition } = usePaneDock();
  const ref = useBorderBox(({ height }) => setRegionHeight(height));
  return (
    <div ref={ref} className="ln-pane-region">
      <div className="ln-pane-graph">{children}<PaneTabs /></div>
      {hostPane && (
        <DockPane pane="host" label={hostPane.name} resizeLabel={`Resize ${hostPane.name}`} className="ln-pane-host">
          {hostPane.content}
        </DockPane>
      )}
      {report && (
        <DockPane
          pane="report"
          label="AI report"
          resizeLabel="Resize report"
          edge={INNER_EDGE[reportPosition]}
          className={`ln-pane-report ln-pane-report--${reportPosition}`}
        >
          {report}
        </DockPane>
      )}
    </div>
  );
}
