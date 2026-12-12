import { FeatureCard, IconPath, SectionHeader, type HelpContent } from '../../components/HelpModal';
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


function TabDatabase({ openExternal }: { openExternal: (url: string) => void }) {
  return (
    <div className="space-y-5">
      <section>
        <SectionHeader
          icon={<IconPath d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 0v3.75m-16.5-3.75v3.75m16.5 0v3.75C20.25 16.153 16.556 18 12 18s-8.25-1.847-8.25-4.125v-3.75m16.5 0c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" />}
          title="Import"
        />
        <p className="text-sm ln-text-muted mb-2">
          Database import needs a connection (<strong>Add Database Connection</strong>) and <code>VIEW DEFINITION</code> permission on the database. A <code>.dacpac</code> needs neither.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg p-3 ln-help-analysis-card">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-bold ln-text-link">1</span>
              <span className="text-sm font-semibold ln-text">Schema Scan</span>
            </div>
            <p className="text-xs ln-text-muted">Lightweight scan of all schemas and object counts — select which to load.</p>
          </div>
          <div className="rounded-lg p-3 ln-help-analysis-card">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-xs font-bold ln-text-link">2</span>
              <span className="text-sm font-semibold ln-text">Full Import</span>
            </div>
            <p className="text-xs ln-text-muted">Loads DDL bodies and dependency edges for selected schemas only.</p>
          </div>
        </div>
      </section>

      <section>
        <SectionHeader
          icon={<IconPath d="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5M9 11.25v1.5M12 9v3.75m3-6v6" />}
          title="Table Profiling"
        />
        <p className="text-sm ln-text-muted">
          On-demand column statistics: row count, nulls, distinct counts, completeness and uniqueness (Quick); plus min/max, averages and string lengths (Standard).
        </p>
        <p className="text-xs ln-text-muted mt-1.5">
          Runs only on explicit click via a separate database connection. Large tables are sampled. External tables are skipped by default.
        </p>
        <p className="text-xs ln-text-muted mt-2">
          At Debug log level, <code>View → Output → Data Lineage Viz</code> shows each statement (first 300 characters).{' '}
          <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PROFILING_PATTERNS.md" openExternal={openExternal}>Profiling patterns guide ↗</ExtLink>
        </p>
      </section>

      <section>
        <SectionHeader
          icon={<IconPath d="M5.25 14.25h13.5m-13.5 0a3 3 0 0 1-3-3m3 3a3 3 0 1 0 6 0m-6 0H3m16.5 0a3 3 0 0 0 3-3m-3 3a3 3 0 1 1-6 0m6 0h1.5m-7.5 0v-8.25m0 8.25a3 3 0 0 1-3-3V6m3 8.25H6" />}
          title="Platforms"
        />
        <p className="text-sm ln-text-muted">
          SQL Server 2016 or later, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported.
        </p>
      </section>

      <section>
        <SectionHeader
          icon={<IconPath d="M11.42 15.17 17.25 21A2.652 2.652 0 0 0 21 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 1 1-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 0 0 4.486-6.336l-3.276 3.277a3.004 3.004 0 0 1-2.25-2.25l3.276-3.276a4.5 4.5 0 0 0-6.336 4.486c.049.58.025 1.192-.14 1.743" />}
          title="Customization"
        />
        <div className="grid grid-cols-2 gap-2 text-xs ln-text-muted">
          <div className="rounded-lg p-2.5 ln-help-analysis-card">
            <span className="font-semibold ln-text">DMV Queries</span>
            <p className="mt-0.5">Customize the SQL used for database import.{' '}
              <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/DMV_QUERIES.md" openExternal={openExternal}>Guide ↗</ExtLink>
            </p>
          </div>
          <div className="rounded-lg p-2.5 ln-help-analysis-card">
            <span className="font-semibold ln-text">Parse Rules</span>
            <p className="mt-0.5">Customize the regex rules that extract dependencies from SQL bodies.{' '}
              <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/PARSE_RULES.md" openExternal={openExternal}>Guide ↗</ExtLink>
            </p>
          </div>
        </div>
        <p className="mt-2 text-xs ln-text-muted">
          Search <code className="font-mono px-1 py-0.5 rounded-sm ln-kbd">dataLineageViz</code> in VS Code Settings for all options, described in the{' '}
          <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/FEATURES.md#settings-reference" openExternal={openExternal}>settings reference ↗</ExtLink>.
        </p>
      </section>
    </div>
  );
}


function TabAI({ openExternal }: { openExternal: (url: string) => void }) {
  return (
    <div className="space-y-4">
      <div className="rounded-lg p-4 ln-help-analysis-card">
        <div className="flex items-center gap-2 mb-3">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4 ln-text-link shrink-0">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09ZM18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z" />
          </svg>
          <h3 className="text-sm font-semibold ln-text">AI models</h3>
        </div>
        <p className="text-sm mb-3 ln-text-muted">
          The chat uses the models VS Code provides (Copilot plan models, models added with <em>Chat: Manage Language Models</em>, or a provider extension). To use your own, run <span className="font-bold font-mono ln-text-link">Data Lineage: Add AI Model</span> (or <strong>Add model</strong> in the chat) and choose <strong>Azure AI Foundry</strong>, <strong>OpenAI</strong>, <strong>Anthropic</strong> or <strong>Other OpenAI-compatible</strong>. Azure AI Foundry and Anthropic use API keys. OpenAI accepts a key or Sign in with ChatGPT. The wizard tests the connection before it saves. Models are kept in <code>dataLineageViz.ai.models</code>; a key is kept in VS Code secret storage, never in settings.
        </p>
        <p className="text-xs mt-3 ln-text-muted">Open the chat with <strong>Chat</strong> on the right edge of the graph. Type <code>/</code> for <code>/search</code>, <code>/trace</code> and <code>/clear</code>; pick a model in the composer. Use <strong>Thinking</strong> beside the picker when the model offers it.</p>
        <p className="text-xs mt-3 ln-text-muted">The lineage tools read only the loaded graph and are inactive when none is loaded.</p>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <FeatureCard
          icon="M11.42 15.17 17.25 21A2.652 2.652 0 0 0 21 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 1 1-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 0 0 4.486-6.336l-3.276 3.277a3.004 3.004 0 0 1-2.25-2.25l3.276-3.276a4.5 4.5 0 0 0-6.336 4.486c.049.58.025 1.192-.14 1.743"
          title="Built-in Tools"
          desc="Tools for object search, DDL, columns, graph patterns and the on-screen view, plus a hop-by-hop deep analysis with column tracing."
        />
        <FeatureCard
          icon="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5m.75-9 3-3 2.148 2.148A12.061 12.061 0 0 1 16.5 7.605"
          title="Any Model"
          desc="Any model VS Code provides, Azure AI Foundry, OpenAI, Anthropic, or any other OpenAI-compatible endpoint. Context is budgeted to the entry's input window."
        />
      </div>

      <div className="rounded-lg p-3 ln-help-analysis-card">
        <p className="text-xs font-semibold ln-text mb-1.5">Tips</p>
        <ul className="text-xs ln-text-muted space-y-1 list-disc pl-4">
          <li><span className="font-medium ln-text">AI lineage guidance.</span> Ask the assistant where a field comes from, then verify with your database DDL.</li>
          <li><span className="font-medium ln-text">Trace a column.</span> Ask &quot;where does <code>TotalDue</code> on <code>Sales.SalesOrderHeader</code> come from?&quot; — triggers column-level tracing through views and procedures.</li>
          <li><span className="font-medium ln-text">Create a focused view.</span> Ask to see an object&apos;s lineage as a graph, then choose <em>Save as Bookmark</em> on the AI Preview.</li>
          <li><span className="font-medium ln-text">Refine a plan.</span> Before a deep analysis runs, the approval card offers <em>Approve</em>, <em>Refine</em> or <em>Cancel</em>; <em>Show full plan</em> lists every object. With <em>Refine</em>, describe the change, for example &quot;go upstream only&quot;, then choose <em>Send change</em>.</li>
          <li><span className="font-medium ln-text">Column detail.</span> When an AI preview or AI bookmark carries column findings, switch its banner from <em>Objects</em> to <em>Detail</em> to see the traced columns on the graph.</li>
          <li><span className="font-medium ln-text">Recall an analysis.</span> With an AI bookmark applied, ask &quot;what did you find about X?&quot; to recall the saved run instead of repeating it.</li>
          <li><span className="font-medium ln-text">Use context questions.</span> Try &quot;what am I looking at?&quot; or &quot;what&apos;s filtered out?&quot;.</li>
          <li><span className="font-medium ln-text">Use exact names.</span> Prefer <code>Sales.SalesOrderDetail</code> over generic table descriptions.</li>
          <li><span className="font-medium ln-text">Customize format.</span> Command Palette → <em>Create AI Output Templates</em>. <ExtLink url="https://github.com/ChrisDevRepo/vscode_data_lineage/blob/main/docs/AI_PROMPTS.md" openExternal={openExternal}>Guide ↗</ExtLink></li>
        </ul>
      </div>

      <p className="text-xs ln-text-muted">
        Turn the chat panel off with <code>dataLineageViz.ai.enabled</code> in VS Code Settings, then reload the window.
      </p>
    </div>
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
    sources: { label: 'Database', body: <TabDatabase openExternal={openExternal} /> },
    ai: <TabAI openExternal={openExternal} />,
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
