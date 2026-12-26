/**
 * Lets worker threads start in a debugged Extension Development Host.
 *
 * VS Code launches that host with `--inspect-brk`, which its worker threads inherit: each one
 * waits for a debugger that never attaches to it. One of them is VS Code's own "System
 * certificate loader", which the first `fetch` waits for, so without this no request of the
 * extension host ever gets out (seen in VS Code 1.151.1 on macOS).
 */
import * as inspector from 'node:inspector';

import * as vscode from 'vscode';

/** Release every worker thread, running or started later, from waiting for a debugger. */
export function releaseWaitingWorkers(): vscode.Disposable {
  const session = new inspector.Session();
  session.connect();
  session.on('NodeWorker.attachedToWorker', ({ params }) => {
    session.post('NodeWorker.sendMessageToWorker', {
      sessionId: params.sessionId,
      message: JSON.stringify({ id: 1, method: 'Runtime.runIfWaitingForDebugger' }),
    });
  });
  session.post('NodeWorker.enable', { waitForDebuggerOnStart: false });
  return { dispose: () => session.disconnect() };
}

export function registerDevHostWorkers(context: vscode.ExtensionContext): void {
  if (context.extensionMode !== vscode.ExtensionMode.Development || !inspector.url()) return;
  context.subscriptions.push(releaseWaitingWorkers());
}
