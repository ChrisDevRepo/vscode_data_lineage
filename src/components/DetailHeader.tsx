import type { ReactNode } from 'react';
import { CloseIcon } from './ui/CloseIcon';
import { Tooltip } from './ui/Tooltip';

/** Object details always expose one header and one keyboard-accessible close action. */
export function DetailHeader({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return (
    <header className="flex items-center justify-between shrink-0"
      style={{ padding: '6px 12px', background: 'var(--ln-sidebar-header-bg)',
        borderBottom: '1px solid var(--ln-border)' }}>
      {children}
      <Tooltip content="Close" asChild>
        <button type="button" onClick={onClose} aria-label="Close detail panel"
          className="opacity-60 hover:opacity-100 cursor-pointer shrink-0 ml-2"
          style={{ color: 'var(--ln-fg)', background: 'none', border: 'none', padding: 0 }}>
          <CloseIcon className="w-3.5 h-3.5" />
        </button>
      </Tooltip>
    </header>
  );
}
