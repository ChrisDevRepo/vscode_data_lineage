import { type ReactNode } from 'react';

/** Host content in display and keyboard order, with an optional logo above the title. */
export interface WizardPanelProps {
  title?: ReactNode;
  navigation?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  logoUri?: string;
  logoAlt?: string;
}

/** Centers the host's wizard content and keeps its footer below the scrollable body. */
export function WizardPanel({
  title, navigation, children, footer, logoUri, logoAlt = 'Data Lineage Viz',
}: WizardPanelProps) {
  return (
    <div className="h-full overflow-y-auto flex items-center justify-center p-4 ln-start-screen">
      <div className="w-full max-w-md max-h-full my-auto ln-panel flex flex-col" style={{ borderRadius: 6, minHeight: 'min(360px, 100%)' }}>
        {logoUri && <div className="flex items-center justify-center px-4 py-4 ln-border-bottom shrink-0">
          <img
            src={logoUri}
            alt={logoAlt}
            className="max-h-10 max-w-full h-auto w-auto object-contain"
            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
          />
        </div>}
        <div className="px-4 py-4 space-y-4 flex-1 overflow-y-auto">
          {title}
          {navigation}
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
