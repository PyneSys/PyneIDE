/**
 * The Pyne script input editor: a webview form for a script's `input.*()`
 * declarations and, for strategies, a Properties tab for the `[script]`
 * settings (capital, order size, costs, fills). Metadata (type, title, defval,
 * options, min/max/step, group, tooltip) and each setting's declared default
 * come from the bridge's one-shot `--inspect-inputs` mode; current values come
 * from the sibling `<script>.toml` and are written back there on save,
 * preserving the rest of the file.
 */
import { trackInterpreter } from '../env/usage';
import { spawn } from 'node:child_process';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { canonicalChartKey, openChartKeys } from '../chart/chartKey';
import type { EnvManager } from '../env/manager';
import { resolveWorkspaceWorkdir } from '../env/workdirConfig';
import type {
  InputSpec,
  InputsInMessage,
  InputsOutMessage,
  InputsPayload,
  InputsTab,
  InputValue,
  PropertyState,
} from './inputsMessages';

const VIEW_TYPE = 'pyneide.inputsForm';

function isInputValue(value: unknown): value is InputValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

interface InspectResult {
  inputs: InputSpec[];
  /** Current values, read back through pynecore's own toml loader. */
  values: Record<string, InputValue>;
  properties: Record<string, PropertyState> | null;
  scriptType?: string;
  warning?: string | null;
}

