import type { ReactNode } from 'react';
import { FeatureCard, IconPath, SectionHeader } from './HelpModal';

const TOOLS = 'M11.42 15.17 17.25 21A2.652 2.652 0 0 0 21 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 1 1-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 0 0 4.486-6.336l-3.276 3.277a3.004 3.004 0 0 1-2.25-2.25l3.276-3.276a4.5 4.5 0 0 0-6.336 4.486c.049.58.025 1.192-.14 1.743';

type Item = { title: string; body: ReactNode };
type Intro = { title: string; intro: ReactNode };

/** Renders source instructions and only the optional topics supplied by the host. */
export function TabDatabase({ title, intro, steps, profiling, platforms, customization }: Intro & {
  steps?: readonly Item[];
  profiling?: Item & { note?: ReactNode; details?: ReactNode };
  platforms?: Item;
  customization?: { title: string; cards: readonly Item[]; footer?: ReactNode };
}) {
  return (
    <div className="space-y-5">
      <section>
        <SectionHeader icon={<IconPath d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 0v3.75m-16.5-3.75v3.75m16.5 0v3.75C20.25 16.153 16.556 18 12 18s-8.25-1.847-8.25-4.125v-3.75m16.5 0c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" />} title={title} />
        <p className="text-sm ln-text-muted mb-2">{intro}</p>
        {!!steps?.length && <div className="grid grid-cols-2 gap-2">
          {steps.map((step, index) => (
            <div key={step.title} className="rounded-lg p-3 ln-help-analysis-card">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-bold ln-text-link">{index + 1}</span>
                <span className="text-sm font-semibold ln-text">{step.title}</span>
              </div>
              <p className="text-xs ln-text-muted">{step.body}</p>
            </div>
          ))}
        </div>}
      </section>

      {profiling && <section>
        <SectionHeader icon={<IconPath d="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5M9 11.25v1.5M12 9v3.75m3-6v6" />} title={profiling.title} />
        <p className="text-sm ln-text-muted">{profiling.body}</p>
        {profiling.note && <p className="text-xs ln-text-muted mt-1.5">{profiling.note}</p>}
        {profiling.details && <p className="text-xs ln-text-muted mt-2">{profiling.details}</p>}
      </section>}

      {platforms && <section>
        <SectionHeader icon={<IconPath d="M5.25 14.25h13.5m-13.5 0a3 3 0 0 1-3-3m3 3a3 3 0 1 0 6 0m-6 0H3m16.5 0a3 3 0 0 0 3-3m-3 3a3 3 0 1 1-6 0m6 0h1.5m-7.5 0v-8.25m0 8.25a3 3 0 0 1-3-3V6m3 8.25H6" />} title={platforms.title} />
        <p className="text-sm ln-text-muted">{platforms.body}</p>
      </section>}

      {customization && <section>
        <SectionHeader icon={<IconPath d={TOOLS} />} title={customization.title} />
        <div className="grid grid-cols-2 gap-2 text-xs ln-text-muted">
          {customization.cards.map(card => (
            <div key={card.title} className="rounded-lg p-2.5 ln-help-analysis-card">
              <span className="font-semibold ln-text">{card.title}</span>
              <p className="mt-0.5">{card.body}</p>
            </div>
          ))}
        </div>
        {customization.footer && <p className="mt-2 text-xs ln-text-muted">{customization.footer}</p>}
      </section>}
    </div>
  );
}

type Feature = { title: string; desc: string };

/** Renders AI setup, feature cards and guidance using the host's supported actions. */
export function TabAI({ title, intro, usage, scope, tools, models, tipsTitle = 'Tips', tips, footer }: Intro & {
  usage?: ReactNode;
  scope?: ReactNode;
  tools?: Feature;
  models?: Feature;
  tipsTitle?: string;
  tips?: readonly Item[];
  footer?: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div className="rounded-lg p-4 ln-help-analysis-card">
        <div className="flex items-center gap-2 mb-3">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4 ln-text-link shrink-0">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09ZM18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z" />
          </svg>
          <h3 className="text-sm font-semibold ln-text">{title}</h3>
        </div>
        <p className="text-sm mb-3 ln-text-muted">{intro}</p>
        {usage && <p className="text-xs mt-3 ln-text-muted">{usage}</p>}
        {scope && <p className="text-xs mt-3 ln-text-muted">{scope}</p>}
      </div>
      {(tools || models) && <div className="grid grid-cols-2 gap-2">
        {tools && <FeatureCard icon={TOOLS} {...tools} />}
        {models && <FeatureCard icon="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5m.75-9 3-3 2.148 2.148A12.061 12.061 0 0 1 16.5 7.605" {...models} />}
      </div>}
      {!!tips?.length && <div className="rounded-lg p-3 ln-help-analysis-card">
        <p className="text-xs font-semibold ln-text mb-1.5">{tipsTitle}</p>
        <ul className="text-xs ln-text-muted space-y-1 list-disc pl-4">
          {tips.map(tip => (
            <li key={tip.title}><span className="font-medium ln-text">{tip.title}</span> {tip.body}</li>
          ))}
        </ul>
      </div>}
      {footer && <p className="text-xs ln-text-muted">{footer}</p>}
    </div>
  );
}
