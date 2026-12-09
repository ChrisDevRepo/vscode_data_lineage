/**
 * The ChatGPT sign-in's stored session: a value that is no JSON or of the wrong shape ends in one
 * coded error for a token request or sign-out, which write nothing; an explicit sign-in replaces
 * the value and logs a sanitized warning.
 */
import { describe, expect, it, vi } from 'vitest';
import { ModelPortError } from '../../../src/ai/model/modelPort';
import { ChatgptSignIn } from '../../../src/host-vscode/chatgptSignIn';
import type { Logger } from '../../../src/utils/log';

const browser = vi.hoisted(() => ({ opened: () => {} }));
vi.mock('vscode', () => ({
  Uri: { parse: (value: string) => value },
  env: { openExternal: async () => { browser.opened(); return true; } },
}));

function signInOf(saved: string) {
  const store = vi.fn(async () => {});
  const error = vi.fn();
  const warn = vi.fn();
  const secrets = { get: async () => saved, store, delete: async () => {} };
  return { error, warn, store, signIn: new ChatgptSignIn(secrets, { error, warn, info: vi.fn(), debug: vi.fn() } as unknown as Logger) };
}

describe('ChatgptSignIn stored session', () => {
  it.each([['no JSON', 'not json'], ['no host id', JSON.stringify({ clientId: 'c', accessToken: 'a' })]])(
    'reads %s as one coded error, logs it and writes nothing',
    async (_name, saved) => {
      const { signIn, error, store } = signInOf(saved);
      await expect(signIn.accessToken()).rejects.toMatchObject({ code: 'no_permission' });
      await expect(signIn.accessToken()).rejects.toBeInstanceOf(ModelPortError);
      expect(error).toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    },
  );

  it('signs out with the same coded error and writes nothing', async () => {
    const { signIn, store } = signInOf('not json');
    await expect(signIn.signOut()).rejects.toMatchObject({ code: 'no_permission' });
    expect(store).not.toHaveBeenCalled();
  });

  it('an explicit sign-in replaces an unreadable value: a warning, no coded error', async () => {
    const { signIn, warn, error } = signInOf(JSON.stringify({ clientId: 'c', accessToken: 'Bearer abc123def456' }));
    const cancel = new AbortController();
    browser.opened = () => queueMicrotask(() => cancel.abort()); // the user cancels once the browser is open
    await expect(signIn.signIn(cancel.signal)).rejects.toThrow('The ChatGPT sign-in was cancelled.');
    expect(error).toHaveBeenCalledTimes(1); // the cancelled sign-in's own line, not the unreadable store
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('is replaced');
    expect(warn.mock.calls[0][0]).not.toContain('abc123def456');
  });
});
