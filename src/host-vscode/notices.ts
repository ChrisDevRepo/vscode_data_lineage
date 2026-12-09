import * as vscode from 'vscode';
import type { Notifier } from '../ports';
import { createNotices } from '../utils/notifications';

/** The VS Code toasts behind the {@link Notifier} port. */
export const vscodeNotifier: Notifier = {
  info: (message) => vscode.window.showInformationMessage(message),
  warning: (message) => vscode.window.showWarningMessage(message),
  error: (message) => vscode.window.showErrorMessage(message),
};

export const { notifyError, notifyErrorOnce, notifyInfo, notifyWarning, notifyWarningOnce } = createNotices(vscodeNotifier);
