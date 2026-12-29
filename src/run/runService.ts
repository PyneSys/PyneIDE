/**
 * Run Pyne/Pine scripts through the runner bridge.
 *
 * Owns the `pyneide.runScript` / `pyneide.runLive` / `pyneide.debugScript` /
 * `pyneide.profileScript` commands, the Run, Live, Debug and Profile CodeLenses /
 * editor-title run controls, the minimal data picker, the run lifecycle (status bar,
 * cancellation, logs), the bar-level controls (pause / next bar / run to
 * bar N — commands surfaced in the debug toolbar and a status bar menu),
 * and the debug flow (bridge with a debugpy listener + `pyne` attach
 * session). The chart webview subscribes to the same event stream.
 *
 * A live chart (Run Live) runs the script on a provider's history, then on its
 * live feed: data only, it never trades. It has no bar controls, debugger,
 * profiler or robustness tests.
 *
 * Bar controls compose with debugger stops: while execution sits at a
 * breakpoint, "Next bar" arms a feed pause at the next bar boundary and
 * continues the debugger; "Run to bar N" additionally auto-continues
 * intermediate breakpoint hits until the target bar is reached.
 */
import * as path from 'node:path';

import * as vscode from 'vscode';

import { canonicalChartKey, chartScript, setChartScript } from '../chart/chartKey';
import type { ChartDebugPosition } from '@pynesys/pyne-ui/chart';
import type { ChartManager } from '../chart/chartPanel';
import type { LivePickRequest } from '../data/symbolBrowserPanel';
import type { CompileService } from '../compile/service';
import { mapTracebackFrames } from '../compile/sourcemap';
import { buildOutputPreview, resolveScriptOutputPair } from '../data/outputPreview';
import type { DebugBreakpointControl } from '../debug/dapProxy';
import type { EnvManager } from '../env/manager';
import type { ProfileView } from '../profile/profileView';
import { resolveWorkspaceWorkdir } from '../env/workdirConfig';
import { detectPineVersion } from '../pineVersion';
import { detectPyne, DETECT_HEAD_BYTES, isPythonSyntax } from '../pyneDetect';
import { failures } from '../report/lastFailure';
import { logHub } from '../report/logTee';
import type { LibraryCallDiagnostics } from '../workspace/libraryDiagnostics';
import {
  BridgeRun,
  type BridgeEvent,
  type ErrorEvent,
  type FeedStatusEvent,
  type RobustnessEvent,
  type TradeRecord,
} from './bridgeClient';
import { forgetRememberedData, getRememberedData, pickRunData } from './dataSelect';
import { askTimeframe, LIVE_UNSUPPORTED, offerLiveCoreUpdate, type LiveChartEnv } from './liveChartService';
import { LiveDownloadProgress } from './liveDownloadProgress';
import type { HubLease, ProviderHubs } from './providerHub';
import {
  DEFAULT_LIVE_FROM,
  forgetLiveTarget,
  getLiveTarget,
  providerTimeframe,
  setLiveTarget,
  withTimeframe,
  type LiveTarget,
} from './liveTarget';
import { runtimeErrorLocation } from './runtimeError';
import {
  SecurityDataService,
  type SecurityRequirementItem,
  type ShowSymbolBrowser,
} from './securityData';

export interface RunListener {
  /** `chartKey` identifies which script's chart the event belongs to (the
   * user's source path — .pine for Pine, not the compiled .py). */
  onEvent(event: BridgeEvent, chartKey: string): void;
  onFinished(chartKey: string): void;
}

export type RunControlAction = 'pause' | 'resume' | 'step' | 'cancel';

/** Picks a live chart's target in the Symbol Browser (callback injection avoids
 * a run<->data dependency cycle); undefined when the pick is given up. */
export type PickLiveTarget = (
  request: LivePickRequest,
  env: LiveChartEnv
) => Promise<LiveTarget | undefined>;

/** The state of the live chart run in flight (status bar, control menu). */
interface LiveRunState {
  target: LiveTarget;
  /** The interpreter the run's bridge was started with. */
  pythonBin: string;
  /** `SYMBOL TIMEFRAME` from the run's `start` event; empty while it downloads. */
  label: string;
  /** The history is over, the run is on the live feed. */
  onFeed: boolean;
  feed: FeedStatusEvent | undefined;
}

/** How long a debug launch waits for the bridge to report its debugpy port. */
const DEBUG_ENDPOINT_TIMEOUT_MS = 30000;
/** Grace given to a cancelled run to exit before a restart hard-kills it. */
const RUN_DRAIN_GRACE_MS = 4000;

interface PreparedScript {
  pythonBin: string;
  /** The runnable .py (a Pine source's compiled output). */
  scriptPath: string;
  workdir: string;
  /** The file the user ran: the `.pine`, or a `.py` run directly. */
  sourcePath: string;
  /** The user's source path — the chart key this run streams to (Part B). */
  chartKey: string;
}

interface PreparedRun extends PreparedScript {
  data: string;
  /** Explicit `--security KEY=stem` args for unresolved cross-symbol feeds
   * (map-resolved feeds need none; the core reads the symbol map itself). */
  security?: string[];
}

export interface RunOptions {
  /** Profile the run per source line and show the result in the editor. */
  profile?: boolean;
  /** Run the robustness tests after the last bar and show them on the chart. */
  robustness?: boolean;
}

const RUN_MODES = {
  Run: 'run',
  Debug: 'debug',
  Live: 'live',
  Profile: 'profile',
} as const;
type RunMode = (typeof RUN_MODES)[keyof typeof RUN_MODES];

const ALTERNATE_RUN_MENU_COMMANDS = 'pyneide.alternateRunMenuCommands';

/** The `pyneide.robustness.*` settings as the bridge's `--robustness` object. */
function robustnessSettings(scope: vscode.Uri): Record<string, unknown> {
  const cfg = vscode.workspace.getConfiguration('pyneide.robustness', scope);
  const settings: Record<string, unknown> = {
    draws: cfg.get<number>('draws', 10000),
    seed: cfg.get<number>('seed', 0),
    coinflip: cfg.get<string>('coinflip', 'direction'),
    coinflipRuns: cfg.get<number>('coinflipRuns', 200),
    exact: cfg.get<boolean>('exact', false),
    earlyStop: cfg.get<string>('earlyStop', 'edge'),
    jobs: cfg.get<number>('jobs', 0),
    costBps: cfg.get<number[]>('costBps', [0, 2, 5, 10]),
    riskPercent: cfg.get<number>('riskPercent', 1),
    ruinPercent: cfg.get<number>('ruinPercent', 50),
  };
  const target = cfg.get<number | null>('targetMultiple', null);
  if (typeof target === 'number' && target > 0) settings.targetMultiple = target;
  const leverage = cfg.get<number | null>('maxLeverage', null);
  if (typeof leverage === 'number' && leverage > 0) settings.maxLeverage = leverage;
  return settings;
}

