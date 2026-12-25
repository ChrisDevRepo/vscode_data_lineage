import type { HelpContent } from '../../components/HelpModal';
import { TabAI, TabDatabase } from '../../components/HelpTabs';
import type { HostTransport } from '../../ports';

function ExtLink({ url, openExternal, children }: {
  url: string;
  openExternal?: (url: string) => void;
  children: React.ReactNode;
}) {
  if (!openExternal) return null;
  return (
    <a href="#" role="link" onClick={(e) => { e.preventDefault(); openExternal(url); }} className="ln-text-link hover:underline cursor-pointer">
      {children}
    </a>
  );
}

/** Supplies VS Code commands and documentation links through the panel transport. */
export function createHelpContent(host: HostTransport, logoUri?: string, chatEnabled = true): HelpContent {
  const openExternal = host.actions?.openExternal
    ? (url: string) => host.post({ type: 'open-external', url }) : undefined;
  return {
    branding: <>
      {logoUri && <img src={logoUri} alt="" className="h-8 w-auto" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
      <span className="text-xs ln-text-muted">v{__APP_VERSION__}</span>
    </>,
    sources: {
      label: 'Database',
      body: <TabDatabase
        title="Import"
        intro={<>Choose a <code>.dacpac</code> file, or import from a live database. For live import, run <strong>Data Lineage: Add Database Connection</strong> and use a login with <code>VIEW DEFINITION</code> on the database.</>}
        steps={[
          { title: 'Schema Scan', body: 'Review the schema list and object counts, then select which schemas to load.' },
          { title: 'Full Import', body: 'Loads object definitions and dependencies for the selected schemas. Live import uses read-only metadata queries.' },
        ]}
        profiling={{
          title: 'Table Profiling',
          body: 'Quick profiling shows row count, null and distinct counts, completeness, and uniqueness. Standard, when enabled, adds type-specific statistics such as minimum, maximum, average, and string length.',
          note: <>Profiling runs on request through a separate live database connection and requires <code>SELECT</code> on the table. Large tables are sampled. External tables are skipped by default.</>,
          details: <>
            At Debug log level, <code>View → Output → Data Lineage Viz</code> shows the first
            300 characters of the row-count and aggregate queries.{' '}
            <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PROFILING_PATTERNS.md" openExternal={openExternal}>Profiling patterns guide ↗</ExtLink>
          </>,
        }}
        platforms={{ title: 'Platforms', body: "SQL Server 2016 or later, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported." }}
        customization={{
          title: 'Customization',
          cards: [
            { title: 'DMV Queries', body: <>Customize the SQL used for database import. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/DMV_QUERIES.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
            { title: 'Parse Rules', body: <>Add your own regex rules for links that the SQL alone does not give. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PARSE_RULES.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
          ],
          footer: <>
            Search <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">dataLineageViz</code> in VS Code Settings for all options{openExternal && <>, described in the{' '}
            <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md#settings-reference" openExternal={openExternal}>settings reference ↗</ExtLink></>}.
          </>,
        }}
      />,
    },
    ai: chatEnabled ? <TabAI
      title="AI models"
      intro={<>The default provider mode uses supported models available in VS Code through Copilot, <em>Chat: Manage Language Models</em>, or a provider extension. For direct API access, set <code>dataLineageViz.ai.provider</code> to <code>api-key</code> and run <strong>Data Lineage: Add AI Model</strong>. In chat, choose <strong>Add model</strong> when the catalog is empty, or open <strong>Manage models…</strong> and choose <strong>Add AI Model</strong>. The wizard tests the connection before saving. API keys stay in VS Code secret storage.</>}
      usage={<>Open the chat with <strong>Chat</strong> on the right edge of the graph. Type <code>/</code> for <code>/search</code>, <code>/trace</code> and <code>/clear</code>; pick a model in the composer.</>}
      scope="The lineage tools read only the loaded graph and are inactive when none is loaded."
      tools={{ title: 'Built-in Tools', desc: "Tools for object search, DDL, columns, graph patterns and the on-screen view, plus a hop-by-hop deep analysis with column tracing." }}
      models={{ title: 'Provider Options', desc: 'Choose a supported VS Code model or configure Azure AI Foundry, OpenAI, Anthropic, or another OpenAI-compatible endpoint. Requests are sent in full, and chat shows errors returned by the provider.' }}
      tips={[
        { title: 'Azure AI Foundry.', body: <>Enter the resource endpoint, an API key, and an existing deployment name.</> },
        { title: 'AI lineage guidance.', body: <>Ask the assistant where a field comes from, then verify with your database DDL.</> },
        { title: 'Trace a column.', body: <>Use the fully qualified column name, for example <code>/trace [Sales].[SalesOrderHeader].[TotalDue]</code>.</> },
        { title: 'Create a focused view.', body: <>Ask to see an object&apos;s lineage as a graph. To keep an AI preview in a saved project, choose <em>Save as Bookmark</em>.</> },
        { title: 'Refine a plan.', body: <>Before a deep analysis runs, use <em>Approve</em>, <em>Refine</em>, or <em>Cancel</em> on the approval card. Expand <em>Show full plan</em> when it appears to review the scope. To request a change, choose <em>Refine</em>, enter your request, and choose <em>Send change</em>.</> },
        { title: 'Column detail.', body: <>When an AI preview or AI bookmark carries column findings, switch its banner from <em>Objects</em> to <em>Detail</em> to see the traced columns on the graph.</> },
        { title: 'Recall an analysis.', body: <>With an AI bookmark applied, ask &quot;what did you find about X?&quot; to recall the saved run instead of repeating it.</> },
        { title: 'Use context questions.', body: <>Try &quot;what am I looking at?&quot; or &quot;what&apos;s filtered out?&quot;.</> },
        { title: 'Use exact names.', body: <>Prefer <code>Sales.SalesOrderDetail</code> over generic table descriptions.</> },
        { title: 'Customize format.', body: <>Run <em>Data Lineage: Create AI Output Templates</em> from the Command Palette. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/AI_PROMPTS.md" openExternal={openExternal}>Guide ↗</ExtLink></> },
      ]}
      footer={<>Turn the chat panel off with <code>dataLineageViz.ai.enabled</code> in VS Code Settings, then reload the window.</>}
    /> : <TabAI title="AI chat is disabled" intro={<>To use chat, enable <code>dataLineageViz.ai.enabled</code> in VS Code Settings, then reload the window.</>} />,
    openSettings: host.actions?.openSettings ? () => host.post({ type: 'open-settings' }) : undefined,
    analysisSettings: <>Thresholds are configurable — search <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">dataLineageViz.analysis</code> in VS Code Settings.</>,
    shortcutLink: openExternal ? <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md#keyboard-shortcuts" openExternal={openExternal}>Also listed in the docs ↗</ExtLink> : undefined,
    documentation: openExternal ? <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md" openExternal={openExternal}>Full documentation on GitHub ↗</ExtLink> : undefined,
    links: openExternal ? <>
      <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/issues" openExternal={openExternal}>Found a bug?</ExtLink>
      <ExtLink url="https://marketplace.visualstudio.com/items?itemName=datahelper-chwagner.data-lineage-viz&ssr=false#review-details" openExternal={openExternal}>★ Leave a review</ExtLink>
      <ExtLink url="https://www.linkedin.com/in/christian-wagner-11aa8614b" openExternal={openExternal}>LinkedIn</ExtLink>
    </> : undefined,
  };
}
