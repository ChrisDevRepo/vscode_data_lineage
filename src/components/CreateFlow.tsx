import { memo, useId, useMemo, useState } from 'react';
import type { DacpacLoaderState } from '../hooks/useDacpacLoader';
import type { DacpacConnection, DatabaseConnection, StoredConnectionInfo } from '../engine/projectStore';
import { generateProjectName } from '../engine/projectStore';
import { formatObjectLimitMessage } from '../engine/modelFilters';
import { CatalogOnboarding } from './CatalogOnboarding';
import { Spinner } from './ui/Spinner';
import { Tooltip } from './ui/Tooltip';

interface CreateFlowProps {
  loader: DacpacLoaderState;
  initialProjectName: string;
  notice: string | null;
  logoUri?: string;
  maxNodes: number;
  /** The host's name for a setting key in the limit text; absent: the bare key. */
  settingName?: (key: string) => string;
  onBack: () => void;
  onVisualize: (projectName: string, connection: DacpacConnection | null, schemas: Set<string>) => void;
}

type Source = 'dacpac' | 'database';

/** Adapts the editor's source pickers and project creation to catalog onboarding. */
export const CreateFlow = memo(function CreateFlow({
  loader, initialProjectName, notice, logoUri, maxNodes, settingName, onBack, onVisualize,
}: CreateFlowProps) {
  const [projectName, setProjectName] = useState(initialProjectName);
  const projectNameInputId = useId();
  const preview = useMemo(() => {
    if (loader.schemaPreview) return loader.schemaPreview;
    if (!loader.model) return null;
    const { schemas, nodes, identifierCaseSensitive } = loader.model;
    return { schemas, totalObjects: nodes.length, identifierCaseSensitive };
  }, [loader.schemaPreview, loader.model]);

  function fileConnection(schemas: ReadonlySet<string>): DacpacConnection | null {
    return loader.filePath ? {
      type: 'dacpac', path: loader.filePath, displayName: loader.fileName ?? '', schemas: [...schemas],
    } : null;
  }

  function autoName(schemas: ReadonlySet<string>): string {
    if (!loader.fileName) return '';
    const connection: DacpacConnection | DatabaseConnection = fileConnection(schemas) ?? {
      type: 'database', connectionInfo: {} as StoredConnectionInfo, sourceName: loader.fileName,
      schemas: [...schemas],
    };
    return generateProjectName(connection);
  }

  return (
    <CatalogOnboarding<Source>
      sourceKey={loader.filePath ?? loader.fileName}
      preview={preview}
      initialSelectedSchemas={loader.selectedSchemas}
      sourcePicker={pick => <SourcePicker loader={loader} locked={preview !== null} onPick={pick} />}
      details={schemas => (
        <div className="space-y-1">
          <label htmlFor={projectNameInputId} className="text-xs font-medium ln-text">Project name</label>
          <input id={projectNameInputId} type="text" value={projectName || autoName(schemas)}
            onChange={event => setProjectName(event.target.value)}
            placeholder="e.g. AdventureWorks 2026-03-24 14:35"
            className="w-full h-8 px-2 text-sm rounded-sm ln-input" />
        </div>
      )}
      busy={loader.isLoading}
      status={preview ? null : loader.status}
      notice={notice}
      logoUri={logoUri}
      maxNodes={maxNodes}
      loadLabel="Visualize"
      emptyMessage={loader.status?.text ?? 'No schemas found — the file may be empty or damaged.'}
      formatLimitMessage={(count, limit) => formatObjectLimitMessage(count, limit, settingName)}
      onPreviewSource={source => source === 'dacpac' ? loader.openFile() : loader.connectToDatabase()}
      onLoadSchemas={schemas => onVisualize(
        projectName.trim() || autoName(schemas).trim() || loader.fileName || 'Project',
        fileConnection(schemas), schemas,
      )}
      onBack={() => {
        if (loader.isLoading) loader.cancelLoading();
        onBack();
      }}
      onCancel={loader.cancelLoading}
    />
  );
});

function SourcePicker({ loader, locked, onPick }: {
  loader: DacpacLoaderState;
  locked: boolean;
  onPick: (source: Source) => void;
}) {
  const source = loader.filePath ? 'dacpac' : 'database';
  if (locked) {
    return (
      <div className="flex items-center gap-2 px-3 py-2.5 rounded-sm text-sm ln-file-picker"
        style={{ opacity: 0.7, cursor: 'default' }}>
        <SourceIcon source={source} />
        <Tooltip content={loader.filePath ?? loader.fileName} multiline maxWidth={420}
          className="ln-tooltip--wizard" asChild>
          <span className="truncate flex-1">{loader.fileName}</span>
        </Tooltip>
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5}
          stroke="currentColor" className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ln-wizard-fg-dim)' }}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z" />
        </svg>
      </div>
    );
  }

  function option(kind: Source, label: string) {
    return (
      <button type="button"
        className="w-full flex items-center gap-2 px-3 py-2.5 rounded-sm text-sm text-left ln-file-picker ln-list-item"
        onClick={() => onPick(kind)} disabled={loader.isLoading}>
        <SourceIcon source={kind} />
        <span className="truncate">{(kind === source && loader.fileName) || label}</span>
        {loader.isLoading && loader.loadingContext === kind && <Spinner className="w-4 h-4 ml-auto shrink-0" />}
      </button>
    );
  }

  return (
    <div className="space-y-2">
      {option('dacpac', 'Open .dacpac file…')}
      <div className="flex items-center gap-2">
        <div className="flex-1 ln-border-top" />
        <span className="text-xs ln-text-muted">or</span>
        <div className="flex-1 ln-border-top" />
      </div>
      {option('database', 'Connect to database…')}
    </div>
  );
}

function SourceIcon({ source }: { source: Source }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5}
      stroke="currentColor" className="w-4 h-4 shrink-0" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d={source === 'dacpac'
        ? 'M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z'
        : 'M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 5.625c0 2.278-3.694 4.125-8.25 4.125S3.75 14.278 3.75 12'} />
    </svg>
  );
}