/** How much of a source the strategy-declaration check reads. */
const STRATEGY_HEAD_CHARS = 20000;
/** A strategy declaration in a Pine or Pyne source. */
const STRATEGY_DECLARATION_RE = /^\s*(?:strategy\s*\(|@?\s*script\.strategy\s*\()/m;

export class RunService {
  // The languageId must be spelled lowercase: createOutputChannel's documented
  // default is the string "Log", which is not a registered language id, so a
  // channel created without it silently falls back to plaintext and loses the
  // level/timestamp colouring (microsoft/vscode#176902, closed as not planned).
  private readonly output = logHub.wrap(vscode.window.createOutputChannel('PyneIDE Run', 'log'));
  /** The channel of the runs' logs; live charts without a script log there too. */
  get runOutput(): vscode.OutputChannel {
    return this.output;
  }
  /** Runtime errors on Pyne sources, or Pine sources via the .py.map sourcemap. */
  private readonly runtimeDiagnostics = vscode.languages.createDiagnosticCollection('pyne-runtime');
  private readonly statusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    90
  );
  private activeRun: BridgeRun | undefined;
  /** True while the active bridge run belongs to a debug launch, including
   * the short interval before VSCode publishes its DebugSession. */
  private activeRunIsDebug = false;
  private activeScriptName = '';
  private paused = false;
  private barsDone = 0;
  private barsTotal = 0;
  /** The robustness test the active run is in after its last bar (status bar text). */
  private robustnessPhase: string | undefined;
  private debugSession: vscode.DebugSession | undefined;
  /**
   * Endpoint of the bridge a launch just spawned, handed to the adapter factory
   * (createDebugAdapterDescriptor). Consumed once; a restart finds it empty (or
   * mismatched) and spawns a fresh bridge instead (see acquireDebugEndpoint).
   */
  private pendingDebugEndpoint: { host: string; port: number } | undefined;
  /** Debugger execution state, reported by the DAP proxy. */
  private debugStopped = false;
  private debugThreadId: number | undefined;
  /**
   * Run-to-bar fast path: while set, breakpoints are removed from the debuggee
   * and the feed flies at native speed under a bridge-side run-to target. When
   * the feed self-pauses at that target (a `state:paused` event) breakpoints are
   * restored and the feed resumed so the last few bars crawl on the per-bar
   * breakpoint and land exactly on `target`. Undefined once handed off (or
   * aborted).
   */
  private flyToBar: { target: number } | undefined;
  /** Breakpoint toggle on the active debug proxy (run-to-bar fast path). */
  private debugControl: DebugBreakpointControl | undefined;
  /** Pure chart breakpoint timestamps scheduled by the bridge without tracing. */
  private fastChartBreakpointTimestamps: number[] = [];
  /** External subscriber (chart webview) for the live event stream. */
  listener: RunListener | undefined;
  /** Typed handle to the same object as `listener`, for revealing panels and
   * routing data-only previews (set via attachChart). */
  private chartManager: ChartManager | undefined;
  /** Live data-only preview processes, one per chart key. A real run for a
   * chart supersedes (cancels) its preview so both never drive one panel. */
  private readonly previewRuns = new Map<string, BridgeRun>();
  /** Chart key of the currently active real run (undefined when idle). */
  private activeChartKey: string | undefined;
  private readonly runModes = new Map<string, RunMode>();
  /** True between a Run click and the moment the bridge is spawned. A second
   * click in that window would start a parallel bridge (the activeRun guard is
   * not armed yet), so it is ignored. */
  private startPending = false;
  /** Owns the Run/Stop/Debug lenses; refreshed whenever a run starts or ends. */
  private codeLensProvider: RunCodeLensProvider | undefined;
  /** Shows the result of a Profile run in the editor. */
  private profileView: ProfileView | undefined;
  /** Opens the Symbol Browser to pick a live chart's target. */
  private pickLiveTarget: PickLiveTarget | undefined;
  /** Set while the active run is a live chart. */
  private live: LiveRunState | undefined;

  /** How many trailing bars of a run-to-bar crawl on the per-bar breakpoint
   * (the rest fly with breakpoints removed). */
  private static readonly RUN_TO_BAR_CRAWL = 2;

  /** Run-time resolver for `request.security()` data requirements. */
  private readonly securityData: SecurityDataService;
  /** The "old pynecore, no security resolution" warning is shown at most once. */
  private securityUnsupportedWarned = false;

  private providerHubs: ProviderHubs | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: EnvManager,
    private readonly compile: CompileService,
    private readonly libraryDiagnostics?: LibraryCallDiagnostics
  ) {
    this.securityData = new SecurityDataService(context, this.output, context.extensionUri);
  }

  /** Wire the Symbol Browser opener used by the security "Download…" choice. */
  setShowSymbolBrowser(cb: ShowSymbolBrowser): void {
    this.securityData.setShowSymbolBrowser(cb);
  }

  /** Wire the Symbol Browser pick of a live chart's target. */
  setPickLiveTarget(cb: PickLiveTarget): void {
    this.pickLiveTarget = cb;
  }

  /** Wire the provider hubs a live run shares its providers through. */
  setProviderHubs(hubs: ProviderHubs): void {
    this.providerHubs = hubs;
  }

  /** Wire the editor view that shows the result of a Profile run. */
  setProfileView(view: ProfileView): void {
    this.profileView = view;
  }

  /** Wire the "a security choice was persisted" listener (editor diagnostics). */
  setOnSecurityResolved(cb: () => void): void {
    this.securityData.setOnChanged(cb);
  }

  register(): void {
    const selector = [{ language: 'python' }, { language: 'pyne' }, { language: 'pine' }];
    this.codeLensProvider = new RunCodeLensProvider(() =>
      this.activeRunIsDebug ? undefined : this.activeChartKey
    );
    this.statusItem.command = 'pyneide.runControlMenu';
    this.statusItem.tooltip = 'Pyne run — pause, step, stop';
    this.context.subscriptions.push(
      this.output,
      this.statusItem,
      this.runtimeDiagnostics,
      ...Object.entries(RUN_MODES).flatMap(([name, mode]) =>
        [false, true].map((alternate) =>
          vscode.commands.registerCommand(
            `pyneide.toolbar${name}${alternate ? 'Alternate' : ''}`,
            (uri?: vscode.Uri) => this.runFromToolbar(uri, mode, alternate)
          )
        )
      ),
      vscode.commands.registerCommand('pyneide.runScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri)
      ),
      vscode.commands.registerCommand('pyneide.debugScript', (uri?: vscode.Uri) =>
        this.debugFromCommand(uri)
      ),
      // Pine aliases: identical behaviour, only the contributed title differs
      // ("Run Pine Script" vs "Run Pyne code"). A menu contribution cannot
      // override a command's title, so the .pine surfaces need their own ids.
      vscode.commands.registerCommand('pyneide.runPineScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri)
      ),
      vscode.commands.registerCommand('pyneide.debugPineScript', (uri?: vscode.Uri) =>
        this.debugFromCommand(uri)
      ),
      vscode.commands.registerCommand('pyneide.profileScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri, { profile: true })
      ),
      vscode.commands.registerCommand('pyneide.profilePineScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri, { profile: true })
      ),
      vscode.commands.registerCommand('pyneide.robustnessScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri, { robustness: true })
      ),
      vscode.commands.registerCommand('pyneide.robustnessPineScript', (uri?: vscode.Uri) =>
        this.runFromCommand(uri, { robustness: true })
      ),
      vscode.commands.registerCommand('pyneide.changeRunData', (uri?: vscode.Uri) =>
        this.changeRunData(uri)
      ),
      vscode.commands.registerCommand('pyneide.runLive', (uri?: vscode.Uri) => this.runLive(uri)),
      vscode.commands.registerCommand('pyneide.changeLiveSymbol', (uri?: vscode.Uri) =>
        this.runLive(uri, true)
      ),
      vscode.commands.registerCommand('pyneide.openChart', (uri?: vscode.Uri) =>
        this.openChart(uri)
      ),
      vscode.commands.registerCommand('pyneide.toggleChartFullscreen', () =>
        vscode.commands.executeCommand('workbench.action.toggleMaximizeEditorGroup')
      ),
      vscode.commands.registerCommand('pyneide.pauseRun', () => this.control('pause')),
      vscode.commands.registerCommand('pyneide.resumeRun', () => this.control('resume')),
      vscode.commands.registerCommand('pyneide.stepBar', () => this.control('step')),
      vscode.commands.registerCommand('pyneide.cancelRun', () => this.control('cancel')),
      vscode.commands.registerCommand('pyneide.runToBar', () => this.runToBar()),
      vscode.commands.registerCommand('pyneide.runControlMenu', () => this.controlMenu()),
      vscode.debug.onDidStartDebugSession((session) => {
        if (session.type === 'pyne') this.debugSession = session;
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (session !== this.debugSession) return;
        this.debugSession = undefined;
        this.debugStopped = false;
        this.debugThreadId = undefined;
        this.flyToBar = undefined;
        this.debugControl = undefined;
        this.fastChartBreakpointTimestamps = [];
        // Stopping the debug session stops the run: a detached-but-running
        // backtest with no debugger and no chart control would be a trap.
        if (this.activeRun) void this.stopRun(this.activeRun);
      }),
      vscode.languages.registerCodeLensProvider(selector, this.codeLensProvider),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateContextKey();
        this.updateRunModeContext();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document === vscode.window.activeTextEditor?.document) this.updateContextKey();
      })
    );
    this.updateContextKey();
    this.updateRunModeContext();
    void vscode.commands.executeCommand(
      'setContext',
      ALTERNATE_RUN_MENU_COMMANDS,
      this.context.workspaceState.get(ALTERNATE_RUN_MENU_COMMANDS, false)
    );
  }

  private updateContextKey(): void {
    const doc = vscode.window.activeTextEditor?.document;
    const isPyne =
      doc?.languageId === 'pine' ||
      (doc !== undefined && isPythonSyntax(doc.languageId) &&
        detectPyne(doc.getText().slice(0, DETECT_HEAD_BYTES)) !== undefined);
    void vscode.commands.executeCommand('setContext', 'pyneide.isPyneScript', isPyne === true);
    // True only on the tab whose own (non-debug) run is streaming. This has to
    // be per-file so the run controls become Stop only for this script.
    const runningHere =
      doc !== undefined &&
      !this.activeRunIsDebug &&
      this.activeChartKey === canonicalChartKey(doc.uri.fsPath);
    void vscode.commands.executeCommand('setContext', 'pyneide.runActiveHere', runningHere);
  }

  private updateRunModeContext(): void {
    const resource = vscode.window.activeTextEditor?.document.uri;
    const mode = resource && this.runModes.get(resource.toString());
    void vscode.commands.executeCommand('setContext', 'pyneide.runMode', mode ?? 'run');
  }

  private async runFromToolbar(
    uri: vscode.Uri | undefined, mode: RunMode, alternate: boolean
  ): Promise<void> {
    // VS Code remembers the last dropdown command workspace-wide. The next
    // menu uses fresh IDs so its first action reflects the active file's mode.
    const resource = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!resource) return;
    void vscode.commands.executeCommand('setContext', ALTERNATE_RUN_MENU_COMMANDS, !alternate);
    if (mode === 'run') {
      this.runModes.delete(resource.toString());
    } else {
      this.runModes.set(resource.toString(), mode);
    }
    this.updateRunModeContext();

    const launch = {
      run: () => this.runFromCommand(resource),
      debug: () => this.debugFromCommand(resource),
      live: () => this.runLive(resource),
      profile: () => this.runFromCommand(resource, { profile: true }),
    };
    await Promise.all([
      this.context.workspaceState.update(ALTERNATE_RUN_MENU_COMMANDS, !alternate),
      launch[mode](),
    ]);
  }

  private async runFromCommand(uri?: vscode.Uri, options?: RunOptions): Promise<void> {
    const doc = await this.resolveDocument(uri);
    if (!doc) return;
    await this.runDocument(doc, options);
  }

  /** The Debug button/CodeLens routes through the `pyne` debug type, so the
   * launch pipeline and launch.json configs share one code path. */
  private async debugFromCommand(uri?: vscode.Uri): Promise<void> {
    const doc = await this.resolveDocument(uri);
    if (!doc) return;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    await vscode.debug.startDebugging(folder, {
      type: 'pyne',
      request: 'launch',
      name: `Debug ${path.basename(doc.uri.fsPath)}`,
      script: doc.uri.fsPath,
    });
  }

  /** Wire the chart manager (also the RunListener) so runs/previews can reveal
   * panels and route data-only previews. */
  attachChart(chartManager: ChartManager): void {
    this.listener = chartManager;
    this.chartManager = chartManager;
    chartManager.isPinned = (chartKey) => this.isChartPinned(chartKey);
  }

  /** A chart is pinned (kept alive even with no open source tab) while a run,
   * debug session or data-only preview is streaming to it — the source tab
   * reopens itself on the next debugger step, so a momentary close must not
   * discard the chart. */
  private isChartPinned(chartKey: string): boolean {
    return this.activeChartKey === chartKey || this.previewRuns.has(chartKey);
  }

  /** Resolve the pieces actions that spawn a data preview need. Persisted
   * output loading deliberately does not require the Python environment. */
  private async resolveChartContext(
    uri?: vscode.Uri
  ): Promise<{ doc: vscode.TextDocument; workdir: string; pythonBin: string } | undefined> {
    const doc = await this.resolveDocument(uri);
    if (!doc) return undefined;
    if (doc.languageId !== 'pine' && !isPythonSyntax(doc.languageId)) {
      void vscode.window.showWarningMessage('PyneIDE: open a Pyne (.py) or Pine (.pine) script.');
      return undefined;
    }
    const pythonBin = await this.manager.ensureReady(
      'Selecting data needs the Python environment. Set it up now?', doc.uri
    );
    if (!pythonBin) return undefined;
    const workdir = await this.resolveOrInitWorkdir(doc, doc.uri.fsPath);
    if (!workdir) return undefined;
    return { doc, workdir, pythonBin };
  }

  /**
   * Re-pick the OHLCV data bound to a script (its source path). The choice is
   * remembered, so every later run/chart-open uses it silently. An open chart
   * follows the new data immediately: one that already shows computed results
   * (or is running right now) is re-run on it — the same treatment an input
   * save gets, since a bars-only preview would silently drop the plots and
   * trades — while a script that never ran gets the raw-candle preview.
   * Returns the picked data name, or undefined.
   */
  async changeRunData(uri?: vscode.Uri): Promise<string | undefined> {
    const ctx = await this.resolveChartContext(uri);
    if (!ctx) return undefined;
    const chartKey = canonicalChartKey(ctx.doc.uri.fsPath);
    const previous = getRememberedData(this.context, ctx.workdir, chartKey);
    const data = await pickRunData(this.context, ctx.workdir, chartKey, ctx.pythonBin, this.output);
    if (!data) return undefined;

    const hasResults = !!resolveScriptOutputPair(ctx.workdir, ctx.doc.uri.fsPath);
    const chartOpen = this.chartManager?.hasOpenChart(chartKey) === true;
    // Re-picking the very same feed must not recompute a chart that is already
    // showing exactly that result.
    if (chartOpen && data === previous && hasResults && this.activeChartKey !== chartKey) {
      return data;
    }
    if (chartOpen && (hasResults || this.activeChartKey === chartKey)) {
      // New backtest data: a live chart on it gives way to a backtest
      await this.rerunOpenChart(chartKey, false);
    } else if (this.activeChartKey !== chartKey) {
      this.startPreview(chartKey, ctx.workdir, ctx.pythonBin, data);
    }
    return data;
  }

  /**
   * Open a script's chart from its persisted CSV + visualization NDJSON.
   * Disk is authoritative whenever no run is actively streaming to this
   * chart, so this works after extension reload and never depends on a dormant
   * in-memory snapshot. Before the first run (no output pair yet), fall back to
   * the bound OHLCV data as a bars-only preview.
   */
  async openChart(uri?: vscode.Uri): Promise<void> {
    const doc = await this.resolveDocument(uri);
    if (!doc) return;
    if (doc.languageId !== 'pine' && !isPythonSyntax(doc.languageId)) {
      void vscode.window.showWarningMessage('PyneIDE: open a Pyne (.py) or Pine (.pine) script.');
      return;
    }
    const workdir = await this.resolveOrInitWorkdir(doc, doc.uri.fsPath);
    if (!workdir) return;
    const chartKey = canonicalChartKey(doc.uri.fsPath);

    // While a run is live, its stream is newer than the files being written.
    // Keep showing that transient state; the next idle click reloads from disk.
    if (this.activeChartKey === chartKey) {
      this.chartManager?.reveal(chartKey);
      return;
    }
    setChartScript(this.context, chartKey, doc.uri.fsPath);

    const rememberedData = getRememberedData(this.context, workdir, chartKey);
    const dataPath = rememberedData
      ? path.join(workdir, 'data', `${rememberedData}.ohlcv`)
      : undefined;
    const pair = resolveScriptOutputPair(workdir, doc.uri.fsPath);
    if (pair) {
      this.supersedePreview(chartKey);
      try {
        const preview = buildOutputPreview(pair, dataPath);
        this.chartManager?.openOutputPreview(chartKey, preview.events);
        if (preview.warnings.length) {
          void vscode.window.showWarningMessage(
            `PyneIDE: chart opened with ${preview.warnings.length} ignored output record(s).`
          );
        }
      } catch (err) {
        void vscode.window.showErrorMessage(
          `PyneIDE: could not open saved chart — ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      return;
    }

    const pythonBin = await this.manager.ensureReady(
      'Previewing OHLCV data needs the Python environment. Set it up now?', doc.uri
    );
    if (!pythonBin) return;
    let data = rememberedData;
    if (!data) {
      data = await pickRunData(this.context, workdir, chartKey, pythonBin, this.output);
    }
    if (!data) return;
    this.chartManager?.reveal(chartKey);
    this.startPreview(chartKey, workdir, pythonBin, data);
  }

  /** Re-pick the chart's source in the mode it was opened in. */
  async reselectChartData(chartKey: string, live: boolean): Promise<void> {
    const uri = this.chartScriptUri(chartKey);
    const doc = await vscode.workspace.openTextDocument(uri).then(
      (d) => d,
      () => undefined
    );
    if (!doc) return;
    if (live) {
      await this.runLive(doc.uri, true);
    } else {
      await this.changeRunData(doc.uri);
    }
  }

  /** Spawn (or replace) a data-only preview streaming raw candles to a chart. */
  private startPreview(chartKey: string, workdir: string, pythonBin: string, data: string): void {
    this.supersedePreview(chartKey);
    let run: BridgeRun;
    run = BridgeRun.start({
      pythonBin,
      bridgeRoot: vscode.Uri.joinPath(this.context.extensionUri, 'python').fsPath,
      data,
      workdir,
      dataOnly: true,
      onEvent: (event) => {
        // A later preview or a real run may have superseded this one; drop its
        // trailing events so they never land on a panel showing something else.
        if (this.previewRuns.get(chartKey) === run) this.listener?.onEvent(event, chartKey);
      },
      onLog: (line) => this.output.appendLine(line),
    });
    this.previewRuns.set(chartKey, run);
    void run.exited.then(() => {
      if (this.previewRuns.get(chartKey) === run) {
        this.previewRuns.delete(chartKey);
        // A closed preview can release its snapshot once streaming ends.
        this.chartManager?.reconcile();
      }
    });
  }

  /** Stop the chart's active preview (if any) so it stops emitting events. */
  private supersedePreview(chartKey: string): void {
    const preview = this.previewRuns.get(chartKey);
    if (preview) {
      this.previewRuns.delete(chartKey);
      preview.cancel();
    }
  }

  private async resolveDocument(uri?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    if (uri) return vscode.workspace.openTextDocument(uri);
    return vscode.window.activeTextEditor?.document;
  }

  async runDocument(doc: vscode.TextDocument, options?: RunOptions): Promise<void> {
    // Run now restarts a run in flight, so a double-click is a plausible
    // accident: without this guard both clicks would pass the activeRun check
    // (it is only armed once the bridge is spawned) and start two bridges.
    if (this.startPending) return;
    this.startPending = true;
    let prepared: PreparedRun | undefined;
    try {
      prepared = await this.prepareRun(doc);
    } finally {
      // executeRun runs synchronously up to `activeRun = run`, so the guard can
      // be dropped here — no click can interleave before the slot is taken.
      this.startPending = false;
    }
    if (!prepared) return;
    await this.executeRun({
      ...prepared,
      profile: options?.profile,
      robustness: options?.robustness,
    });
  }

  private chartScriptUri(chartKey: string): vscode.Uri {
    return vscode.Uri.file(chartScript(this.context, chartKey));
  }

  /** Re-run a visible script chart after something its result depends on
   * changed (input TOML saved, bound OHLCV data re-picked). With `keepLive`, a
   * live chart streaming to it restarts as a live chart. */
  async rerunOpenChart(chartKey: string, keepLive = true): Promise<void> {
    if (
      this.debugSession ||
      this.activeRunIsDebug ||
      !this.chartManager?.hasOpenChart(chartKey)
    ) {
      return;
    }

    let live = false;
    if (this.activeRun) {
      // Never interrupt an unrelated script just because another chart changed.
      if (this.activeChartKey !== chartKey) return;
      live = keepLive && this.live !== undefined;
      await this.drainActiveRun();
    }

    // State may have changed while the previous normal run was draining.
    if (this.debugSession || this.activeRunIsDebug || !this.chartManager.hasOpenChart(chartKey)) {
      return;
    }
    if (live) {
      await this.runLive(this.chartScriptUri(chartKey));
      return;
    }
    const doc = await vscode.workspace.openTextDocument(this.chartScriptUri(chartKey));
    await this.runDocument(doc);
  }

  /** Whether a script's live chart runs in `pythonBin`. */
  liveRunsOn(pythonBin: string): boolean {
    return this.activeRun !== undefined && this.live?.pythonBin === pythonBin;
  }

  /**
   * Stops the script's live chart running in `pythonBin` for a package
   * change. The returned callback runs the script live again on its chart,
   * when the chart is still open and no other run took the slot meanwhile.
   */
  async pauseLiveForPackageChange(pythonBin: string): Promise<() => void> {
    const chartKey = this.activeChartKey;
    if (!this.liveRunsOn(pythonBin) || !chartKey) return () => undefined;
    await this.drainActiveRun();
    return () => {
      if (this.activeRun || this.startPending || !this.chartManager?.hasOpenChart(chartKey)) return;
      void this.runLive(this.chartScriptUri(chartKey));
    };
  }

  /**
   * Run Live: the script on a provider's history, then on its live feed (data
   * only, the run never trades). The target is remembered per script: the
   * first Run Live, and every one with `reselect`, picks it in the Symbol
   * Browser.
   */
  async runLive(uri?: vscode.Uri, reselect = false): Promise<void> {
    if (this.startPending) return;
    const ctx = await this.resolveChartContext(uri);
    if (!ctx) return;
    const chartKey = canonicalChartKey(ctx.doc.uri.fsPath);
    const remembered = reselect ? undefined : getLiveTarget(this.context, chartKey);
    const target = remembered ?? (await this.pickLive(ctx.doc, ctx.workdir, ctx.pythonBin));
    if (!target || this.startPending) return;
    this.startPending = true;
    let script: PreparedScript | undefined;
    let hub: HubLease | undefined;
    try {
      script = await this.prepareScript(ctx.doc, { clearOutput: true });
      if (!remembered) await setLiveTarget(this.context, chartKey, target);
      // A live run shares the workdir's providers with the other live processes.
      // Its start yields, so the guard holds until executeRun takes the run slot.
      if (script) hub = await this.providerHubs?.acquire(script.pythonBin, script.workdir);
    } finally {
      this.startPending = false;
    }
    if (!script) return;
    await this.executeRun({ ...script, live: target, hub });
  }

  /**
   * A script's live chart switched timeframe on its toolbar (undefined: ask for
   * a custom one): remember the target on the new timeframe and run live on it.
   */
  async changeLiveTimeframe(chartKey: string, timeframe: string | undefined): Promise<void> {
    const target = getLiveTarget(this.context, chartKey);
    if (!target) return;
    const picked = timeframe ?? (await askTimeframe(providerTimeframe(target.provider)));
    if (!picked) return;
    await setLiveTarget(this.context, chartKey, {
      ...target,
      provider: withTimeframe(target.provider, picked),
    });
    await this.runLive(this.chartScriptUri(chartKey));
  }

  private async pickLive(
    doc: vscode.TextDocument,
    workdir: string,
    pythonBin: string
  ): Promise<LiveTarget | undefined> {
    if (!this.pickLiveTarget) return undefined;
    const chartKey = canonicalChartKey(doc.uri.fsPath);
    const previous = getLiveTarget(this.context, chartKey);
    return this.pickLiveTarget(
      {
        scriptName: path.basename(doc.uri.fsPath),
        strategy: STRATEGY_DECLARATION_RE.test(doc.getText().slice(0, STRATEGY_HEAD_CHARS)),
        timeframe: previous && providerTimeframe(previous.provider),
        from: previous?.from ?? DEFAULT_LIVE_FROM,
        historyTrades: previous?.historyTrades ?? true,
      },
      { workdir, pythonBin, resource: doc.uri }
    );
  }

  /**
   * Resolve a `pyne` launch config into an attach config on the bridge's
   * debugpy endpoint (see debug/pyneDebug.ts). Starts the run in the
   * background; returns null (silently aborting the debug session) when any
   * pipeline step is declined or the endpoint never arrives.
   */
  async resolveDebugLaunch(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): Promise<vscode.DebugConfiguration | null> {
    const doc = config.script
      ? await vscode.workspace.openTextDocument(String(config.script))
      : vscode.window.activeTextEditor?.document;
    if (!doc) {
      void vscode.window.showWarningMessage('PyneIDE: no script to debug.');
      return null;
    }

    // "Run Without Debugging" falls back to a plain run.
    if (config.noDebug) {
      void this.runDocument(doc);
      return null;
    }

    // Debugging needs a truthful sourcemap, which only exists for v6 (a v4/v5
    // source is compiled through an internal v6 conversion). Offer an in-place
    // upgrade; plain run stays available for v4/v5 above.
    if (doc.languageId === 'pine') {
      const version = detectPineVersion(doc.getText().slice(0, DETECT_HEAD_BYTES));
      if (version === undefined || version < 6) {
        const label = version === undefined ? '(unversioned)' : `v${version}`;
        const choice = await vscode.window.showWarningMessage(
          `PyneIDE: debugging requires Pine v6. This script is Pine ${label}. ` +
            'Convert it to v6 now? (in-place; you can Undo)',
          { modal: true },
          'Convert to v6'
        );
        if (choice !== 'Convert to v6') return null;
        if (!(await this.compile.convertActiveToV6(doc))) return null;
      }
    }

    const prepared = await this.prepareRun(doc, {
      data: typeof config.data === 'string' && config.data ? config.data : undefined,
    });
    if (!prepared) return null;

    const ep = await this.spawnDebugRun(prepared);
    if (!ep) return null;
    // Hand the live endpoint to the adapter factory. On a restart VSCode reuses
    // THIS resolved config (dead port and all) without re-resolving, so the
    // factory reads pyneManaged/data to spawn a fresh bridge (acquireDebugEndpoint).
    this.pendingDebugEndpoint = ep;

    const justMyCode =
      typeof config.justMyCode === 'boolean'
        ? config.justMyCode
        : vscode.workspace
            .getConfiguration('pyneide', doc.uri)
            .get<boolean>('debug.justMyCode', true);
    return {
      ...config,
      request: 'attach',
      connect: { host: ep.host, port: ep.port },
      pyneManaged: true,
      // A .pine launch debugs at the Pine level: the adapter factory builds a
      // sourcemap translator from this (see debug/pyneDebug.ts). Survives a
      // restart along with the rest of the resolved config.
      ...(doc.languageId === 'pine' ? { pineSource: doc.uri.fsPath } : {}),
      // Freeze the resolved data + security args so a restart reuses them
      // instead of re-prompting (the run pipeline reads them back verbatim).
      data: prepared.data,
      security: prepared.security ?? [],
      justMyCode,
      // Keep stepping inside the user's Pyne script, never in the runner.
      // Both the bridge and (in dev) the editable pynecore checkout live
      // outside site-packages, so justMyCode would treat them as user code
      // and stepping past the last line of a bar would surface runner
      // internals (script_runner.run_main, lib._plot_data.update, ...).
      rules: [
        { path: '**/pyneide_bridge/**', include: false },
        { path: '**/pynecore/**', include: false },
      ],
      // Methods and class-valued attributes are noise when expanding a value, so
      // pydevd hides them globally. `special` (dunders) and `protected` (`_name`)
      // are INLINE, not hidden: PyneComp emits meaningful dunder locals
      // (`__block_result__`, `__switch__`, ...) and `_name`-renamed params
      // (`_type`), all of which the developer needs — the DAP proxy curates the
      // frame (drops only the `__state__` plumbing) and strips dunder noise from
      // object expansions itself, which a single global flag can't separate.
      // NB: debugpy defaults every unset key to `all` ("group"), not pydevd's
      // per-key default, so protected/special MUST be set explicitly. launch.json
      // can override any group.
      variablePresentation: {
        special: 'inline',
        protected: 'inline',
        function: 'hide',
        class: 'hide',
        ...((config.variablePresentation as Record<string, unknown> | undefined) ?? {}),
      },
    };
  }

  /**
   * Provide the debugpy endpoint the `pyne` adapter factory should connect to.
   *
   * VSCode restart reuses the RESOLVED attach config (whose port died with the
   * first launch's bridge) and re-invokes the factory WITHOUT re-running config
   * resolution — so a fresh live endpoint is minted here, not in resolveDebugLaunch:
   *  - user-authored `attach`: connect to their endpoint verbatim;
   *  - initial launch: hand over the endpoint resolveDebugLaunch just spawned;
   *  - restart: drain the run the terminated session left cancelling, then spawn
   *    a fresh bridge for the same script (recompiling, reusing the picked data).
   */
  async acquireDebugEndpoint(
    config: vscode.DebugConfiguration
  ): Promise<{ host: string; port: number } | undefined> {
    const connect = config.connect as { host?: string; port?: number } | undefined;
    if (!config.pyneManaged) {
      return connect?.port ? { host: connect.host ?? '127.0.0.1', port: connect.port } : undefined;
    }
    const pending = this.pendingDebugEndpoint;
    if (pending && connect?.port === pending.port) {
      this.pendingDebugEndpoint = undefined;
      return pending;
    }
    return this.relaunchDebug(config);
  }

  /** Spawn a bridge run in the background and resolve once it reports its
   * debugpy endpoint; undefined if the run dies or times out first. */
  private async spawnDebugRun(
    prepared: PreparedRun
  ): Promise<{ host: string; port: number } | undefined> {
    let onEndpoint: (ep: { host: string; port: number }) => void;
    const endpoint = new Promise<{ host: string; port: number } | undefined>((resolve) => {
      onEndpoint = resolve;
      setTimeout(() => resolve(undefined), DEBUG_ENDPOINT_TIMEOUT_MS);
    });
    const runDone = this.executeRun({
      ...prepared,
      debug: { onEndpoint: (host, port) => onEndpoint({ host, port }) },
    });
    // A run that dies before reporting the endpoint (spawn failure, bad
    // script) must abort the debug session instead of waiting for the timeout.
    const ep = await Promise.race([endpoint, runDone.then(() => undefined)]);
    if (!ep) {
      this.output.appendLine('Debug launch aborted: no debugpy endpoint from the bridge.');
      if (this.activeRun) void this.stopRun(this.activeRun);
      return undefined;
    }
    return ep;
  }

  /** Restart path: rebuild the run pipeline for a resolved config and spawn a
   * fresh bridge, after draining the previous run the terminate left cancelling. */
  private async relaunchDebug(
    config: vscode.DebugConfiguration
  ): Promise<{ host: string; port: number } | undefined> {
    await this.drainActiveRun();
    const script = typeof config.script === 'string' ? config.script : undefined;
    if (!script) {
      void vscode.window.showWarningMessage('PyneIDE: cannot restart debugging — no script.');
      return undefined;
    }
    const doc = await vscode.workspace.openTextDocument(script);
    const prepared = await this.prepareRun(doc, {
      data: typeof config.data === 'string' && config.data ? config.data : undefined,
      security: Array.isArray(config.security)
        ? (config.security as unknown[]).filter((s): s is string => typeof s === 'string')
        : undefined,
    });
    if (!prepared) return undefined;
    return this.spawnDebugRun(prepared);
  }

  /**
   * Stop a run: graceful cancel first, hard kill if the process does not exit
   * within the grace window. The escalation is not optional — `cancel()` is
   * only a JSON line on the bridge's stdin, so a bridge that hangs before it
   * reads stdin (broken venv, failed debugpy attach, a tight loop in user code
   * that never yields between bars) would never exit, and because there is
   * exactly one run slot that would wedge every later run until a window
   * reload. Resolves once the process is really gone.
   */
  private async stopRun(run: BridgeRun): Promise<void> {
    run.cancel();
    const killer = setTimeout(() => run.kill(), RUN_DRAIN_GRACE_MS);
    try {
      await run.exited;
    } finally {
      clearTimeout(killer);
    }
  }

  /** Stop the active run and wait for the process to exit, so a restart's fresh
   * launch never hits the "in progress" guard. executeRun clears `activeRun` on
   * exit, before this await resumes. */
  private async drainActiveRun(): Promise<void> {
    const run = this.activeRun;
    if (!run) return;
    await this.stopRun(run);
  }

  /** Shared pipeline: compile (Pine), env, workdir, data, security. */
  private async prepareRun(
    doc: vscode.TextDocument,
    overrides?: { data?: string; security?: string[] }
  ): Promise<PreparedRun | undefined> {
    const script = await this.prepareScript(doc);
    if (!script) return undefined;
    const { pythonBin, scriptPath, sourcePath, workdir, chartKey: sourceKey } = script;

    // Data is bound to the user's source file, folded onto the canonical chart
    // key (a .pine and its compiled .py share one chart + one data binding), so
    // it stays stable across recompiles and matches the chart's key (Part B).
    let data = overrides?.data ?? getRememberedData(this.context, workdir, sourceKey);
    if (!data) {
      this.output.appendLine(`Workdir resolved: ${workdir} — opening data picker.`);
      data = await pickRunData(this.context, workdir, sourceKey, pythonBin, this.output);
    }
    if (!data) {
      this.output.appendLine('Run stopped: no data selected.');
      return undefined;
    }

    // Resolve request.security() data requirements. A debug restart reuses the
    // frozen args (overrides.security) so it never re-prompts; a fresh run asks
    // only for what the core cannot resolve from the chart feed or symbol map.
    let security = overrides?.security;
    if (security === undefined) {
      const resolved = await this.resolveSecurity(pythonBin, scriptPath, data, workdir, sourceKey);
      if (resolved === undefined) {
        this.output.appendLine('Run stopped: security data selection cancelled.');
        return undefined;
      }
      security = resolved;
    }

    return { pythonBin, scriptPath, sourcePath, data, workdir, chartKey: sourceKey, security };
  }

  /**
   * The run pipeline up to the data: stop the run in flight, save, check the
   * library calls, compile (Pine), and resolve the environment and the workdir.
   */
  private async prepareScript(
    doc: vscode.TextDocument,
    { clearOutput = false }: { clearOutput?: boolean } = {}
  ): Promise<PreparedScript | undefined> {
    // There is exactly one run slot, so starting a run means the one in flight
    // has to go. Asking to run is unambiguous — restart instead of refusing.
    if (this.activeRun) {
      // A debug run is the exception: killing its bridge would leave VSCode's
      // debug session pointing at a dead debuggee, so that stays user-driven.
      if (this.activeRunIsDebug || this.debugSession) {
        const session = this.debugSession;
        void vscode.window
          .showWarningMessage(
            'PyneIDE: a debug session is running. Stop it first.',
            ...(session ? ['Stop Debugging'] : [])
          )
          .then((choice) => {
            if (choice === 'Stop Debugging' && session) void vscode.debug.stopDebugging(session);
          });
        return undefined;
      }
      const previous = this.activeScriptName;
      const sameScript = this.activeChartKey === canonicalChartKey(doc.uri.fsPath);
      this.output.appendLine(`Stopping the run in progress (${previous}) to start a new one.`);
      await this.drainActiveRun();
      if (!sameScript) {
        vscode.window.setStatusBarMessage(`$(debug-stop) PyneIDE: stopped ${previous}`, 4000);
      }
    }
    if (clearOutput) this.output.clear();
    if (doc.isDirty) await doc.save();
    const libraryErrors = this.libraryDiagnostics?.checkNow(doc) ?? [];
    if (libraryErrors.length > 0) {
      void vscode.window.showErrorMessage(
        `PyneIDE: fix ${libraryErrors.length} workspace-library argument ` +
          `error${libraryErrors.length === 1 ? '' : 's'} before running.`
      );
      this.output.appendLine(
        `Run stopped: ${libraryErrors.length} workspace-library argument error(s).`
      );
      return undefined;
    }

    // Resolve the runnable .py: a Pine run always compiles in the background
    // (content-hash cache skips the API when nothing changed).
    this.output.appendLine(`Run requested: ${doc.uri.fsPath} (${doc.languageId})`);
    let scriptPath = doc.uri.fsPath;
    if (doc.languageId === 'pine') {
      const compiled = await this.compile.ensureCompiledForRun(doc);
      if (!compiled) {
        this.output.appendLine('Run stopped: compilation did not produce a runnable .py.');
        return undefined;
      }
      scriptPath = compiled;
    } else if (isPythonSyntax(doc.languageId)) {
      if (detectPyne(doc.getText().slice(0, DETECT_HEAD_BYTES)) === undefined) {
        void vscode.window.showWarningMessage(
          'PyneIDE: this is not a Pyne script (the module docstring must start with @pyne).'
        );
        return undefined;
      }
    } else {
      void vscode.window.showWarningMessage(
        'PyneIDE: open a Pyne (.py) or Pine (.pine) script to run.'
      );
      return undefined;
    }

    this.output.appendLine(`Compiled OK, checking Python environment for: ${scriptPath}`);
    const pythonBin = await this.manager.ensureReady(
      'Running Pyne scripts needs the Python environment. Set it up now?', doc.uri
    );
    if (!pythonBin) {
      this.output.appendLine('Run stopped: no Python environment available.');
      return undefined;
    }

    const workdir = await this.resolveOrInitWorkdir(doc, scriptPath);
    if (!workdir) {
      this.output.appendLine('Run stopped: no Pyne workdir resolved.');
      return undefined;
    }
    return {
      pythonBin,
      scriptPath,
      sourcePath: doc.uri.fsPath,
      workdir,
      chartKey: canonicalChartKey(doc.uri.fsPath),
    };
  }

  /**
   * Resolve the script's cross-symbol `request.security()` feeds, prompting only
   * for the remainder the core cannot resolve. Returns the explicit `--security`
   * args (possibly empty), or `undefined` when the user cancelled the run. An
   * unsupported/failed inspection warns once and continues with no args.
   */
  private async resolveSecurity(
    pythonBin: string,
    scriptPath: string,
    data: string,
    workdir: string,
    chartKey: string
  ): Promise<string[] | undefined> {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Checking data requirements…' },
      () =>
        this.securityData.resolveSecurityData({
          pythonBin,
          workdir,
          scriptPath,
          dataStem: data,
          chartKey,
        })
    );
    if (result.cancelled) return undefined;
    if (result.unsupported && !this.securityUnsupportedWarned) {
      this.securityUnsupportedWarned = true;
      void vscode.window.showWarningMessage(
        'PyneIDE: could not check request.security() data requirements — running without ' +
          'automatic data resolution. Update PyneCore for symbol-map resolution.'
      );
    }
    return result.security;
  }

  /**
   * Inspect the active script's `request.security()` data requirements and print
   * the classified bucket report to the Run output channel — no prompting, no
   * run (the `pyneide.showDataRequirements` command).
   */
  async showDataRequirements(uri?: vscode.Uri): Promise<void> {
    const doc = await this.resolveDocument(uri);
    if (!doc) return;
    if (doc.isDirty) await doc.save();

    let scriptPath = doc.uri.fsPath;
    if (doc.languageId === 'pine') {
      const compiled = await this.compile.ensureCompiledForRun(doc);
      if (!compiled) {
        void vscode.window.showWarningMessage(
          'PyneIDE: compilation did not produce a runnable .py to inspect.'
        );
        return;
      }
      scriptPath = compiled;
    } else if (
      !isPythonSyntax(doc.languageId) ||
      detectPyne(doc.getText().slice(0, DETECT_HEAD_BYTES)) === undefined
    ) {
      void vscode.window.showWarningMessage(
        'PyneIDE: open a Pyne (.py) or Pine (.pine) script to inspect its data requirements.'
      );
      return;
    }

    const pythonBin = await this.manager.ensureReady(
      'Checking data requirements needs the Python environment. Set it up now?', doc.uri
    );
    if (!pythonBin) return;
    const workdir = await this.resolveOrInitWorkdir(doc, scriptPath);
    if (!workdir) return;
    const chartKey = canonicalChartKey(doc.uri.fsPath);
    let data = getRememberedData(this.context, workdir, chartKey);
    if (!data) data = await pickRunData(this.context, workdir, chartKey, pythonBin, this.output);
    if (!data) return;

    const inspection = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Checking data requirements…' },
      () => this.securityData.inspectSecurityRequirements(pythonBin, workdir, scriptPath, data!)
    );
    this.output.show(true);
    this.output.appendLine(`--- Data requirements: ${path.basename(doc.uri.fsPath)} on ${data}`);
    if (!inspection) {
      this.output.appendLine('  inspection failed (see log above).');
      return;
    }
    if (!inspection.supported) {
      this.output.appendLine('  unsupported by this PyneCore — update it for data-requirement reporting.');
      return;
    }
    this.printRequirements(inspection);
  }

  private printRequirements(inspection: {
    chartSymbol?: string;
    chartTf?: string;
    chartMain: SecurityRequirementItem[];
    sameSymbolOtherTf: SecurityRequirementItem[];
    crossSymbol: SecurityRequirementItem[];
    dynamic: SecurityRequirementItem[];
  }): void {
    const chart = inspection.chartSymbol
      ? `${inspection.chartSymbol}${inspection.chartTf ? ` @ ${inspection.chartTf}` : ''}`
      : '(unknown)';
    this.output.appendLine(`  chart feed: ${chart}`);
    const section = (title: string, items: SecurityRequirementItem[]): void => {
      if (items.length === 0) return;
      this.output.appendLine(`  ${title}:`);
      for (const req of items) {
        const label = `${req.symbol ?? '?'} @ ${req.timeframe ?? '?'}`;
        let note = '';
        if (req.hasGlobalMap && req.mappedNativeSymbol) {
          note = ` -> ${req.mappedProvider}:${req.mappedNativeSymbol}` +
            ` [${req.mappedFileExists ? 'ok' : 'missing'}]`;
        } else if (req.downloadSuggestion) {
          note = ` -> no mapping (${req.downloadSuggestion})`;
        }
        this.output.appendLine(`    - ${label}${note}`);
      }
    };
    section('chart-symbol feeds', inspection.chartMain);
    section('same symbol, other timeframe', inspection.sameSymbolOtherTf);
    section('cross-symbol', inspection.crossSymbol);
    section('dynamic (resolved at run time)', inspection.dynamic);
    const total =
      inspection.chartMain.length +
      inspection.sameSymbolOtherTf.length +
      inspection.crossSymbol.length +
      inspection.dynamic.length;
    if (total === 0) this.output.appendLine('  no request.security() calls.');
  }

  /**
   * Resolve the workdir for a run; when the chain finds nothing, offer the
   * one-click project initialization — never silently adopt a folder.
   */
  private async resolveOrInitWorkdir(
    doc: vscode.TextDocument,
    scriptPath: string
  ): Promise<string | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const resolve = (): string | undefined => {
      const res = resolveWorkspaceWorkdir(folder, path.dirname(scriptPath));
      return res?.exists ? res.path : undefined;
    };
    const existing = resolve();
    if (existing) return existing;

    const choice = await vscode.window.showInformationMessage(
      'PyneIDE: no Pyne workdir found for this script. Initialize the project first?',
      'Initialize Project'
    );
    if (choice !== 'Initialize Project') return undefined;
    await vscode.commands.executeCommand('pyneide.createWorkspace');
    return resolve();
  }

  // --- bar-level controls ---------------------------------------------------

  /** Debugger execution state, reported by the DAP proxy (real stops only —
   * intermediate run-to-bar stops are swallowed in the proxy). */
  onDebugExecState(stopped: boolean, threadId?: number, position?: ChartDebugPosition): void {
    this.debugStopped = stopped;
    if (this.activeChartKey) {
      this.chartManager?.setDebugPosition(this.activeChartKey, stopped ? position : undefined);
    }
    if (threadId !== undefined) this.debugThreadId = threadId;
  }

  /** The active debug proxy registers here so run-to-bar can toggle breakpoints. */
  setDebugControl(control: DebugBreakpointControl): void {
    this.debugControl = control;
    this.fastChartBreakpointTimestamps = [];
    this.activeRun?.setChartBreakpointTimestamps([]);
  }

  /** The proxy publishes only chart-managed breakpoints with no base/hit/log
   * condition; the bridge can park exactly at these bars at native run speed. */
  onFastChartBreakpointsChanged(timestamps: number[]): void {
    this.fastChartBreakpointTimestamps = timestamps;
    this.activeRun?.setChartBreakpointTimestamps(timestamps);
  }

  /**
   * Abort an in-flight run-to-bar fly: breakpoints were removed for the fast
   * stretch, so they MUST be restored if the user takes manual control (or the
   * run ends) before the crawl handoff re-arms them. Disarm the bar stop first
   * so the restore does not re-add it (manual control means: no bar stop).
   */
  private abortFly(): void {
    if (!this.flyToBar) return;
    this.flyToBar = undefined;
    this.debugControl?.setBarStopArmed(false);
    void this.debugControl?.restoreBreakpoints();
  }

  /**
   * Next bar while stopped in the debugger: arm the hidden bar-stop breakpoint
   * (top of the next bar) and continue, so one press advances exactly one bar
   * regardless of the user's breakpoints. Without a known bar-stop location,
   * fall back to a plain continue (relies on a per-bar user breakpoint).
   */
  private async nextBarDebug(): Promise<void> {
    if (this.debugControl?.canBarStop()) {
      await this.debugControl.armBarStop();
    }
    await this.continueDebugger();
  }

  /**
   * Run-to-bar handoff: the feed has flown (breakpoints off) to near the
   * target. Restore breakpoints, then free the feed — the per-bar breakpoint
   * now fires and the proxy auto-continues the last few bars until `target`.
   */
  private async handoffFly(): Promise<void> {
    const run = this.activeRun;
    if (!run || !this.debugControl) return;
    // Order matters: the breakpoints must be armed in the debuggee BEFORE the
    // feed is released, or the target bar's main() runs untraced and flies past.
    await this.debugControl.restoreBreakpoints();
    run.resume();
  }

  /** While the feed is silently parked at a chart-bar boundary, swap the
   * matching source breakpoints into/out of debugpy before releasing it. */
  private async handoffChartBreakpoint(
    run: BridgeRun,
    phase: 'enter' | 'leave',
    timestamp: number
  ): Promise<void> {
    try {
      // Explicit Run to bar already owns breakpoint scheduling and skips every
      // intermediate stop, including visual chart targets on the way.
      if (!this.flyToBar) {
        if (phase === 'enter') await this.debugControl?.armChartBreakpoints(timestamp);
        else await this.debugControl?.disarmChartBreakpoints();
      }
    } catch (error) {
      this.output.appendLine(
        `Chart breakpoint handoff failed: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      if (this.activeRun === run) run.resume();
    }
  }

  private async continueDebugger(): Promise<void> {
    if (!this.debugSession || this.debugThreadId === undefined) return;
    try {
      await this.debugSession.customRequest('continue', { threadId: this.debugThreadId });
    } catch {
      // Session died in the meantime: the run-end path cleans up.
    }
  }

  /** Route a control action to the active run (commands + control menu). */
  control(action: RunControlAction): void {
    const run = this.activeRun;
    if (!run) return;
    // A live feed cannot wait: holding it back would only pile the updates up
    if (this.live && action !== 'cancel') return;
    // Any manual control aborts a run-to-bar: restore the fly's breakpoints and
    // disarm the proxy's target bar.
    this.abortFly();
    this.debugControl?.setRunToBarTarget(undefined);
    switch (action) {
      case 'pause':
        void this.debugControl?.disarmBarStop();
        run.pause();
        break;
      case 'resume':
        void this.debugControl?.disarmBarStop();
        run.resume();
        if (this.debugStopped) void this.continueDebugger();
        break;
      case 'step':
        if (this.debugStopped) {
          // Stop at the top of the next bar via the hidden bar-stop breakpoint
          // (one press, one bar) — works with a conditional or no user
          // breakpoint too. The feed is not gated (the breakpoint suspends
          // execution); arming a feed pause here would block the next bar before
          // its breakpoint could hit (the old two-press bug).
          void this.nextBarDebug();
        } else if (this.paused) {
          run.step(1);
        } else {
          run.pause(); // while running, "next bar" means: stop at the next one
        }
        break;
      case 'cancel':
        void this.debugControl?.disarmBarStop();
        void this.stopRun(run);
        break;
    }
  }

  private async runToBar(): Promise<void> {
    if (!this.activeRun || this.live) return;
    // When stopped at a breakpoint the LIVE bar_index is the true current bar;
    // this.barsDone (the async progress counter) can lag it badly under the
    // debug batchSize=1 chart-render backlog. Read it once and use it for the
    // prompt, the validation, AND sizing the fly below — a stale base makes the
    // fly overshoot the target (the "stopped at 153" bug).
    const liveBar = this.debugStopped
      ? await this.debugControl?.currentBarIndex(this.debugThreadId)
      : undefined;
    const currentBar = liveBar ?? this.barsDone;
    const value = await vscode.window.showInputBox({
      prompt: `Run to bar (current: ${currentBar.toLocaleString()}, total: ${this.barsTotal.toLocaleString()})`,
      validateInput: (input) => {
        const n = Number(input);
        if (!Number.isInteger(n)) return 'Enter a whole bar number';
        if (n <= currentBar) return `Must be greater than the current bar (${currentBar})`;
        return undefined;
      },
    });
    const target = Number(value);
    const run = this.activeRun;
    if (!value || !Number.isInteger(target) || !run || target <= currentBar) return;
    // The proxy lands the stop exactly at bar_index === target, reading the live
    // bar_index in-session (race-free); the fly below only gets the feed close.
    this.debugControl?.setRunToBarTarget(target);

    if (this.debugStopped) {
      // At a breakpoint: any active breakpoint would otherwise stop (and trace)
      // every bar on the way — unusably slow. Fast path: remove breakpoints so
      // the debuggee runs untraced, arm a BRIDGE-side run-to target so the feed
      // self-pauses (on its own thread, race-free) a couple bars short of the
      // goal, then restore breakpoints while it is parked and crawl the last few
      // bars to land exactly on `target`. The crawl lands on the hidden bar-stop
      // breakpoint (top of each bar) — so run-to-bar no longer needs a user
      // breakpoint at all; it falls back to a per-bar user breakpoint only when
      // the bar-stop location is unknown.
      const control = this.debugControl;
      const canBarStop = control?.canBarStop() ?? false;
      const canLand = canBarStop || (control?.hasBreakpoints() ?? false);
      const crawl = RunService.RUN_TO_BAR_CRAWL;
      const runto = target - crawl; // bridge parks the feed here (bars_done)
      if (control && runto > currentBar && canLand) {
        this.flyToBar = { target };
        // Arm the bar stop for the crawl: the restore that precedes the last
        // bars re-sends it, so the target bar suspends even without a user bp.
        if (canBarStop) control.setBarStopArmed(true);
        // Suppress bp (untraced fly) and arm the bridge run-to BEFORE releasing
        // the debugger — both must land while the debuggee is still suspended.
        void (async () => {
          let armed = false;
          try {
            await control.suppressBreakpoints();
            await control.armBridgeRunTo(this.debugThreadId, runto);
            armed = true;
          } catch {
            // Could not arm the fast path: fall back to a plain continue; the
            // proxy still lands the crawl at target on the bar-stop breakpoint.
            this.flyToBar = undefined;
            control.setBarStopArmed(false);
            await control.restoreBreakpoints().catch(() => {});
          }
          // A manual control while we were arming aborts the fly — don't release.
          if (armed && this.flyToBar?.target !== target) return;
          this.continueDebugger();
        })();
        return;
      }
      // Target is within the crawl window (or nothing to fly): arm the bar stop
      // and crawl straight to the target; the proxy auto-continues intermediate
      // bars and lands on `target`.
      if (canBarStop) await control!.armBarStop();
      void this.continueDebugger();
    } else if (this.paused) {
      // Feed paused at a bar boundary: budget covers bars currentBar+1 .. target.
      // A breakpoint hit on the way is auto-continued by the armed target.
      run.step(target - currentBar);
    } else {
      // Free-running with no active stop: pause and budget the feed to the
      // target boundary (the in-flight bar consumes no budget).
      run.pause();
      const budget = target - currentBar - 1;
      if (budget > 0) run.step(budget);
    }
  }

  private async controlMenu(): Promise<void> {
    if (!this.activeRun) return;
    if (this.live) {
      await this.liveControlMenu();
      return;
    }
    type Item = vscode.QuickPickItem & { action: RunControlAction | 'runToBar' };
    const items: Item[] =
      this.paused || this.debugStopped
        ? [
            ...(this.paused ? [{ label: '$(debug-continue) Resume', action: 'resume' } as Item] : []),
            { label: '$(debug-step-over) Next bar', action: 'step' },
            { label: '$(run-below) Run to bar…', action: 'runToBar' },
            { label: '$(debug-stop) Stop run', action: 'cancel' },
          ]
        : [
            { label: '$(debug-pause) Pause at next bar', action: 'pause' },
            { label: '$(run-below) Run to bar…', action: 'runToBar' },
            { label: '$(debug-stop) Stop run', action: 'cancel' },
          ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `${this.activeScriptName}: bar ${this.barsDone} / ${this.barsTotal}`,
    });
    if (!pick) return;
    if (pick.action === 'runToBar') await this.runToBar();
    else this.control(pick.action);
  }

  private async liveControlMenu(): Promise<void> {
    const chartKey = this.activeChartKey;
    const live = this.live;
    if (!chartKey || !live) return;
    type Item = vscode.QuickPickItem & { action: 'stop' | 'chart' };
    const items: Item[] = [
      { label: '$(debug-stop) Stop live chart', action: 'stop' },
      { label: '$(graph-line) Show chart', action: 'chart' },
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `${this.activeScriptName}: live chart of ${live.target.provider}`,
    });
    if (!pick) return;
    if (pick.action === 'stop') this.control('cancel');
    else this.chartManager?.reveal(chartKey);
  }

  private setRunActive(active: boolean): void {
    void vscode.commands.executeCommand('setContext', 'pyneide.runActive', active);
    void vscode.commands.executeCommand('setContext', 'pyneide.runLive', active && this.live !== undefined);
    if (!active) this.setPaused(false);
    this.updateStatusItem(active);
    this.updateContextKey();
    this.codeLensProvider?.refresh();
  }

  private setPaused(paused: boolean): void {
    this.paused = paused;
    void vscode.commands.executeCommand('setContext', 'pyneide.runPaused', paused);
  }

  private updateStatusItem(active: boolean): void {
    if (!active) {
      this.statusItem.hide();
      return;
    }
    if (this.live) {
      this.updateLiveStatusItem(this.live);
      return;
    }
    this.statusItem.tooltip = 'Pyne run — pause, step, stop';
    if (this.robustnessPhase) {
      this.statusItem.text = `$(beaker) ${this.activeScriptName} ${this.robustnessPhase}`;
      this.statusItem.show();
      return;
    }
    const bars = `${this.barsDone.toLocaleString()}/${this.barsTotal.toLocaleString()}`;
    this.statusItem.text = this.paused
      ? `$(debug-pause) ${this.activeScriptName} ${bars} (paused)`
      : `$(pulse) ${this.activeScriptName} ${bars}`;
    this.statusItem.show();
  }

  private updateLiveStatusItem(live: LiveRunState): void {
    const name = this.activeScriptName;
    const what = live.label ? `${name} · ${live.label}` : name;
    const feed = live.feed;
    let text: string;
    if (!live.label) {
      text = `$(cloud-download) ${name}: loading history`;
    } else if (!live.onFeed) {
      text = `$(sync~spin) ${what}: history ${this.barsDone.toLocaleString()}/${this.barsTotal.toLocaleString()}`;
    } else if (feed?.state === 'reconnecting') {
      text = `$(warning) ${what}: reconnecting` + (feed.attempt > 0 ? ` (attempt ${feed.attempt})` : '');
    } else if (feed?.state === 'connecting') {
      text = `$(broadcast) ${what}: connecting`;
    } else if (feed?.state === 'market_closed') {
      text = `$(broadcast) ${what}: market closed`;
    } else if (feed?.state === 'stopped') {
      text = `$(broadcast) ${what}: stopped`;
    } else {
      text = `$(broadcast) LIVE ${what}`;
    }
    this.statusItem.text = text;
    this.statusItem.tooltip =
      `Live chart of ${live.target.provider} — stop, show the chart` +
      (feed?.error ? `\nLast error: ${feed.error}` : '');
    this.statusItem.show();
  }

  // --- run execution ----------------------------------------------------------

  /** Run a script through the bridge: a backtest on `data`, or a live chart on `live`. */
  private async executeRun(opts: {
    pythonBin: string;
    scriptPath: string;
    sourcePath: string;
    data?: string;
    live?: LiveTarget;
    workdir: string;
    chartKey: string;
    security?: string[];
    debug?: { onEndpoint: (host: string, port: number) => void };
    profile?: boolean;
    robustness?: boolean;
    /** A live run's hold on the provider hub, released when the run ends. */
    hub?: HubLease;
  }): Promise<void> {
    const hub = opts.hub;
    const scriptName = path.basename(opts.scriptPath);
    const chartKey = opts.chartKey;
    // A real run owns the chart: stop any data-only preview streaming to it.
    this.supersedePreview(chartKey);
    setChartScript(this.context, chartKey, opts.sourcePath);
    this.activeChartKey = chartKey;
    this.activeRunIsDebug = opts.debug !== undefined;
    this.live = opts.live
      ? { target: opts.live, pythonBin: opts.pythonBin, label: '', onFeed: false, feed: undefined }
      : undefined;
    const mode = opts.live
      ? 'Live'
      : opts.debug
        ? 'Debug'
        : opts.profile
          ? 'Profile'
          : opts.robustness
            ? 'Robustness'
            : 'Run';
    const source = opts.live ? opts.live.provider : (opts.data ?? '');
    this.output.appendLine(`--- ${mode}: ${scriptName} on ${source} (workdir: ${opts.workdir})`);

    let stats: Record<string, number | null> | undefined;
    let errorMessage: string | undefined;
    let errorKind: string | undefined;
    let errorTraceback: string | undefined;
    let errorEvent: ErrorEvent | undefined;
    const trades: TradeRecord[] = [];
    let endBars = 0;
    let cancelled = false;
    let profileFile: string | null | undefined;
    let robustness: RobustnessEvent | undefined;
    /** A live run got past its download: the provider string is good. */
    let started = false;
    // Set once the run exists: the Cancel of the download notification stops it
    let stop = (): void => {};
    const download = opts.live
      ? new LiveDownloadProgress(`PyneIDE: live chart of ${opts.live.provider}`, () => stop())
      : undefined;

    // Script log output is easy to lose among the other channels, so the first
    // script output line (the bridge's scriptLog event: a Pine log.* line or a
    // print()) or bridge warning of a run brings this one up. pynecore's own
    // stderr lines ([BROKER], [SIM], [OHLCV]) do not: a live run writes them
    // from the start. Neither does the history download's coverage warning: a
    // shorter history than requested is normal. Once per run only — a per-bar
    // log.info() would otherwise re-open the panel on every single bar — and
    // preserveFocus so the reveal never steals the caret from the editor.
    let outputRevealed = false;
    const revealOutput = (): void => {
      if (outputRevealed) return;
      outputRevealed = true;
      const cfg = vscode.workspace.getConfiguration('pyneide', vscode.Uri.file(opts.scriptPath));
      if (cfg.get<boolean>('run.revealOutputOnLog', true)) this.output.show(true);
    };

    // A fresh run invalidates previous runtime-error markers.
    this.runtimeDiagnostics.clear();

    this.activeScriptName = scriptName;
    this.barsDone = 0;
    this.barsTotal = 0;
    this.robustnessPhase = undefined;
    this.setRunActive(true);
    this.chartManager?.setLoading(chartKey, true);

    // No progress notification on purpose: the status bar item carries the
    // bar counter (and opens the control menu), the chart shows the stream.
    const run = BridgeRun.start({
      pythonBin: opts.pythonBin,
      bridgeRoot: vscode.Uri.joinPath(this.context.extensionUri, 'python').fsPath,
      script: opts.scriptPath,
      ...(opts.live
        ? {
            live: {
              provider: opts.live.provider,
              from: opts.live.from,
              historyTrades: opts.live.historyTrades,
              outputLimitMB: vscode.workspace
                .getConfiguration('pyneide.live', vscode.Uri.file(opts.scriptPath))
                .get<number>('outputLimitMB', 256),
            },
          }
        : { data: opts.data }),
      workdir: opts.workdir,
      ...(opts.security && opts.security.length ? { security: opts.security } : {}),
      // Debug: listen on a free port and per-bar flushes, so the chart
      // shows every processed bar while execution sits at a breakpoint.
      ...(opts.debug ? { debugpyPort: 0, batchSize: 1 } : {}),
      ...(opts.profile ? { profile: true } : {}),
      ...(opts.robustness ? { robustness: robustnessSettings(vscode.Uri.file(opts.scriptPath)) } : {}),
      ...(hub ? { env: hub.env } : {}),
      onEvent: (event) => {
        switch (event.e) {
          case 'start':
            profileFile = event.outputs.profile;
            started = true;
            download?.close();
            if (this.live) {
              this.live.label = [event.syminfo.tickerid, event.syminfo.period]
                .filter(Boolean)
                .join(' ');
              this.updateStatusItem(true);
            }
            break;
          case 'download':
            download?.update(event);
            break;
          case 'live':
            if (this.live) {
              this.live.onFeed = true;
              this.updateStatusItem(true);
            }
            break;
          case 'feedStatus':
            if (this.live) {
              this.live.feed = event;
              this.updateStatusItem(true);
            }
            break;
          case 'debugpy':
            opts.debug?.onEndpoint(event.host, event.port);
            break;
          case 'debugMain':
            // Where the debugger's hidden "bar stop" breakpoint lands (main's
            // first executable line) — drives Next bar / Run to bar regardless
            // of the user's breakpoints.
            this.debugControl?.setBarStopLocation(event.file, event.line);
            break;
          case 'chartBreakpoint':
            // The Python feed is parked immediately before/after the target
            // bar. The DAP swap completes before resume, so pydevd traces only
            // that bar and the native source breakpoint still owns the stop.
            void this.handoffChartBreakpoint(run, event.phase, event.time);
            break;
          case 'trades':
            trades.push(...event.d);
            break;
          case 'progress':
            this.barsDone = event.done;
            this.barsTotal = event.total;
            this.updateStatusItem(true);
            break;
          case 'state':
            if (event.state === 'paused' && this.flyToBar !== undefined) {
              // Run-to-bar fly: the feed self-paused at the bridge run-to target.
              // Restore breakpoints (it is parked, so they take effect before it
              // moves) and resume — the last few bars crawl on the per-bar
              // breakpoint and the proxy lands exactly on the target. Do NOT
              // surface this as a user-facing pause; it resumes immediately.
              this.flyToBar = undefined;
              void this.handoffFly();
            } else {
              this.setPaused(event.state === 'paused');
            }
            this.updateStatusItem(true);
            break;
          case 'stats':
            stats = event.d;
            break;
          case 'robustnessProgress':
            this.robustnessPhase =
              event.total > 1 ? `${event.phase} ${event.done}/${event.total}` : event.phase;
            this.updateStatusItem(true);
            break;
          case 'robustness':
            robustness = event;
            break;
          case 'error':
            errorMessage = event.code ? `${event.code}: ${event.message}` : event.message;
            errorKind = event.kind;
            errorTraceback = event.traceback;
            errorEvent = event;
            this.output.appendLine(event.traceback);
            // Add Pine locations alongside the raw traceback in the log.
            try {
              const frames = mapTracebackFrames(event.traceback);
              for (const f of frames) {
                this.output.appendLine(
                  `  -> ${path.basename(f.pinePath)}:${f.pineLine} (${path.basename(f.pyPath)}:${f.pyLine})`
                );
              }
            } catch {
              // Mapping is best-effort; the raw traceback is already logged.
            }
            break;
          case 'log':
            this.output.appendLine(`[${event.level}] ${event.message}`);
            if (event.source !== 'download') revealOutput();
            break;
          case 'scriptLog':
            revealOutput();
            break;
          case 'end':
            endBars = event.bars;
            cancelled = event.cancelled;
            break;
        }
        this.listener?.onEvent(event, chartKey);
      },
      onLog: (line) => this.output.appendLine(line),
    });
    this.activeRun = run;
    stop = () => {
      if (this.activeRun === run) void this.stopRun(run);
    };
    if (opts.debug) run.setChartBreakpointTimestamps(this.fastChartBreakpointTimestamps);

    const code = await run.exited;
    hub?.release();
    download?.close();
    this.activeRun = undefined;
    this.live = undefined;
    this.robustnessPhase = undefined;
    this.chartManager?.setDebugPosition(chartKey, undefined);
    this.activeChartKey = undefined;
    this.activeRunIsDebug = false;
    this.debugControl?.setRunToBarTarget(undefined);
    this.flyToBar = undefined;
    this.setRunActive(false);
    this.listener?.onFinished(chartKey);
    // A closed chart can release its snapshot once streaming ends.
    this.chartManager?.reconcile();
    // The debuggee is gone; close the debug session with it.
    if (this.debugSession) {
      void vscode.debug.stopDebugging(this.debugSession);
    }
    if (code !== 0 && !errorMessage) {
      errorMessage = `runner exited with code ${code}`;
    }

    if (errorMessage) {
      this.chartManager?.closeChart(chartKey);
      if (opts.live && errorKind === LIVE_UNSUPPORTED) {
        this.output.appendLine(errorMessage);
        await offerLiveCoreUpdate(vscode.Uri.file(chartKey));
        return;
      }
      if (!opts.live) {
        await forgetRememberedData(this.context, chartKey);
      } else if (!started) {
        // The download or the provider failed: the next Run Live picks again
        await forgetLiveTarget(this.context, chartKey);
      }
      const source = runtimeErrorLocation(
        errorEvent ?? { traceback: errorTraceback ?? '' }, opts.scriptPath, opts.workdir,
        /\.pine$/i.test(chartKey));
      let location = '';
      if (source) {
        location = ` (${path.basename(source.path)}:${source.line})`;
        try {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(source.path));
          const line = Math.max(0, Math.min(source.line - 1, doc.lineCount - 1));
          const diagnostic = new vscode.Diagnostic(
            doc.lineAt(line).range,
            errorMessage,
            vscode.DiagnosticSeverity.Error
          );
          diagnostic.source = 'Pyne runtime';
          if (errorEvent?.code) diagnostic.code = errorEvent.code;
          this.runtimeDiagnostics.set(doc.uri, [diagnostic]);
          const selection = new vscode.Range(line, 0, line, 0);
          const editor = await vscode.window.showTextDocument(doc, { selection, preview: false });
          editor.revealRange(diagnostic.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        } catch {
          // Source may have disappeared while the run was finishing.
        }
      }
      // Paths (script, workdir, chart key) stay out of the record on purpose;
      // the report layer only ever scrubs what it cannot avoid carrying.
      failures.record({
        kind: 'runtime',
        summary: errorMessage,
        detail: {
          errorKind,
          exitCode: code,
          barsDone: this.barsDone,
          barsTotal: this.barsTotal,
          debug: opts.debug !== undefined,
          securityCount: opts.security?.length ?? 0,
          data: opts.live ? undefined : path.basename(opts.data ?? ''),
          live: opts.live !== undefined,
          sourceLine: source?.line,
        },
        traceback: errorTraceback,
        // The user's own source (chartKey), not the compiled .py the bridge ran.
        scriptPath: chartKey,
        scriptLanguage: /\.pine$/i.test(chartKey) ? 'pine' : 'python',
      });
      const showMessage = source?.scriptStop ? vscode.window.showWarningMessage : vscode.window.showErrorMessage;
      const headline = source?.scriptStop ? 'script stopped' : source ? 'script runtime error' : 'run failed';
      const choice = await showMessage(
        `PyneIDE: ${headline}: ${errorMessage}${location}`,
        'Show Log',
        ...(source ? [] : ['Report a Problem'])
      );
      if (choice === 'Show Log') this.output.show();
      else if (choice === 'Report a Problem') {
        void vscode.commands.executeCommand('pyneide.reportProblem');
      }
      return;
    }

    this.output.appendLine(
      `Run finished: ${endBars} bars` +
        (cancelled ? ' (cancelled)' : '') +
        (trades.length ? `, ${trades.length} closed trades` : '')
    );
    const netProfit = stats?.['Net Profit'];
    const summary =
      `PyneIDE: ${opts.live ? 'live chart stopped' : 'run finished'} — ${endBars} bars` +
      (trades.length ? `, ${trades.length} trades` : '') +
      (netProfit !== undefined && netProfit !== null ? `, net profit ${netProfit.toFixed(2)}` : '');
    // Non-intrusive: the chart toolbar now owns CSV access, so a transient
    // status-bar note replaces the old dismissable notification toast.
    vscode.window.setStatusBarMessage(summary, 6000);

    if (opts.robustness && !cancelled) {
      this.reportRobustness(robustness);
      return;
    }
    if (!opts.profile || cancelled) return;
    if (!profileFile) {
      void vscode.window.showWarningMessage(
        'PyneIDE: the installed PyneCore cannot profile yet; the script ran without a profile.'
      );
    } else if (!this.profileView?.show(profileFile)) {
      void vscode.window.showWarningMessage(`PyneIDE: the run wrote no readable profile (${profileFile}).`);
    }
  }

  /** Tell the user when a robustness run produced no report; a report shows on the chart. */
  private reportRobustness(event: RobustnessEvent | undefined): void {
    if (event?.report) {
      const flips = event.report.coinflips.map((flip) => flip.verdict).filter(Boolean);
      for (const verdict of flips) this.output.appendLine(`Coin flip: ${verdict}`);
      if (event.report.files.length) {
        this.output.appendLine(`Robustness CSV files: ${event.report.files.join(', ')}`);
      }
      return;
    }
    const message = !event
      ? 'the run reported no robustness results'
      : !event.supported
        ? 'the installed PyneCore has no robustness tests; update PyneCore to use them'
        : (event.message ?? 'the run reported no robustness results');
    void vscode.window.showWarningMessage(`PyneIDE: ${message}.`);
  }
}

