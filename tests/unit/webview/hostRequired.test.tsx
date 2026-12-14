// @vitest-environment jsdom
/** A component outside any host provider fails loudly, not through a hidden global host. */
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { useHost } from '../../../src/contexts/HostContext';

function Probe() {
  useHost();
  return null;
}

describe('useHost', () => {
  it('throws without a HostContext provider', () => {
    expect(() => renderToString(<Probe />)).toThrow(/HostContext/);
  });
});
