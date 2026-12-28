import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from 'react';
import type Graph from 'graphology';
import { buildExpandedSchemaViewGraph } from '../engine/graphBuilder';
import { countExpandedSchemaViewRenderedNodes, partitionBySchema } from '../engine/schemaProjection';
import type { DatabaseModel, ExtensionConfig, GraphMode } from '../engine/types';
import { useHostDiagnostics } from './useHostDiagnostics';

/** Which schemas are expanded in Expanded Schema View. */
export interface ExpandedSchemaViewState {
  /** Object highlighted after search/detail navigation; null for schema-level expansion. */
  focusNodeId: string | null;
  /** Schemas currently rendered as individual object nodes. */
  expandedSchemas: Set<string>;
}

interface UseExpandedSchemaViewArgs {
  config: ExtensionConfig;
  expandedSchemaView: ExpandedSchemaViewState | null;
  filterSchemas: ReadonlySet<string>;
  graph: Graph | null;
  graphMode: GraphMode;
  model: DatabaseModel | null;
  preserveViewportOnNextGraphChange: () => void;
  setExpandedSchemaView: Dispatch<SetStateAction<ExpandedSchemaViewState | null>>;
  setShowExpandedSchemaClusters: Dispatch<SetStateAction<boolean>>;
  showExpandedSchemaClusters: boolean;
}

/**
 * Expanded Schema View transitions and derived render data. `GraphWorkbench` holds the state and
 * owns its reset points and host sync.
 */