/** "Run ..." / "Live" / "Debug" / "Profile" / "Robustness" CodeLenses on the first line of Pyne/Pine scripts. */
class RunCodeLensProvider implements vscode.CodeLensProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  /** @param stopTarget chart key of the running non-debug script, or undefined
   * when nothing is running — its lens row gets a Stop entry. */
  constructor(private readonly stopTarget: () => string | undefined) {}

  /** Re-render the lenses (a run started or ended). */
  refresh(): void {
    this.changed.fire();
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    let title: string | undefined;
    if (doc.languageId === 'pine') {
      title = '$(play) Run Pine Script';
    } else if (
      isPythonSyntax(doc.languageId) &&
      detectPyne(doc.getText().slice(0, DETECT_HEAD_BYTES)) !== undefined
    ) {
      title = '$(play) Run Pyne code';
    }
    if (!title) return [];
    const range = new vscode.Range(0, 0, 0, 0);
    const lenses = [
      new vscode.CodeLens(range, {
        title,
        command: 'pyneide.runScript',
        arguments: [doc.uri],
      }),
    ];
    lenses.push(
      new vscode.CodeLens(range, {
        title: '$(broadcast) Live',
        command: 'pyneide.runLive',
        arguments: [doc.uri],
      }),
      new vscode.CodeLens(range, {
        title: '$(bug) Debug',
        command: 'pyneide.debugScript',
        arguments: [doc.uri],
      }),
      new vscode.CodeLens(range, {
        title: '$(flame) Profile',
        command: 'pyneide.profileScript',
        arguments: [doc.uri],
      })
    );
    if (STRATEGY_DECLARATION_RE.test(doc.getText().slice(0, STRATEGY_HEAD_CHARS))) {
      lenses.push(
        new vscode.CodeLens(range, {
          title: '$(beaker) Robustness',
          command: 'pyneide.robustnessScript',
          arguments: [doc.uri],
        })
      );
    }
    // Appended last so the other lenses keep their position while a run streams.
    // A .pine and its compiled .py fold onto one chart key, so the Stop lens
    // shows on whichever of the pair the user is looking at.
    if (this.stopTarget() === canonicalChartKey(doc.uri.fsPath)) {
      lenses.push(
        new vscode.CodeLens(range, { title: '$(debug-stop) Stop', command: 'pyneide.cancelRun' })
      );
    }
    return lenses;
  }
}
