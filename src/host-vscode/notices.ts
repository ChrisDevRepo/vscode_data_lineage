import * as vscode from 'vscode';
import type { Notifier } from '../ports';
import type { Logger } from '../utils/log';
import { createNotices } from '../utils/notifications';

/** The VS Code toasts behind the {@link Notifier} port. */
export const vscodeNotifier: Notifier = {
  info: (message) => vscode.window.showInformationMessage(message),
  warning: (message) => vscode.window.showWarningMessage(message),
  error: (message) => vscode.window.showErrorMessage(message),
};

export const { notifyError, notifyErrorOnce, notifyInfo, notifyWarning, notifyWarningOnce } = createNotices(vscodeNotifier);

/** Warns once that a custom config file was not used and the built-in defaults apply. */
export function warnBuiltInFallback(
  logger: Logger,
  operation: string,
  message: string,
  setting: string,
  path: string,
  reason: string,
): void {
  notifyWarningOnce(logger, operation, message, { reason, path, setting, fallback: 'built-in defaults' });
}
