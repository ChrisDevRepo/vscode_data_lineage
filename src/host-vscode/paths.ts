import * as vscode from 'vscode';
import * as path from 'path';

/**
 * Resolves a file path against the active workspace: an absolute path is returned as-is, a relative
 * one needs a trusted, open workspace folder, even when the setting came from user preferences.
 */
export function resolveWorkspacePath(filePath: string): string | undefined {
  if (path.isAbsolute(filePath)) return filePath;
  if (!vscode.workspace.isTrusted) return;
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? path.join(folder.uri.fsPath, filePath) : undefined;
}

/**
 * Replaces a relative setting value with its resolved absolute path in the configuration target
 * that holds it, so the setting stays valid if the workspace context changes.
 *
 * @param originalValue - The raw configured value.
 */
export async function persistAbsolutePath(
  settingKey: string,
  originalValue: string,
  resolvedAbsolute: string,
): Promise<void> {
  if (!vscode.workspace.isTrusted || path.isAbsolute(originalValue)) return;

  const cfg = vscode.workspace.getConfiguration('dataLineageViz');
  const inspection = cfg.inspect<string>(settingKey);
  if (!inspection) return;

  if (inspection.workspaceFolderValue !== undefined) {
    await cfg.update(settingKey, resolvedAbsolute, vscode.ConfigurationTarget.WorkspaceFolder);
  } else if (inspection.workspaceValue !== undefined) {
    await cfg.update(settingKey, resolvedAbsolute, vscode.ConfigurationTarget.Workspace);
  } else if (inspection.globalValue !== undefined) {
    await cfg.update(settingKey, resolvedAbsolute, vscode.ConfigurationTarget.Global);
  }
}
