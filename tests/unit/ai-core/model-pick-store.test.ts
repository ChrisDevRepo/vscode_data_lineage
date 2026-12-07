/**
 * The saved model and thinking-level picks: a stored value of the wrong shape is reported and read
 * as no pick, never cast.
 */
import { describe, expect, it, vi } from 'vitest';
import { ModelPickStore } from '../../../src/bridge/modelPickStore';

function storeOf(saved: unknown) {
  const onError = vi.fn();
  return { onError, store: new ModelPickStore({ get: () => saved, update: async () => {} }, 'picks', onError) };
}

describe('ModelPickStore reads', () => {
  it('returns the saved model and levels', () => {
    const { store, onError } = storeOf({ model: 'cl', efforts: { cl: 'high' } });
    expect(store.get()).toEqual({ model: 'cl', efforts: { cl: 'high' } });
    expect(onError).not.toHaveBeenCalled();
  });

  it('reads nothing saved as no pick without a report', () => {
    const { store, onError } = storeOf(undefined);
    expect(store.get()).toEqual({});
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([['a bare model id', 'cl'], ['a list', ['cl']], ['a level that is no string', { efforts: { cl: 2 } }]])(
    'reports %s as a wrong shape and reads no pick',
    (_name, saved) => {
      const { store, onError } = storeOf(saved);
      expect(store.get()).toEqual({});
      expect(onError).toHaveBeenCalledTimes(1);
    },
  );
});