export function useExpandedSchemaView({
  config,
  expandedSchemaView,
  filterSchemas,
  graph,
  graphMode,
  model,
  preserveViewportOnNextGraphChange,
  setExpandedSchemaView,
  setShowExpandedSchemaClusters,
  showExpandedSchemaClusters,
}: UseExpandedSchemaViewArgs) {
  const { notifyUser, graphDiagnostics } = useHostDiagnostics();
  const expandedSchemaViewRenderedCount = useMemo(() => {
    if (graphMode !== 'overview' || !expandedSchemaView || !graph) return undefined;
    return countExpandedSchemaViewRenderedNodes(
      graph,
      expandedSchemaView.expandedSchemas,
      { includeCollapsedSchemaClusters: showExpandedSchemaClusters },
    );
  }, [expandedSchemaView, graph, graphMode, showExpandedSchemaClusters]);

  /**
   * Projected expanded-schema graph, or null when there is none. The render limit is checked here
   * too: a restored view or bookmark can skip `applyExpandedSchemaViewSchemas` after the graph
   * grows or the limit shrinks. Over the limit nothing is projected, so no oversized graph is laid
   * out.
   */
  const expandedSchemaViewGraph = useMemo(() => {
    if (!expandedSchemaView || !graph || expandedSchemaViewRenderedCount === undefined) return null;
    if (expandedSchemaViewRenderedCount > config.renderLimit) return null;
    return buildExpandedSchemaViewGraph(
      graph,
      expandedSchemaView.expandedSchemas,
      expandedSchemaView.focusNodeId,
      config,
      { hideClusters: !showExpandedSchemaClusters },
      graphDiagnostics,
    );
  }, [config, expandedSchemaView, expandedSchemaViewRenderedCount, graph, showExpandedSchemaClusters, graphDiagnostics]);

  /** Node IDs in the working set that are currently collapsed inside a schema cluster. */
  const collapsedSchemaNodeIds = useMemo(() => {
    if (graphMode !== 'overview' || !graph) return undefined;
    if (!expandedSchemaView) return new Set(graph.nodes());
    return partitionBySchema(graph, expandedSchemaView.expandedSchemas).collapsed;
  }, [expandedSchemaView, graph, graphMode]);

  const clearExpandedSchemaView = useCallback(() => {
    setExpandedSchemaView(null);
  }, [setExpandedSchemaView]);

  const applyExpandedSchemaViewSchemas = useCallback((
    expandedSchemas: Set<string>,
    focusNodeId: string | null,
    label: string,
  ) => {
    if (!graph) {
      notifyUser('Expanded Schema View is still rebuilding. Try again after the graph finishes loading.');
      return false;
    }
    const projectedCount = countExpandedSchemaViewRenderedNodes(
      graph,
      expandedSchemas,
      { includeCollapsedSchemaClusters: showExpandedSchemaClusters },
    );
    if (projectedCount > config.renderLimit) {
      const subject = label === 'all' ? 'all schemas' : `schema "${label}"`;
      notifyUser(
        `Cannot expand ${subject}: Expanded Schema View would render ${projectedCount} nodes, over the render limit of ${config.renderLimit}.`
      );
      return false;
    }
    setExpandedSchemaView({ focusNodeId, expandedSchemas });
    return true;
  }, [config.renderLimit, graph, notifyUser, setExpandedSchemaView, showExpandedSchemaClusters]);

  /** Open a node's schema in expanded schema view without changing filters. */
  const openExpandedSchemaViewForNode = useCallback((nodeId: string) => {
    const schema = model?.nodes.find((node) => node.id === nodeId)?.schema;
    if (!schema) return false;
    const expandedSchemas = new Set(expandedSchemaView?.expandedSchemas ?? []);
    expandedSchemas.add(schema);
    return applyExpandedSchemaViewSchemas(expandedSchemas, nodeId, schema);
  }, [applyExpandedSchemaViewSchemas, expandedSchemaView, model]);

  /** Expand a schema cluster in place without changing filters. */
  const expandExpandedSchemaViewSchema = useCallback((schema: string) => {
    const expandedSchemas = new Set(expandedSchemaView?.expandedSchemas ?? []);
    expandedSchemas.add(schema);
    applyExpandedSchemaViewSchemas(expandedSchemas, null, schema);
  }, [applyExpandedSchemaViewSchemas, expandedSchemaView]);

  /** Replace the expanded schema set with one schema. */
  const centerExpandedSchemaViewSchema = useCallback((schema: string) => {
    applyExpandedSchemaViewSchemas(new Set([schema]), null, schema);
  }, [applyExpandedSchemaViewSchemas]);

  const toggleExpandedSchemaClusters = useCallback(() => {
    preserveViewportOnNextGraphChange();
    setShowExpandedSchemaClusters((previous) => !previous);
  }, [preserveViewportOnNextGraphChange, setShowExpandedSchemaClusters]);

  /** Expands all visible schemas at once; rejected with a notice if it would exceed the render
  * limit. */
  const expandAllSchemas = useCallback((allSchemaNames: string[]) => {
    applyExpandedSchemaViewSchemas(new Set(allSchemaNames), null, 'all');
  }, [applyExpandedSchemaViewSchemas]);

  /** Collapse one expanded schema; clearing the last schema returns to Schema View. */
  const collapseExpandedSchemaViewSchema = useCallback((schema: string) => {
    preserveViewportOnNextGraphChange();
    setExpandedSchemaView((previous) => {
      if (!previous) return null;
      const expandedSchemas = new Set(previous.expandedSchemas);
      expandedSchemas.delete(schema);
      return expandedSchemas.size > 0 ? { focusNodeId: null, expandedSchemas } : null;
    });
  }, [preserveViewportOnNextGraphChange, setExpandedSchemaView]);

  useEffect(() => {
    setExpandedSchemaView((previous) => {
      if (!previous || previous.expandedSchemas.size === 0) return previous;
      if (filterSchemas.size === 0) return previous;
      const surviving = new Set([...previous.expandedSchemas].filter((schema) => filterSchemas.has(schema)));
      if (surviving.size === previous.expandedSchemas.size) return previous;
      return surviving.size > 0 ? { focusNodeId: null, expandedSchemas: surviving } : null;
    });
  }, [filterSchemas, setExpandedSchemaView]);

  return {
    clearExpandedSchemaView,
    collapsedSchemaNodeIds,
    collapseExpandedSchemaViewSchema,
    expandAllSchemas,
    expandedSchemaCount: expandedSchemaView?.expandedSchemas.size ?? 0,
    expandedSchemaViewGraph,
    expandedSchemaViewRenderedCount,
    expandExpandedSchemaViewSchema,
    openExpandedSchemaViewForNode,
    toggleExpandedSchemaClusters,
    centerExpandedSchemaViewSchema,
  };
}
