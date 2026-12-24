/**
 * Host-neutral catalog of shared scalar `dataLineageViz.*` settings. Host-only settings stay out so
 * browser bundles omit host declarations and credential wording.
 */

/** A prerequisite condition under which a setting takes effect. */
export interface SettingDependency {
  readonly key: string;
  readonly equals: boolean | string | number;
}

/** Host-neutral declaration of a scalar `dataLineageViz.*` setting. */
export interface SettingDeclaration {
  readonly key: string;
  readonly label: string;
  readonly section?: string;
  readonly advanced?: boolean;
  readonly type: 'integer' | 'boolean' | 'string';
  readonly default: number | boolean | string;
  readonly enum?: readonly string[];
  readonly enumLabels?: readonly string[];
  readonly enumDescriptions?: readonly string[];
  readonly description: string;
  readonly dependsOn?: readonly SettingDependency[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly order?: number;
  /** A change to a loaded graph: `reload` the data source, or `refresh` the view's config. */
  readonly appliesBy?: 'reload' | 'refresh';
}

/** A catalog entry before derived display fields (such as `label`) are attached. */
type SettingCatalogEntry = Omit<SettingDeclaration, 'label'>;

/** A group of shared scalar settings sharing a stable category id and English title. */
export interface SettingCatalogGroup {
  readonly id: string;
  readonly title: string;
  readonly settings: readonly SettingCatalogEntry[];
}

const OVERVIEW_ENABLED: readonly SettingDependency[] = [{ key: 'overview.enabled', equals: true }];
const TABLE_STATS_ENABLED: readonly SettingDependency[] = [
  { key: 'tableStatistics.enabled', equals: true },
];
const AI_ENABLED: readonly SettingDependency[] = [{ key: 'ai.enabled', equals: true }];

/** Shared scalar settings grouped by stable category id in display order. */
export const SHARED_SETTING_GROUPS: readonly SettingCatalogGroup[] = [
  {
    id: 'dataLineageViz.import',
    title: 'Import',
    settings: [
      {
        key: 'maxNodes',
        appliesBy: 'reload',
        type: 'integer',
        default: 2000,
        minimum: 10,
        maximum: 5000,
        description:
          'Maximum objects (10–5000) loaded into the graph, external references included. A larger selection is refused; select fewer schemas or raise this limit.',
      },
      {
        key: 'renderLimit',
        appliesBy: 'refresh',
        type: 'integer',
        default: 750,
        minimum: 100,
        maximum: 1500,
        description:
          'Maximum nodes drawn at once; above it the graph shows a notice instead.',
      },
      {
        key: 'externalRefs.enabled',
        appliesBy: 'reload',
        type: 'boolean',
        default: true,
        description:
          'Show OPENROWSET paths and cross-database names as virtual external nodes. Reload the data source to apply.',
      },
      {
        key: 'overview.enabled',
        appliesBy: 'refresh',
        type: 'boolean',
        default: true,
        description: 'Allow Schema View. When off, graphs always open in Object View.',
      },
      {
        key: 'overview.threshold',
        appliesBy: 'refresh',
        type: 'integer',
        default: 150,
        minimum: 10,
        maximum: 1000,
        dependsOn: OVERVIEW_ENABLED,
        description:
          'Object count above which a graph opens in Schema View instead of Object View; the effective value is capped at renderLimit.',
      },
      {
        key: 'overview.schemaDoubleClickBehavior',
        appliesBy: 'refresh',
        type: 'string',
        enum: ['expand', 'expandOnly'],
        enumLabels: ['Expand', 'Expand only'],
        enumDescriptions: [
          'Add the schema to Expanded Schema View.',
          'Make the schema the only one expanded.',
        ],
        default: 'expandOnly',
        dependsOn: OVERVIEW_ENABLED,
        description: 'What double-clicking a schema node does in Schema View.',
      },
    ],
  },
  {
    id: 'dataLineageViz.databaseConnection',
    title: 'Database Connection',
    settings: [
      {
        key: 'dmvQueryTimeout',
        type: 'integer',
        default: 120,
        minimum: 10,
        maximum: 600,
        description: 'Timeout in seconds per metadata query. Raise it for large databases.',
      },
    ],
  },
  {
    id: 'dataLineageViz.tableStatistics',
    title: 'Table Statistics',
    settings: [
      {
        key: 'tableStatistics.enabled',
        type: 'boolean',
        default: true,
        description:
          'Show column statistics and row counts in the table details panel (live database only).',
      },
      {
        key: 'tableStatistics.standardModeEnabled',
        type: 'boolean',
        default: true,
        dependsOn: TABLE_STATS_ENABLED,
        description:
          'Offer Standard profiling mode (more statistics, heavier queries). Off leaves only Quick mode.',
      },
      {
        key: 'tableStatistics.excludeExternalTables',
        type: 'boolean',
        default: true,
        dependsOn: TABLE_STATS_ENABLED,
        description:
          'Skip statistics for external tables, whose queries may read slow or costly remote data sources.',
      },
      {
        key: 'tableStatistics.queryTimeout',
        type: 'integer',
        default: 60,
        minimum: 10,
        maximum: 600,
        dependsOn: TABLE_STATS_ENABLED,
        description: 'Timeout in seconds per profiling query.',
      },
      {
        key: 'tableStatistics.sampleThreshold',
        type: 'integer',
        default: 100000,
        minimum: 0,
        maximum: 999999999,
        dependsOn: TABLE_STATS_ENABLED,
        description:
          'Row count above which a table is sampled instead of fully scanned; 0 samples every non-empty table.',
      },
      {
        key: 'tableStatistics.sampleSize',
        type: 'integer',
        default: 10000,
        minimum: 100,
        maximum: 1000000,
        dependsOn: TABLE_STATS_ENABLED,
        description:
          'Approximate number of rows sampled from a table above the sample threshold.',
      },
      {
        key: 'tableStatistics.useApproxDistinct',
        type: 'boolean',
        default: true,
        dependsOn: TABLE_STATS_ENABLED,
        description:
          'Count distinct values with APPROX_COUNT_DISTINCT (faster, about 2% error). Needs SQL Server 2019 or later; turn off on older versions.',
      },
      {
        key: 'tableStatistics.maxColumns',
        type: 'integer',
        default: 50,
        minimum: 1,
        maximum: 500,
        dependsOn: TABLE_STATS_ENABLED,
        description: 'Maximum columns profiled per table; the rest are skipped.',
      },
    ],
  },
  {
    id: 'dataLineageViz.layout',
    title: 'Layout',
    settings: [
      {
        key: 'layout.direction',
        appliesBy: 'refresh',
        type: 'string',
        enum: ['TB', 'LR'],
        enumLabels: ['Top to bottom', 'Left to right'],
        enumDescriptions: ['Top to bottom', 'Left to right'],
        default: 'LR',
        description: 'Direction of the graph layout.',
      },
      {
        key: 'layout.edgeStyle',
        appliesBy: 'refresh',
        type: 'string',
        enum: ['default', 'smoothstep', 'step', 'straight'],
        enumLabels: ['Curves', 'Rounded steps', 'Sharp steps', 'Straight lines'],
        enumDescriptions: ['Curves', 'Rounded steps', 'Sharp steps', 'Straight lines'],
        default: 'default',
        description: 'Line style of dependency edges.',
      },
      {
        key: 'layout.edgeAnimation',
        appliesBy: 'refresh',
        type: 'boolean',
        default: true,
        description: 'Animates highlighted or focused route edges in an active trace or path (up to 200 edges).',
      },
      {
        key: 'layout.highlightAnimation',
        appliesBy: 'refresh',
        type: 'boolean',
        default: false,
        description: 'Animate edges when you click a node.',
      },
      {
        key: 'layout.minimapEnabled',
        appliesBy: 'refresh',
        type: 'boolean',
        default: true,
        description: 'Show the graph minimap.',
      },
      {
        key: 'layout.rankSeparation',
        appliesBy: 'refresh',
        type: 'integer',
        default: 120,
        minimum: 20,
        maximum: 300,
        description: 'Gap between dependency layers, in pixels.',
      },
      {
        key: 'layout.nodeSeparation',
        appliesBy: 'refresh',
        type: 'integer',
        default: 30,
        minimum: 10,
        maximum: 200,
        description: 'Gap between nodes within a layer, in pixels.',
      },
    ],
  },
  {
    id: 'dataLineageViz.trace',
    title: 'Trace',
    settings: [
      {
        key: 'trace.defaultUpstreamLevels',
        appliesBy: 'refresh',
        type: 'integer',
        default: 3,
        minimum: 0,
        maximum: 99,
        description: 'Upstream (input) levels a trace starts with.',
      },
      {
        key: 'trace.defaultDownstreamLevels',
        appliesBy: 'refresh',
        type: 'integer',
        default: 3,
        minimum: 0,
        maximum: 99,
        description: 'Downstream (output) levels a trace starts with.',
      },
    ],
  },
  {
    id: 'dataLineageViz.analysis',
    title: 'Analysis',
    settings: [
      {
        key: 'analysis.hubMinDegree',
        appliesBy: 'refresh',
        type: 'integer',
        default: 8,
        minimum: 1,
        maximum: 50,
        description: 'Minimum connections for an object to count as a hub.',
      },
      {
        key: 'analysis.islandMaxSize',
        appliesBy: 'refresh',
        type: 'integer',
        default: 500,
        minimum: 2,
        maximum: 1000,
        description:
          'Largest connected group reported as an island; lower it to list only small groups.',
      },
      {
        key: 'analysis.longestPathMinNodes',
        appliesBy: 'refresh',
        type: 'integer',
        default: 5,
        minimum: 2,
        maximum: 50,
        description: 'Minimum objects a chain needs to appear in longest-path analysis.',
      },
    ],
  },
  {
    id: 'dataLineageViz.ai',
    title: 'AI Assistant',
    settings: [
      {
        key: 'ai.enabled',
        type: 'boolean',
        default: true,
        order: 1,
        description: 'Turns the AI chat panel and its tools on or off. Reload after changing.',
      },
      {
        key: 'ai.maxRounds',
        type: 'integer',
        default: 50,
        minimum: 5,
        maximum: 100,
        order: 5,
        dependsOn: AI_ENABLED,
        description:
          'Maximum rounds per AI deep analysis; each procedure, view or function it reads takes one round.',
      },
      {
        key: 'ai.maxTraceColumns',
        type: 'integer',
        default: 10,
        minimum: 1,
        order: 6,
        dependsOn: AI_ENABLED,
        description: 'Maximum starting columns one AI column trace may follow.',
      },
      {
        key: 'ai.discoveryNodeCap',
        type: 'integer',
        default: 10,
        minimum: 1,
        maximum: 30,
        order: 7,
        dependsOn: AI_ENABLED,
        description:
          'Maximum scope objects in one AI catalog request; above it, a deep analysis is offered for your approval.',
      },
      {
        key: 'ai.discoveryTokenBudget',
        type: 'integer',
        default: 10000,
        minimum: 1000,
        maximum: 32000,
        order: 8,
        dependsOn: AI_ENABLED,
        description:
          'Estimated DDL token limit for one AI catalog request; above it, a deep analysis is offered for your approval.',
      },
      {
        key: 'ai.reasoningEffort',
        type: 'string',
        enum: ['default', 'low', 'medium', 'high'],
        enumLabels: ['Default', 'Low', 'Medium', 'High'],
        default: 'default',
        order: 4,
        dependsOn: AI_ENABLED,
        description:
          'Thinking level of configured Azure AI Foundry, OpenAI and Anthropic models. Default sends none, so each provider default applies; low, medium or high sends that level. An entry effort setting overrides it. Other OpenAI-compatible endpoints set it in requestBody. Where a model takes no thinking level (such as gpt-4.1, an Azure deployment named prod-llm or Claude Haiku 4.5), the level is omitted with a warning in the log. Anthropic Models API says what an Anthropic model takes.',
      },
      {
        key: 'ai.automaticContinuationInterval',
        section: 'Analysis',
        advanced: true,
        type: 'integer',
        minimum: 0,
        default: 0,
        dependsOn: AI_ENABLED,
        description:
          'Seconds before continuing the same analysis at the next safe boundary. Set to 0 for no limit.',
      },
    ],
  },
];
