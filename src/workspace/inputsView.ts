/**
 * The Pyne script input editor: a webview form for a script's `input.*()`
 * declarations and, for strategies, a Properties tab for the `[script]`
 * settings (capital, order size, costs, fills). Metadata (type, title, defval,
 * options, min/max/step, group, tooltip) and each setting's declared default
 * come from the bridge's one-shot `--inspect-inputs` mode; current values come
 * from the sibling `<script>.toml` and are written back there on save,
 * preserving the rest of the file. The Style tab edits how the chart draws the
 * plots it reported; a change there redraws the chart without a run.
 */
import { trackInterpreter } from '../env/usage';
import { spawn } from 'node:child_process';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { canonicalChartKey, openChartKeys } from '../chart/chartKey';
import type { ScriptStyles } from '../chart/scriptStyles';
import type { EnvManager } from '../env/manager';
import { resolveWorkspaceWorkdir } from '../env/workdirConfig';
import { sameValues } from './inputsMessages';
import type {
  InputSpec,
  InputsInMessage,
  InputsOutMessage,
  InputsPayload,
  InputsTab,
  InputValue,
  PropertyState,
  ScriptStyle,
  StylePlot,
} from './inputsMessages';

const VIEW_TYPE = 'pyneide.inputsForm';

function isInputValue(value: unknown): value is InputValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/** The form's Style tab; none until the chart has reported the script's plots. */
function styleOf(plots: StylePlot[] | undefined, value: ScriptStyle): InputsPayload['style'] {
  return plots?.length ? { plots, value } : null;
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
    private readonly styles: ScriptStyles,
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
    const plotsListener = this.styles.onDidChangePlots((chartKey) => {
      if (chartKey !== key) return;
      payload.style = styleOf(this.styles.plots(key), this.styles.style(key));
      // The form stays on the tab the user has open
      void panel.webview.postMessage({
        type: 'data', payload: { ...payload, tab: undefined },
      } satisfies InputsInMessage);
    });
    panel.onDidDispose(() => {
      plotsListener.dispose();
      if (this.panels.get(key) === panel) this.panels.delete(key);
    });
    panel.webview.html = this.html(panel.webview, distRoot);

    const payload: InputsPayload = {
      script: displayName,
      scriptType: inspect.scriptType,
      inputs: inspect.inputs,
      values,
      properties: inspect.properties,
      style: styleOf(this.styles.plots(key), this.styles.style(key)),
      tab,
      warning: inspect.warning,
    };

    panel.webview.onDidReceiveMessage((msg: InputsOutMessage) => {
      if (msg.type === 'ready') {
        void panel.webview.postMessage({ type: 'data', payload });
      } else if (msg.type === 'save') {
        const restyled = msg.style !== undefined &&
          JSON.stringify(msg.style) !== JSON.stringify(this.styles.style(key));
        const styleOnly = restyled && sameValues(payload, msg.values, msg.properties);
        const saveStyle = async (): Promise<void> => {
          if (!restyled || !msg.style) return;
          await this.styles.setStyle(key, msg.style);
          payload.style = styleOf(this.styles.plots(key), msg.style);
        };
        const saveValues = async (): Promise<void> => {
          if (styleOnly) return;
          await this.writeInputs(pythonBin, bridgeRoot, workdir.path, scriptPath, msg.values, msg.properties);
        };
        saveStyle()
          .then(saveValues)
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
              `PyneIDE: saved ${styleOnly ? 'the style' : msg.properties ? 'settings' : 'inputs'} for ${displayName}.`
            );
            if (styleOnly) return;
            void this.onDidSave?.(key).catch((err: unknown) => {
              this.output.appendLine(
                `Input-triggered chart refresh failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
          })
          .catch((err: unknown) => {
            void panel.webview.postMessage({
              type: 'error',
              message: `Could not save: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
      }
    });
  }

  /**
   * Open the input form of one script entry of a dashboard: the fields come
   * from the script, the values are the dashboard's over the script's own
   * declarations (the script's `.toml` plays no part), and a save hands back
   * only the values that differ from the declarations (they go into the
   * dashboard file, the `.toml` is left alone). One form per entry (`key`).
   */
  async openDashboardEntry(request: {
    scriptUri: vscode.Uri;
    key: string;
    title: string;
    inputs: Record<string, unknown>;
    settings: Record<string, unknown>;
    style: ScriptStyle;
    /** The plots the dashboard's chart reported for the entry. */
    plots: () => StylePlot[] | undefined;
    onDidChangePlots: vscode.Event<void>;
    save: (
      inputs: Record<string, unknown>,
      settings: Record<string, unknown>,
      style: ScriptStyle
    ) => Promise<void>;
  }): Promise<void> {
    const key = `dashboard:${request.key}`;
    const source = JSON.stringify([request.inputs, request.settings, request.style]);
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
    // The script's own declarations, never its `.toml`: a dashboard value equal
    // to one is no override
    const own: Record<string, InputValue> = {};
    for (const spec of inspect.inputs) {
      if (spec.defval !== null && spec.defval !== undefined) own[spec.name] = spec.defval;
    }
    const ownProperties: Record<string, InputValue | null> = {};
    for (const [name, state] of Object.entries(inspect.properties ?? {})) ownProperties[name] = state.default;
    const values = { ...own };
    for (const [name, value] of Object.entries(request.inputs)) {
      if (isInputValue(value)) values[name] = value;
    }
    const properties = inspect.properties
      ? Object.fromEntries(Object.entries(inspect.properties).map(([name, state]) => {
          const value = request.settings[name];
          return [name, { ...state, value: isInputValue(value) ? value : state.default }];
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
    let style = request.style;
    const plotsListener = request.onDidChangePlots(() => {
      payload.style = styleOf(request.plots(), style);
      void panel.webview.postMessage({ type: 'data', payload } satisfies InputsInMessage);
    });
    panel.onDidDispose(() => {
      plotsListener.dispose();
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
      style: styleOf(request.plots(), style),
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
      const nextStyle = msg.style ?? style;
      request.save(inputs, settings, nextStyle)
        .then(() => {
          style = nextStyle;
          payload.style = styleOf(request.plots(), style);
          if (this.panels.get(key) === panel) {
            this.dashboardSources.set(key, JSON.stringify([inputs, settings, style]));
          }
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
            message: `Could not save: ${err instanceof Error ? err.message : String(err)}`,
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
</style>
</head>
<body>
<script src="${scriptUri}"></script>
</body>
</html>`;
  }
}
