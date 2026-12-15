import type { AnalysisType } from '../engine/types';

/** Represents display metadata for a specific graph analysis type. */
export interface AnalysisTypeInfo {
  /** The human-readable title of the analysis. */
  title: string;
  /** The SVG path or icon identifier used for UI display. */
  icon: string;
  /** A brief description of what the analysis identifies in the graph. */
  description: string;
}

/** Titles, icons and descriptions for graph analysis controls, results and Help. */
export const ANALYSIS_TYPE_INFO: Record<AnalysisType, AnalysisTypeInfo> = {
  islands: {
    title: 'Islands',
    icon: 'M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5',
    description: 'Connected groups of at least two objects up to the island size limit, with no links to the rest of the graph.',
  },
  hubs: {
    title: 'Hubs',
    icon: 'M12 3v2.25m6.364.386-1.591 1.591M21 12h-2.25m-.386 6.364-1.591-1.591M12 18.75V21m-4.773-4.227-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0Z',
    description: 'Objects whose total incoming and outgoing connections meet the hub threshold.',
  },
  orphans: {
    title: 'Orphan Nodes',
    icon: 'M18.364 18.364A9 9 0 0 0 5.636 5.636m12.728 12.728A9 9 0 0 1 5.636 5.636m12.728 12.728L5.636 5.636',
    description: 'Objects with no incoming or outgoing connections, grouped by schema and object type.',
  },
  'longest-path': {
    title: 'Longest Path',
    icon: 'M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3',
    description: 'The deepest directed dependency chains, including chains that pass through cycles.',
  },
  cycles: {
    title: 'Cycles',
    icon: 'M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182',
    description: 'Groups of two or more objects that depend on each other through direct or indirect links.',
  },
  'external-refs': {
    title: 'External Refs',
    icon: 'M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25',
    description: 'File sources and cross-database references represented as virtual nodes.',
  },
};

/** Mapping of AnalysisType to their full human-readable labels. */
export const ANALYSIS_TYPE_LABELS: Record<AnalysisType, string> = {
  islands: 'Islands Analysis',
  hubs: 'Hubs Analysis',
  orphans: 'Orphan Nodes Analysis',
  'longest-path': 'Longest Path Analysis',
  cycles: 'Cycle Detection',
  'external-refs': 'External Refs',
};

/** Array of all supported analysis types, used for iteration and validation. */
export const ALL_ANALYSIS_TYPES: AnalysisType[] = ['islands', 'hubs', 'orphans', 'longest-path', 'cycles', 'external-refs'];
