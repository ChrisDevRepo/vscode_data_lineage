// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HostContext } from '../../../src/contexts/HostContext';
import { DetailApp } from '../../../src/detail/DetailApp';
import { BRIDGE_PROTOCOL_VERSION } from '../../../src/engine/shared/bridgeContract';
import type { HostTransport } from '../../../src/ports';

vi.mock('@monaco-editor/react', () => ({ default: () => null, loader: { config: vi.fn() } }));
vi.mock('monaco-editor/editor/editor.api', () => ({}));
vi.mock('monaco-editor/languages/definitions/sql/register', () => ({}));
vi.mock('monaco-editor/features/folding/register', () => ({}));

it.each([true, false])('posts one close from each detail header with reload support %s', supported => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let deliver: (frame: unknown) => void = () => { throw new Error('Missing detail subscription'); };
  const post = vi.fn();
  const host: HostTransport = {
    actions: { reload: supported },
    subscribe: handler => { deliver = handler; return () => {}; }, post,
    getState: () => undefined, setState: () => {},
  };
  const mount = document.createElement('div');
  const root = createRoot(mount);
  const config = { isDbMode: false, statsEnabled: false, excludeExternalTables: false,
    standardModeEnabled: false };
  function checkHeader(name: string) {
    const headers = mount.querySelectorAll('header');
    expect(headers).toHaveLength(1);
    expect(headers[0].textContent).toContain(name);
    const buttons = mount.querySelectorAll<HTMLButtonElement>('[aria-label="Close detail panel"]');
    expect(buttons).toHaveLength(1);
    expect(headers[0].contains(buttons[0])).toBe(true);
    post.mockClear();
    act(() => buttons[0].click());
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'close-detail' });
  }
  try {
    act(() => root.render(<HostContext.Provider value={host}><DetailApp /></HostContext.Provider>));
    post.mockClear();
    act(() => deliver({ type: 'detail-clear', protocolVersion: BRIDGE_PROTOCOL_VERSION + 1 }));
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'error', error: `[Detail] Bridge protocol mismatch on "detail-clear": the host sent v${BRIDGE_PROTOCOL_VERSION + 1}, the view expects v${BRIDGE_PROTOCOL_VERSION}.${supported ? ' Reload the view.' : ''}` });
    for (const type of ['table', 'procedure', 'view']) {
      const node = { id: type, name: type, schema: 'dbo', fullName: `dbo.${type}`, type,
        bodyScript: 'SELECT 1', columns: type === 'procedure' ? [] : [{ name: 'Id', type: 'int', nullable: 'NOT NULL',
          extra: '' }], hasColumns: type !== 'procedure' };
      act(() => deliver({ type: 'detail-update', protocolVersion: BRIDGE_PROTOCOL_VERSION, node, config }));
      checkHeader(type);
    }
    const columns = [...mount.querySelectorAll('button')].find(button => button.textContent === 'Columns');
    act(() => columns!.click());
    checkHeader('view');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
