import { basename } from 'node:path';
import * as vscode from 'vscode';
import { createConfigLoader } from '../configLoader';
import type { Logger } from '../utils/log';
import { vscodeNotifier } from './notices';
import { persistAbsolutePath, resolveWorkspacePath } from './paths';

/** Resolves the core loader's YAML sources against this extension and workspace. */
export function vscodeConfigLoader(extensionUri: vscode.Uri, logger: Logger) {
  const file = (uri: vscode.Uri) => ({
    path: uri.fsPath,
    read: async () => new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)),
  });
  return createConfigLoader({
    bundled: name => file(vscode.Uri.joinPath(extensionUri, 'assets', name)),
    custom: setting => {
      const path = vscode.workspace.getConfiguration('dataLineageViz').get<string>(setting, '');
      if (!path) return;
      const resolved = resolveWorkspacePath(path);
      if (!resolved && !vscode.workspace.isTrusted) return;
      return {
        path, name: basename(path),
        file: resolved ? file(vscode.Uri.file(resolved)) : undefined,
        remember: resolved ? () => persistAbsolutePath(setting, path, resolved) : undefined,
      };
    },
  }, logger, vscodeNotifier);
}
