import type { ReactNode } from 'react';
import type { SchemaPreview } from '../engine/types';
import { CatalogSchemaStep } from './CatalogSchemaStep';
import { Button } from './ui/Button';
import { StatusMessage, type StatusMessageProps } from './ui/StatusMessage';
import { WizardPanel } from './ui/WizardPanel';

export interface CatalogOnboardingProps<Source> {
  /** Stable identity of the source whose preview is being requested or displayed. */
  sourceKey: string | null;
  /** The accepted preview for this source. Hosts discard results from superseded requests. */
  preview: SchemaPreview | null;
  /** Last submitted selection when returning to an interrupted load. */
  initialSelectedSchemas?: ReadonlySet<string>;
  sourcePicker: (previewSource: (source: Source) => void) => ReactNode;
  details?: (selectedSchemas: ReadonlySet<string>) => ReactNode;
  busy?: boolean;
  status?: StatusMessageProps | null;
  notice?: string | null;
  logoUri?: string;
  /** Expand the schema list into the remaining height of a bounded host pane. */
  fillHeight?: boolean;
  maxNodes: number;
  loadLabel?: string;
  emptyMessage?: string;
  formatLimitMessage?: (count: number, limit: number) => string;
  onPreviewSource: (source: Source) => void;
  onLoadSchemas: (schemas: Set<string>) => void;
  onBack: () => void;
  onCancel: () => void;
}

/** Composes the project wizard's source controls and load action with catalog selection. */
export function CatalogOnboarding<Source>({
  sourceKey, preview, initialSelectedSchemas, sourcePicker, details, busy = false, status, notice,
  logoUri, fillHeight, maxNodes, loadLabel = 'Load schemas', emptyMessage, formatLimitMessage,
  onPreviewSource, onLoadSchemas, onBack, onCancel,
}: CatalogOnboardingProps<Source>) {
  const navigation = (
    <div className="flex items-center justify-between">
      <button type="button" onClick={onBack}
        className="flex items-center gap-1 hover:underline ln-text-link"
        style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }}>
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2}
          stroke="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round"
            d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18" />
        </svg>
        Back
      </button>
      {busy && (
        <button type="button" className="hover:underline ln-text-link"
          style={{ fontSize: 'var(--ln-wizard-font-size, 0.75rem)' }} onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
  );

  return (
    <CatalogSchemaStep sourceKey={sourceKey} preview={preview} maxNodes={maxNodes}
      savedSelection={initialSelectedSchemas} emptyMessage={emptyMessage}
      formatLimitMessage={formatLimitMessage}>
      {(selection, content) => {
        const footer = selection && (
          <Button type="button" variant="primary" className="w-full"
            disabled={busy || selection.selectedSchemas.size === 0 || selection.overLimit ||
              status?.type === 'error'}
            onClick={() => onLoadSchemas(new Set(selection.selectedSchemas))}>
            {loadLabel}
          </Button>
        );
        return (
          <WizardPanel fillHeight={fillHeight} logoUri={logoUri} navigation={navigation} footer={footer}>
            {notice && <StatusMessage text={notice} type="info" />}
            {sourcePicker(onPreviewSource)}
            {status && <StatusMessage {...status} />}
            {selection && details?.(selection.selectedSchemas)}
            {content}
          </WizardPanel>
        );
      }}
    </CatalogSchemaStep>
  );
}