export class InputsViewManager {
  /**
   * Live panels keyed by the canonical chart key — a `.pine` and its compiled
   * `.py` share one form (both back the same sibling `.toml`), exactly like the
   * chart. One panel per script.
   */
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  /** The dashboard overrides each open dashboard entry form was built from. */
  private readonly dashboardSources = new Map<string, string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: EnvManager,
    private readonly output: vscode.OutputChannel,
    private readonly onDidSave?: (chartKey: string) => Promise<void>
  ) {}

  /**
   * Close input forms whose script is no longer open in ANY editor tab (neither
   * the `.pine` nor its `.py`). Closing the form's own tab also disposes it.
   */
  reconcile(): void {
    const live = openChartKeys();
    for (const [key, panel] of [...this.panels]) {
      if (!key.startsWith('dashboard:') && !live.has(key)) panel.dispose();
    }
  }

  /** Open (or reveal) the input form for a `.py` Pyne script, on `tab` when
   * given (an indicator has no Properties tab and ignores it). */
  async open(scriptUri: vscode.Uri, tab?: InputsTab): Promise<void> {
    const scriptPath = scriptUri.fsPath;
    const key = canonicalChartKey(scriptPath);
    // A `.pine` and its `.py` are one script, so the label is the shared stem
    // with no extension (like the chart tab).
    const displayName = path.parse(key).name;
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal();
      if (tab) void existing.webview.postMessage({ type: 'showTab', tab } satisfies InputsInMessage);
      return;
    }

    const workdir = resolveWorkspaceWorkdir(vscode.workspace.getWorkspaceFolder(scriptUri), path.dirname(scriptPath));
    if (!workdir?.exists) {
      void vscode.window.showWarningMessage(
        'PyneIDE: no Pyne workspace found — initialize one first.'
      );
      return;
    }
    const pythonBin = await this.manager.ensureReady(
      'Reading a script\'s inputs uses the pyne bridge, so the Python environment must be set up first.', scriptUri
    );
    if (!pythonBin) return;

    const bridgeRoot = vscode.Uri.joinPath(this.context.extensionUri, 'python').fsPath;
    let inspect: InspectResult;
    try {
      inspect = await this.inspect(pythonBin, bridgeRoot, workdir.path, scriptPath);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `PyneIDE: could not read inputs — ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    const values = inspect.values;

    const distRoot = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      `${inspect.properties ? 'Settings' : 'Inputs'}: ${displayName}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [distRoot] }
    );
    this.panels.set(key, panel);
    panel.onDidDispose(() => {
      if (this.panels.get(key) === panel) this.panels.delete(key);
    });
    panel.webview.html = this.html(panel.webview, distRoot);

    const payload: InputsPayload = {
      script: displayName,
      scriptType: inspect.scriptType,
      inputs: inspect.inputs,
      values,
      properties: inspect.properties,
      tab,
      warning: inspect.warning,
    };

    panel.webview.onDidReceiveMessage((msg: InputsOutMessage) => {
      if (msg.type === 'ready') {
        void panel.webview.postMessage({ type: 'data', payload });
      } else if (msg.type === 'save') {
        this.writeInputs(pythonBin, bridgeRoot, workdir.path, scriptPath, msg.values, msg.properties)
          .then(() => {
            // A reloaded webview replays the payload, so it must hold what was saved.
            payload.values = msg.values;
            for (const [name, value] of Object.entries(msg.properties ?? {})) {
              const state = payload.properties?.[name];
              if (state) state.value = value;
            }
            payload.tab = undefined;
            void panel.webview.postMessage({ type: 'saved' });
            void vscode.window.showInformationMessage(
              `PyneIDE: saved ${msg.properties ? 'settings' : 'inputs'} for ${displayName}.`
            );
            void this.onDidSave?.(key).catch((err: unknown) => {
              this.output.appendLine(
                `Input-triggered chart refresh failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
          })
          .catch((err: unknown) => {
            void panel.webview.postMessage({
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          });
      }
    });
  }

  /**
   * Open the input form of one script entry of a dashboard: the fields come
   * from the script, the values from the script's `.toml` with the dashboard's
   * overrides over them, and a save hands back only the values that differ
   * from the script's own (they go into the dashboard file, the `.toml` is
   * left alone). One form per entry (`key`).
   */
  async openDashboardEntry(request: {
    scriptUri: vscode.Uri;
    key: string;
    title: string;
    inputs: Record<string, unknown>;
    settings: Record<string, unknown>;
    save: (inputs: Record<string, unknown>, settings: Record<string, unknown>) => Promise<void>;
  }): Promise<void> {
    const key = `dashboard:${request.key}`;
    const source = JSON.stringify([request.inputs, request.settings]);
    const existing = this.panels.get(key);
    if (existing) {
      // A form of overrides the file no longer has would save the old ones back
      if (this.dashboardSources.get(key) === source) {
        existing.reveal();
        return;
      }
      existing.dispose();
    }
    const scriptPath = request.scriptUri.fsPath;
    const workdir = resolveWorkspaceWorkdir(
      vscode.workspace.getWorkspaceFolder(request.scriptUri), path.dirname(scriptPath)
    );
    if (!workdir?.exists) return;
    const pythonBin = await this.manager.ensureReady(
      'Reading a script\'s inputs uses the pyne bridge, so the Python environment must be set up first.',
      request.scriptUri
    );
    if (!pythonBin) return;
    const bridgeRoot = vscode.Uri.joinPath(this.context.extensionUri, 'python').fsPath;
    let inspect: InspectResult;
    try {
      inspect = await this.inspect(pythonBin, bridgeRoot, workdir.path, scriptPath);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `PyneIDE: could not read inputs — ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    // The script's own values: a dashboard value equal to one is no override
    const own = { ...inspect.values };
    const ownProperties: Record<string, InputValue | null> = {};
    for (const [name, state] of Object.entries(inspect.properties ?? {})) ownProperties[name] = state.value;
    const values = { ...inspect.values };
    for (const [name, value] of Object.entries(request.inputs)) {
      if (isInputValue(value)) values[name] = value;
    }
    const properties = inspect.properties
      ? Object.fromEntries(Object.entries(inspect.properties).map(([name, state]) => {
          const value = request.settings[name];
          return [name, isInputValue(value) ? { ...state, value } : { ...state }];
        }))
      : null;

    const distRoot = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      `${properties ? 'Settings' : 'Inputs'}: ${request.title}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [distRoot] }
    );
    this.panels.set(key, panel);
    this.dashboardSources.set(key, source);
    panel.onDidDispose(() => {
      if (this.panels.get(key) !== panel) return;
      this.panels.delete(key);
      this.dashboardSources.delete(key);
    });
    panel.webview.html = this.html(panel.webview, distRoot);
    const payload: InputsPayload = {
      script: request.title,
      scriptType: inspect.scriptType,
      inputs: inspect.inputs,
      values,
      properties,
      warning: inspect.warning,
    };
    panel.webview.onDidReceiveMessage((msg: InputsOutMessage) => {
      if (msg.type === 'ready') {
        void panel.webview.postMessage({ type: 'data', payload });
        return;
      }
      if (msg.type !== 'save') return;
      const inputs: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(msg.values)) {
        if (own[name] !== value) inputs[name] = value;
      }
      const settings: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(msg.properties ?? {})) {
        if (ownProperties[name] !== value) settings[name] = value;
      }
      request.save(inputs, settings)
        .then(() => {
          if (this.panels.get(key) === panel) this.dashboardSources.set(key, JSON.stringify([inputs, settings]));
          payload.values = msg.values;
          for (const [name, value] of Object.entries(msg.properties ?? {})) {
            const state = payload.properties?.[name];
            if (state) state.value = value;
          }
          void panel.webview.postMessage({ type: 'saved' });
        })
        .catch((err: unknown) => {
          void panel.webview.postMessage({
            type: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        });
    });
  }

  /** Spawn the bridge in `--inspect-inputs` mode: the fields AND the current
   * values both come from pynecore (the values via its own toml loader). */
  private async inspect(
    pythonBin: string,
    bridgeRoot: string,
    workdir: string,
    scriptPath: string
  ): Promise<InspectResult> {
    const event = await this.oneShot(
      pythonBin,
      bridgeRoot,
      workdir,
      ['--inspect-inputs', scriptPath],
      'inputs'
    );
    const inputs = (event.inputs as Array<InputSpec & { value?: InputValue | null }>) ?? [];
    const values: Record<string, InputValue> = {};
    for (const it of inputs) {
      if (it.value !== null && it.value !== undefined) values[it.name] = it.value;
    }
    return {
      inputs,
      values,
      properties: (event.properties as Record<string, PropertyState> | null) ?? null,
      scriptType: event.scriptType as string | undefined,
      warning: (event.warning as string | null) ?? null,
    };
  }

  /** Persist input values (and strategy properties) through the bridge's
   * canonical writer (pynecore's `Script.save`) — the IDE never generates a
   * second toml format. */
  private async writeInputs(
    pythonBin: string,
    bridgeRoot: string,
    workdir: string,
    scriptPath: string,
    values: Record<string, InputValue>,
    properties: Record<string, InputValue> | undefined
  ): Promise<void> {
    await this.oneShot(
      pythonBin,
      bridgeRoot,
      workdir,
      ['--write-inputs', scriptPath],
      'written',
      { values, properties }
    );
  }

  /**
   * Run a one-shot bridge subcommand and resolve with the first `wantEvent`
   * event (or reject on an `error` event). When `stdinJson` is given it is
   * written to the child's stdin as JSON (used by `--write-inputs`).
   */
  private oneShot(
    pythonBin: string,
    bridgeRoot: string,
    workdir: string,
    extraArgs: string[],
    wantEvent: string,
    stdinJson?: unknown
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const pythonPath = process.env.PYTHONPATH
        ? `${bridgeRoot}${path.delimiter}${process.env.PYTHONPATH}`
        : bridgeRoot;
      const child = spawn(
        pythonBin,
        ['-X', 'utf8', '-m', 'pyneide_bridge', '--workdir', workdir, ...extraArgs],
        {
          cwd: workdir,
          env: { ...process.env, PYTHONPATH: pythonPath, PYNE_WORK_DIR: workdir, PYTHONUNBUFFERED: '1' },
          stdio: [stdinJson !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        }
      );
      if (stdinJson !== undefined && child.stdin) {
        child.stdin.end(JSON.stringify(stdinJson));
      }

      trackInterpreter(child, pythonBin, 'query');
      let settled = false;
      let stdoutBuf = '';
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let event: { e?: string; [key: string]: unknown };
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (event.e === wantEvent) {
            finish(() => resolve(event));
          } else if (event.e === 'error') {
            finish(() => reject(new Error(String(event.message ?? `${wantEvent} failed`))));
          }
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (line.trim()) this.output.appendLine(`[${extraArgs[0]}] ${line}`);
        }
      });

      child.on('error', (err) => finish(() => reject(err)));
      child.on('close', () =>
        finish(() => reject(new Error(`${extraArgs[0]} produced no result`)))
      );
    });
  }

  private html(webview: vscode.Webview, distRoot: vscode.Uri): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'inputs-form.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src ${webview.cspSource}; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  html, body { height: 100%; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    font-size: 13px;
  }
  #root { max-width: 720px; margin: 0 auto; padding: 12px 16px 80px; }
  #top { position: sticky; top: 0; z-index: 2;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border, #444); }
  #header { padding: 8px 0 10px; display: flex; align-items: center; gap: 12px; }
  #actions { display: flex; flex: 0 0 auto; align-items: center; gap: 8px; }
  #actions > button { white-space: nowrap; }
  #tabs { display: flex; gap: 2px; }
  #tabs[hidden] { display: none; }
  #tabs > button { background: none; color: var(--vscode-descriptionForeground);
    border: none; border-bottom: 2px solid transparent; border-radius: 0;
    padding: 4px 12px 6px; font-size: 12px; }
  #tabs > button:hover { background: none; color: var(--vscode-foreground); }
  #tabs > button[aria-selected=true] { color: var(--vscode-foreground);
    border-bottom-color: var(--vscode-focusBorder, var(--vscode-button-background)); }
  #title { font-size: 14px; font-weight: 600; flex: 1 1 auto; min-width: 0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #warning { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 8px 0; }
  .group { margin-top: 16px; }
  .group > h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em;
    color: var(--vscode-descriptionForeground); margin: 0 0 6px; font-weight: 600; }
  .field { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 18px;
    align-items: center; gap: 8px; padding: 4px 0; }
  .property-field { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) 18px 18px;
    align-items: start; }
  .field > label { min-width: 0; overflow-wrap: anywhere; line-height: 1.4; }
  .help { flex: 0 0 18px; width: 18px; height: 18px; box-sizing: border-box;
    display: inline-flex; align-items: center; justify-content: center;
    border-radius: 50%; border: 1px solid var(--vscode-descriptionForeground);
    color: var(--vscode-descriptionForeground);
    font-size: 11px; line-height: 1; font-weight: 600; cursor: pointer;
    user-select: none; opacity: 0.7; }
  .help:hover { opacity: 1; color: var(--vscode-foreground);
    border-color: var(--vscode-foreground); }
  .help.empty { border: none; cursor: default; }
  .tooltip-pop { position: fixed; z-index: 100; max-width: min(320px, calc(100vw - 16px));
    box-sizing: border-box;
    background: var(--vscode-editorHoverWidget-background, #252526);
    color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-editorHoverWidget-border, #454545);
    border-radius: 4px; padding: 8px 10px; font-size: 13px; line-height: 1.45;
    box-shadow: 0 2px 8px rgba(0,0,0,0.4); }
  .control { min-width: 0; display: flex; flex: 1 1 auto; align-items: center; gap: 8px; }
  input[type=text], input[type=number], select {
    width: 100%; min-width: 0; box-sizing: border-box;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, #444));
    border-radius: 2px; padding: 3px 6px; font-family: inherit; font-size: 12px;
  }
  input[type=checkbox] { width: 16px; height: 16px; margin: 0; flex: 0 0 16px; }
  input[type=color] { width: 40px; height: 24px; flex: 0 0 40px;
    padding: 0; border: none; background: none; }
  button {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: none; border-radius: 2px; padding: 5px 14px; cursor: pointer; font-size: 12px;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground, transparent);
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border, #444);
  }
  .numeric-input { position: relative; width: 100%; min-width: 0; }
  .numeric-input > input { padding-right: 22px; appearance: textfield; }
  .numeric-input > input::-webkit-inner-spin-button,
  .numeric-input > input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  .numeric-stepper { position: absolute; top: 1px; right: 1px; bottom: 1px;
    display: flex; flex-direction: column; width: 18px; }
  .numeric-stepper > button { flex: 1; min-height: 0; padding: 0; border-radius: 0;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    font-size: 10px; line-height: 1; }
  .numeric-stepper > button:hover { background: var(--vscode-toolbar-hoverBackground, #444); }
  #empty { color: var(--vscode-descriptionForeground); padding: 24px 0; }
  #save-status { padding-top: 8px; overflow-wrap: anywhere; }
  .property-field > .control { flex-wrap: wrap; gap: 6px 8px; }
  .property-field input[type=number] { flex: 1 1 5rem; min-width: min(5rem, 100%); }
  .property-field input[type=checkbox] { margin-top: 3px; }
  .after { flex: 0 1 auto; min-width: 0; max-width: 100%;
    color: var(--vscode-descriptionForeground); font-size: 12px; }
  .after select { width: auto; max-width: 100%; }
  .property-field > label { align-self: start; padding-top: 2px; }
  .property-field > .help, .property-field > .revert { align-self: start; margin-top: 2px; }
  .field.modified > label { font-weight: 600; }
  .field.modified > label::before { content: '●'; font-size: 8px; margin-right: 6px;
    vertical-align: middle; color: var(--vscode-focusBorder, var(--vscode-button-background)); }
  .revert { flex: 0 0 18px; width: 18px; height: 18px; padding: 0; line-height: 1;
    background: none; color: var(--vscode-descriptionForeground); font-size: 16px;
    visibility: hidden; }
  .revert:hover { background: none; color: var(--vscode-foreground); }
  .field.modified .revert { visibility: visible; }
  @media (max-width: 600px) {
    #root { padding: 8px 12px 40px; }
    #header { flex-wrap: wrap; gap: 8px; }
    #title { flex-basis: 100%; white-space: normal; overflow-wrap: anywhere; }
    #actions { margin-left: auto; }
    .field { padding: 6px 0; }
  }
</style>
</head>
<body>
<div id="root">
  <div id="top">
    <div id="header">
      <div id="title">Loading…</div>
      <div id="actions">
        <button id="reset" class="secondary" type="button" hidden>Reset to defaults</button>
        <button id="save" type="button" hidden>Save</button>
      </div>
    </div>
    <div id="tabs" role="tablist" hidden>
      <button id="tab-inputs" type="button" role="tab" aria-selected="true">Inputs</button>
      <button id="tab-properties" type="button" role="tab" aria-selected="false">Properties</button>
    </div>
    <div id="save-status" role="status" hidden></div>
  </div>
  <div id="warning" hidden></div>
  <div id="inputs-pane" role="tabpanel">
    <div id="fields"></div>
    <div id="empty" hidden>This script declares no inputs.</div>
  </div>
  <div id="properties-pane" role="tabpanel" hidden></div>
</div>
<script src="${scriptUri}"></script>
</body>
</html>`;
  }
}
