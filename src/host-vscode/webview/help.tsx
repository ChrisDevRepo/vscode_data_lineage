import type { HelpContent } from '../../components/HelpModal';
import { TabAI, TabDatabase } from '../../components/HelpTabs';
import type { HostTransport } from '../../ports';

function ExtLink({ url, openExternal, children }: {
  url: string;
  openExternal: (url: string) => void;
  children: React.ReactNode;
}) {
  return (
    <a href="#" role="link" onClick={(e) => { e.preventDefault(); openExternal(url); }} className="ln-text-link hover:underline cursor-pointer">
      {children}
    </a>
  );
}

/** Supplies VS Code commands and documentation links through the panel transport. */
export function createHelpContent(host: HostTransport): HelpContent {
  const openExternal = (url: string) => host.post({ type: 'open-external', url });
  return {
    branding: <>
      <img src={window.LOGO_URI} alt="" className="h-8 w-auto" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
      <span className="text-xs ln-text-muted">v{__APP_VERSION__}</span>
    </>,
    sources: {
      label: 'Database',
      body: <TabDatabase
        title="Import"
        intro={<>Database import needs a connection (<strong>Add Database Connection</strong>) and <code>VIEW DEFINITION</code> permission on the database. A <code>.dacpac</code> needs neither.</>}
        steps={[
          { title: 'Schema Scan', body: "Lightweight scan of all schemas and object counts — select which to load." },
          { title: 'Full Import', body: "Loads DDL bodies and dependency edges for selected schemas only." },
        ]}
        profiling={{
          title: 'Table Profiling',
          body: "On-demand column statistics: row count, nulls, distinct counts, completeness and uniqueness (Quick); plus min/max, averages and string lengths (Standard).",
          note: "Runs only on explicit click via a separate database connection. Large tables are sampled. External tables are skipped by default.",
          details: <>
            At Debug log level, <code>View → Output → Data Lineage Viz</code> shows each statement (first 300 characters).{' '}
            <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PROFILING_PATTERNS.md" openExternal={openExternal}>Profiling patterns guide ↗</ExtLink>
          </>,
        }}
        platforms={{ title: 'Platforms', body: "SQL Server 2016 or later, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported." }}
        customization={{
          title: 'Customization',
          cards: [
            { title: 'DMV Queries', body: <>Customize the SQL used for database import. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/DMV_QUERIES.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
            { title: 'Parse Rules', body: <>Customize the regex rules that extract dependencies from SQL bodies. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PARSE_RULES.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
          ],
          footer: <>
            Search <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">dataLineageViz</code> in VS Code Settings for all options, described in the{' '}
            <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md#settings-reference" openExternal={openExternal}>settings reference ↗</ExtLink>.
          </>,
        }}
      />,
    },
    ai: <TabAI
      title="AI models"
      intro={<>Use the models VS Code provides through Copilot, <em>Chat: Manage Language Models</em> or a provider extension. For your own models, set <code>dataLineageViz.ai.provider</code> to <code>api-key</code> and run <span className="font-bold font-mono ln-text-link">Data Lineage: Add AI Model</span> or choose <strong>Add model</strong> in chat. API keys stay in VS Code secret storage. Azure AI Foundry also offers <strong>Sign in with Microsoft</strong> and OpenAI offers <strong>Sign in with ChatGPT</strong>. Anthropic and other OpenAI-compatible endpoints use keys. The wizard tests the connection before saving.</>}
      usage={<>Open the chat with <strong>Chat</strong> on the right edge of the graph. Type <code>/</code> for <code>/search</code>, <code>/trace</code> and <code>/clear</code>; pick a model in the composer. Use <strong>Thinking</strong> beside the picker when the model offers it.</>}
      scope="The lineage tools read only the loaded graph and are inactive when none is loaded."
      tools={{ title: 'Built-in Tools', desc: "Tools for object search, DDL, columns, graph patterns and the on-screen view, plus a hop-by-hop deep analysis with column tracing." }}
      models={{ title: 'Any Model', desc: "Any model VS Code provides, Azure AI Foundry, OpenAI, Anthropic, or any other OpenAI-compatible endpoint. Context is budgeted to the entry's input window." }}
      tips={[
        { title: 'Azure AI Foundry.', body: <>Enter the resource endpoint and an existing deployment name. For Microsoft sign-in, select an account with access to the deployment and approve access in VS Code. To reconnect, choose <strong>Manage models…</strong> → <strong>Update AI Model Key or Sign In</strong>.</> },
        { title: 'AI lineage guidance.', body: <>Ask the assistant where a field comes from, then verify with your database DDL.</> },
        { title: 'Trace a column.', body: <>Ask &quot;where does <code>TotalDue</code> on <code>Sales.SalesOrderHeader</code> come from?&quot; — triggers column-level tracing through views and procedures.</> },
        { title: 'Create a focused view.', body: <>Ask to see an object&apos;s lineage as a graph, then choose <em>Save as Bookmark</em> on the AI Preview.</> },
        { title: 'Refine a plan.', body: <>Before a deep analysis runs, the approval card offers <em>Approve</em>, <em>Refine</em> or <em>Cancel</em>; <em>Show full plan</em> lists every object. With <em>Refine</em>, describe the change, for example &quot;go upstream only&quot;, then choose <em>Send change</em>.</> },
        { title: 'Column detail.', body: <>When an AI preview or AI bookmark carries column findings, switch its banner from <em>Objects</em> to <em>Detail</em> to see the traced columns on the graph.</> },
        { title: 'Recall an analysis.', body: <>With an AI bookmark applied, ask &quot;what did you find about X?&quot; to recall the saved run instead of repeating it.</> },
        { title: 'Use context questions.', body: <>Try &quot;what am I looking at?&quot; or &quot;what&apos;s filtered out?&quot;.</> },
        { title: 'Use exact names.', body: <>Prefer <code>Sales.SalesOrderDetail</code> over generic table descriptions.</> },
        { title: 'Customize format.', body: <>Command Palette → <em>Create AI Output Templates</em>. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/AI_PROMPTS.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
      ]}
      footer={<>Turn the chat panel off with <code>dataLineageViz.ai.enabled</code> in VS Code Settings, then reload the window.</>}
    />,
    openSettings: () => host.post({ type: 'open-settings' }),
    analysisSettings: <>Thresholds are configurable — search <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">dataLineageViz.analysis</code> in VS Code Settings.</>,
    shortcutLink: <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md#keyboard-shortcuts" openExternal={openExternal}>Also listed in the docs ↗</ExtLink>,
    documentation: <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md" openExternal={openExternal}>Full documentation on GitHub ↗</ExtLink>,
    links: <>
      <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/issues" openExternal={openExternal}>Found a bug?</ExtLink>
      <ExtLink url="https://marketplace.visualstudio.com/items?itemName=datahelper-chwagner.data-lineage-viz&ssr=false#review-details" openExternal={openExternal}>★ Leave a review</ExtLink>
      <ExtLink url="https://www.linkedin.com/in/christian-wagner-11aa8614b" openExternal={openExternal}>LinkedIn</ExtLink>
    </>,
  };
}
