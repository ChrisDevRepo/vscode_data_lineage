import { type ReactNode } from 'react';

interface WizardPanelProps {
  children: ReactNode;
  footer?: ReactNode;
  logoUri?: string;
}

/**
 * Shared shell for wizard screens: dark, centered panel with a logo header, wrapping `children`
 * with an optional pinned footer.
 */
export function WizardPanel({ children, footer, logoUri }: WizardPanelProps) {
  return (
    <div className="min-h-screen flex items-center justify-center p-4 ln-start-screen">
      <div className="w-full max-w-md ln-panel flex flex-col" style={{ borderRadius: 6, minHeight: 360 }}>
        {logoUri && <div className="flex items-center justify-center px-4 py-4 ln-border-bottom shrink-0">
          <img
            src={logoUri}
            alt="Data Lineage Viz"
            className="h-10 w-auto"
            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
          />
        </div>}
        <div className="px-4 py-4 space-y-4 flex-1 overflow-y-auto">
          {children}
        </div>
        {footer && (
          <div className="px-4 pb-4 pt-2 ln-border-top shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
