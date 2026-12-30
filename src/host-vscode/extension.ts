import * as vscode from 'vscode';
import { Logger } from '../utils/log';
import { notifyError } from './notices';
import { OUTPUT_CHANNEL_NAME, OUTPUT_POINTER } from './outputChannel';
import { SidebarProvider } from './sidebarProvider';

type ExtensionRuntime = typeof import('./extensionRuntime').default;

let runtime: ExtensionRuntime | undefined;

/** VS Code extension entry point. Returns what {@link activateRuntime} returns. */
export async function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('dataLineageViz.quickActions', new SidebarProvider()),
  );

  try {
    runtime = (await import('./extensionRuntime.js')).default;
  } catch (err) {
    // The runtime, which owns the channel, did not load.
    const channel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
    context.subscriptions.push(channel);
    notifyError(
      Logger.create(channel, 'Config'),
      'Load runtime bundle',
      `Data Lineage could not load its runtime bundle. Reinstall the extension — ${OUTPUT_POINTER}.`,
      err,
    );
    throw err;
  }
  return runtime.activateRuntime(context);
}

export async function deactivate(): Promise<void> {
  await runtime?.deactivate();
}
