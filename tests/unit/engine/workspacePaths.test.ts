import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { persistAbsolutePath, resolveWorkspacePath } from '../../../src/host-vscode/paths';

const host = vi.hoisted(() => ({ trusted: false, update: vi.fn(), folder: { fsPath: '' } }));
vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: {
    get isTrusted() { return host.trusted; },
    workspaceFolders: [{ uri: host.folder }],
    getConfiguration: () => ({
      inspect: () => ({ globalValue: 'rules.yaml' }),
      update: host.update,
    }),
  },
}));

it('only a trusted folder may supply or persist the base of a relative YAML setting', async () => {
  host.folder.fsPath = resolve('/project');
  const file = resolve(host.folder.fsPath, 'rules.yaml');
  const save = () => persistAbsolutePath('parseRulesFile', 'rules.yaml', file);
  expect(resolveWorkspacePath(file)).toBe(file);
  expect.soft(resolveWorkspacePath('rules.yaml')).toBeUndefined();
  await save();
  expect.soft(host.update).not.toHaveBeenCalled();

  host.trusted = true;
  expect(resolveWorkspacePath('rules.yaml')).toBe(file);
  await save();
  expect(host.update).toHaveBeenCalledWith('parseRulesFile', file, 1);
});
