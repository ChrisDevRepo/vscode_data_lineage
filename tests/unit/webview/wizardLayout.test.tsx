// @vitest-environment jsdom
// Checks that wizard layout, logo sizing, and typography expose public CSS custom properties.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { CatalogOnboarding } from '../../../src/components/CatalogOnboarding';
import type { SchemaInfo } from '../../../src/engine/types';

const emptyTypes = { table: 4, view: 0, procedure: 0, function: 0, external: 0 };

function makeSchemas(count: number): SchemaInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    name: i === 0 ? 'sales' : `schema_${i}`,
    nodeCount: 4,
    types: emptyTypes,
  }));
}

function renderCatalog(schemas: SchemaInfo[], opts: { fillHeight?: boolean; busy?: boolean } = {}) {
  const mount = document.createElement('div');
  mount.innerHTML = renderToStaticMarkup(
    <CatalogOnboarding
      fillHeight={opts.fillHeight}
      busy={opts.busy}
      sourceKey="catalog"
      logoUri="logo.svg"
      maxNodes={100}
      sourcePicker={() => <span>Catalog</span>}
      onPreviewSource={() => {}}
      onLoadSchemas={() => {}}
      onBack={() => {}}
      onCancel={() => {}}
      preview={{ totalObjects: schemas.length * 4, schemas }}
    />,
  );
  return mount;
}

it.each([undefined, true])('exposes inherited catalog layout and logo sizing controls with fillHeight=%s', fillHeight => {
  const mount = renderCatalog(makeSchemas(1), { fillHeight });
  const logo = mount.querySelector('img')!;
  const list = mount.querySelector('input[type="checkbox"]')!.closest<HTMLElement>('.overflow-y-auto')!;
  expect(logo.parentElement!.style.display).toBe('var(--ln-wizard-logo-display, flex)');
  expect(logo.style.width).toBe('var(--ln-wizard-logo-width, auto)');
  expect(logo.style.maxHeight).toBe('var(--ln-wizard-logo-max-height, 2.5rem)');
  expect(logo.classList.contains('max-h-10')).toBe(false);
  expect(logo.classList.contains('w-auto')).toBe(false);
  const panel = logo.closest<HTMLElement>('.ln-panel')!;
  expect(panel.classList.contains('ln-wizard-fill')).toBe(Boolean(fillHeight));
  expect(panel.style.maxWidth).toBe('var(--ln-wizard-max-width, 28rem)');
  expect(panel.querySelector('.ln-wizard-body > .ln-schema-selector > .ln-schema-list')).toBe(list);
  expect(list.style.height).toBe('var(--ln-schema-list-height, 13rem)');
});

it('exposes typography tokens across onboarding, selector, and schema step elements', () => {
  const mount = renderCatalog(makeSchemas(6), { busy: true });
  const buttons = [...mount.querySelectorAll('button')];
  const byText = (selector: string, text: string) =>
    [...mount.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent?.trim() === text)!;

  const backButton = byText('button', 'Back');
  const cancelButton = byText('button', 'Cancel');
  const schemasLabel = byText('label', 'Schemas');
  const searchInput = mount.querySelector<HTMLInputElement>('input[type="text"]')!;
  const allButton = byText('button', 'All');
  const divider = byText('span', '|');
  const noneButton = byText('button', 'None');
  const schemaName = byText('span', 'sales');
  const nodeCount = byText('span', '4');
  const selectedCount = byText('div', '24 objects selected');

  expect(buttons).toContain(backButton);
  expect(buttons).toContain(cancelButton);

  for (const el of [backButton, cancelButton, schemasLabel, searchInput, schemaName, selectedCount]) {
    expect(el.style.fontSize).toBe('var(--ln-wizard-font-size, 0.75rem)');
    expect(el.classList.contains('text-xs')).toBe(false);
  }
  expect(selectedCount.style.color).toBe('var(--ln-wizard-fg-dim)');

  for (const el of [allButton, divider, noneButton, nodeCount]) {
    expect(el.style.fontSize).toBe('var(--ln-font-size-xs, 10px)');
    expect(el.classList.contains('text-[10px]')).toBe(false);
  }

  expect(mount.querySelector('.text-xs')).toBeNull();
  expect(mount.querySelector('.text-\\[10px\\]')).toBeNull();
});

it('exposes typography token on empty schema message banner', () => {
  const mount = renderCatalog([]);
  const emptyBanner = mount.querySelector<HTMLElement>('.ln-status-warning')!;
  expect(emptyBanner.textContent).toBe('No schemas found.');
  expect(emptyBanner.style.fontSize).toBe('var(--ln-wizard-font-size, 0.75rem)');
  expect(emptyBanner.classList.contains('text-xs')).toBe(false);
});
