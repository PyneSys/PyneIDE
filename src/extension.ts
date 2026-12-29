import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { PineAccessPanel } from './api/accessPanel';
import { AuthService } from './api/auth';
import { ChartManager } from './chart/chartPanel';
import { ScriptStyles } from './chart/scriptStyles';
import { CompileService } from './compile/service';
import { OhlcvEditorProvider } from './data/ohlcvEditor';
import { buildOhlcvPreview } from './data/ohlcvPreview';
import { SymbolBrowserPanel, type SecurityPrefill } from './data/symbolBrowserPanel';
import { SymbolMapPanel } from './data/symbolMapPanel';
import { ChartBreakpointService } from './debug/chartBreakpoints';
import { registerPyneDebug } from './debug/pyneDebug';
import { SETUP_DOWNLOAD_MB } from './env/constants';
import { EnvManager, type EnvState } from './env/manager';
import { registerRemoveEnvironment } from './env/removeCommand';
import { EnvStatusBar } from './env/statusBar';
import { registerTerminalEnv, updateTerminalEnv } from './env/terminalEnv';
import { pyneBinPath } from './env/uv';
import {
  ensurePyneSnippets,
  ensurePyrightConfig,
  hideGeneratedFiles,
  markProjectAsWorkdir,
  scaffoldWorkdirWithCli,
} from './env/workdir';
import { resolvePyneIdeWorkdir, resolveWorkspaceWorkdir } from './env/workdirConfig';
import { registerHelpCommands } from './help';
import { pypiTarget } from './net/errors';
import { showNetworkError } from './net/notify';
import { PineLsService } from './pinels/service';
import { PluginsPanel } from './plugins/panel';
import { PluginService, type ManagedPlugin } from './plugins/service';
import { ProfileView } from './profile/profileView';
import { registerReportCommand } from './report/command';
import { logHub } from './report/logTee';
import { PyneDecorationProvider } from './pyneDecorations';
import { registerPyneLanguage } from './pyneLanguage';
import {
  downloadData,
  downloadOtherTimeframe,
  truncateData,
  updateData,
  type DataActionContext,
} from './run/dataSelect';
import { environmentRelease } from './run/environmentRelease';
import { isLiveChartKey, LiveChartService, type LiveChartEnv } from './run/liveChartService';
import { CandleServices } from './run/candleService';
import { ProviderHubs } from './run/providerHub';
import { useProviderHubs } from './data/providerService';
import { DashboardEditorProvider } from './dashboard/dashboardEditor';
import { newDashboard } from './dashboard/newDashboard';
import { registerDevHostWorkers } from './devHostWorkers';
import { RunService } from './run/runService';
import { ensureSymbolMapFile } from './run/symbolMapFile';
import { registerScriptPairSwitch } from './scriptPair';
import { EdgeQuickFixProvider } from './typing/edgeQuickFix';
import { PyneCheckerService } from './typing/pyneChecker';
import { SecurityStatusService } from './typing/securityStatus';
import { PyneHoverProvider } from './typing/pyneHover';
import { PYLANCE_EXTENSION, PyrightService, routeAnalysisToPyne } from './typing/pyrightService';
import { SeriesAnalyzer } from './typing/seriesAnalyzer';
import type { InputsTab } from './workspace/inputsMessages';
import { ensureProjectAgentSkills, type AgentSkillsOptions } from './workspace/agentSkills';
import { agentProjectFolder, registerAgentPreferences } from './workspace/agentPreferences';
import { InputsViewManager } from './workspace/inputsView';
import { registerLibraryCompletion } from './workspace/libraryCompletion';
import { registerLibraryDefinition } from './workspace/libraryDefinition';
import { LibraryCallDiagnostics } from './workspace/libraryDiagnostics';
import { seedPineDemos } from './workspace/pineDemos';
import { registerLibraryHelp } from './workspace/libraryHelp';
import { registerWorkspaceView } from './workspace/tree';

const SETUP_PROMPTED_KEY = 'pyneide.setupPrompted';
/** Must match `contributes.walkthroughs[].id` in package.json. */
const WALKTHROUGH_ID = 'pyneide.gettingStarted';

export function activate(context: vscode.ExtensionContext): void {
  registerDevHostWorkers(context);
  registerPyneLanguage(context);
  registerScriptPairSwitch(context);
  new PyneDecorationProvider().register(context);

  const ohlcvEditors = new OhlcvEditorProvider(context);
  context.subscriptions.push(ohlcvEditors.register());

  const output = logHub.wrap(vscode.window.createOutputChannel('PyneIDE Environment'));
  const manager = new EnvManager(context.globalStorageUri.fsPath, output);
  context.subscriptions.push(output, manager);
  registerAgentPreferences(context, (message) => output.appendLine(message));

  const compileOutput = logHub.wrap(vscode.window.createOutputChannel('PyneIDE Compiler'));
  const auth = new AuthService(context, compileOutput);
  auth.register();

  const pineLsOutput = logHub.wrap(vscode.window.createOutputChannel('Pine Language Server'));
  const pineLs = new PineLsService(context, pineLsOutput);
  context.subscriptions.push(pineLsOutput);
  pineLs.register();

  // The services a package change stops are created further down
  const plugins = new PluginService(context, manager, auth, output,
    (pythonBin, change, run) => releaseEnvironment(pythonBin, change, run));
  context.subscriptions.push(plugins);
  // A changed plugin set changes the provider list, the tree counts and the
  // panel's own model — everything downstream refreshes from one event.
  context.subscriptions.push(
    plugins.onDidChange(() => {
      PluginsPanel.refresh();
      SymbolBrowserPanel.reloadProviders();
      void vscode.commands.executeCommand('pyneide.workspace.refresh');
    })
  );

  new EnvStatusBar(manager, auth, pineLs, plugins).register(context);

  context.subscriptions.push(
    vscode.commands.registerCommand('pyneide.setupEnvironment', () => manager.forResource().setup()),
    vscode.commands.registerCommand('pyneide.updatePyneCore', async (resource?: vscode.Uri) => {
      const project = manager.forResource(resource);
      const state = project.state;
      const update = () => project.setup({ updateCore: true });
      if (state.kind !== 'ready' || state.source !== 'managed') {
        await update();
        return;
      }
      await releaseEnvironment(state.pythonBin, { verb: 'Update', gerund: 'Updating PyneCore' }, update);
    }),
    vscode.commands.registerCommand('pyneide.showEnvironmentLog', () => output.show()),
    vscode.commands.registerCommand('pyneide.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`)
    ),
    vscode.commands.registerCommand('pyneide.createWorkspace', () =>
      initProjectCommand(context, manager, output)
    ),
    vscode.commands.registerCommand('pyneide.updateAgentFiles', () =>
      updateAgentFilesCommand(context, manager, output)
    ),
    // The walkthrough is otherwise only reachable from the Welcome page, which
    // most users never open again after the first launch.
    vscode.commands.registerCommand('pyneide.openWalkthrough', () =>
      vscode.commands.executeCommand(
        'workbench.action.openWalkthrough',
        `${context.extension.id}#${WALKTHROUGH_ID}`
      )
    ),
    registerHelpCommands(context),
    ...registerRemoveEnvironment(context, manager, pineLs, output)
  );

  // Make the integrated terminal an activated Pyne environment: the `pyne` CLI
  // on PATH, pointed at the workdir PyneIDE resolved.
  registerTerminalEnv(context, manager);

  context.subscriptions.push(
    compileOutput,
    vscode.commands.registerCommand('pyneide.signIn', () => auth.signIn()),
    vscode.commands.registerCommand('pyneide.showPineAccess', () =>
      PineAccessPanel.show(context, auth, { reason: 'browse' })
    ),
    vscode.commands.registerCommand('pyneide.signOut', () => auth.signOut()),
    // `<scheme>://pynesys.pyneide/connect` from the web app's "Copy and open in
    // PyneIDE" button; the key comes from the clipboard, never from the URI.
    vscode.window.registerUriHandler({
      handleUri: (uri) => {
        if (uri.path === '/connect') void PineAccessPanel.connectFromClipboard(context, auth);
      },
    })
  );
  const compileService = new CompileService(context, auth, compileOutput, pineLs);
  compileService.register();

  const libraryDiagnostics = new LibraryCallDiagnostics(context);
  libraryDiagnostics.register();
  const runService = new RunService(
    context,
    manager,
    compileService,
    libraryDiagnostics
  );
  runService.register();
  const profileView = new ProfileView(context, compileService);
  profileView.register();
  runService.setProfileView(profileView);
  registerPyneDebug(context, runService);
  const scriptStyles = new ScriptStyles(context.workspaceState);
  context.subscriptions.push(scriptStyles);
  const chartManager = new ChartManager(context, scriptStyles);
  runService.attachChart(chartManager);
  const pickLiveTarget = (
    request: Parameters<typeof SymbolBrowserPanel.pickLive>[2],
    env: LiveChartEnv
  ) =>
    SymbolBrowserPanel.pickLive(
      context,
      {
        ...env,
        bridgeRoot: vscode.Uri.joinPath(context.extensionUri, 'python').fsPath,
        output,
      },
      request
    );
  // The live runs of a workdir share its data providers through one hub process
  // and the symbol browser's provider service runs in that process too
  const providerHubs = new ProviderHubs(
    (line) => runService.runOutput.appendLine(line),
    undefined,
    undefined,
    undefined,
    vscode.Uri.joinPath(context.extensionUri, 'python').fsPath
  );
  runService.setProviderHubs(providerHubs);
  useProviderHubs(providerHubs);
  context.subscriptions.push(
    { dispose: () => {
      useProviderHubs(undefined);
      providerHubs.dispose();
    } },
    // An updated PyneCore may have the hub an older one lacked
    manager.onDidChangeProjectState(() => providerHubs.forgetUnsupported())
  );
  // The live charts without a script of a workdir share one candle process, a client of its hub
  const candleServices = new CandleServices(
    providerHubs,
    vscode.Uri.joinPath(context.extensionUri, 'python').fsPath,
    (line) => runService.runOutput.appendLine(line)
  );
  context.subscriptions.push(
    candleServices,
    manager.onDidChangeProjectState(() => candleServices.forgetFailed())
  );
  // Live charts without a script: their own tabs, beside the run slot
  const liveCharts = new LiveChartService(
    context,
    chartManager,
    runService.runOutput,
    () => resolveLiveChartEnv(manager),
    pickLiveTarget,
    candleServices
  );
  liveCharts.register();
  const releaseEnvironment = environmentRelease({ liveCharts, runService, candleServices, providerHubs });
  SymbolBrowserPanel.setLiveChartOpener((provider, env) => void liveCharts.openProvider(provider, env));

  new ChartBreakpointService(context, chartManager).register();
  context.subscriptions.push(
    vscode.commands.registerCommand('pyneide.openChartSource', () => chartManager.openSource()),
    vscode.window.tabGroups.onDidChangeTabs(() => {
      chartManager.reconcile();
      inputsView.reconcile();
    })
  );

  // Refresh the generated scaffolding of a project PyneIDE set up itself, so a
  // shipped snippet change or a new config field reaches it. Everything here is
  // gated on our own marker in the workdir's config, never on a merely
  // resolvable workdir: that search walks parent directories, so a single
  // `workdir` folder high up would drag every plain Python project below it
  // into the Pyne setup — including having its Python analysis taken over.
  // Setting a project up in the first place is what the init command is for.
  const pyneWorkdir = resolvePyneIdeWorkdir();
  if (pyneWorkdir) {
    ensurePyrightConfig(pyneWorkdir.path);
    const wsFolder = vscode.workspace.workspaceFolders?.[0];
    if (wsFolder) ensurePyneSnippets(wsFolder.uri.fsPath, context.extensionPath);
  }

  // Once the interpreter is known, point the generated config at it: where
  // pynecore lives for an editable/dev install, and which Python version to
  // analyze against (see reconcilePyrightConfig).
  context.subscriptions.push(
    manager.onDidChangeProjectState(({ manager: project, state }) => {
      const folder = project.projectUri && vscode.workspace.getWorkspaceFolder(project.projectUri);
      reconcilePyrightConfig(state, folder);
    })
  );
  reconcilePyrightConfig(manager.state);

  const pyrightOutput = logHub.wrap(vscode.window.createOutputChannel('Pyne Typing (pyright)'));
  // One worker feeds both the pyright index filter (L5c) and the Pyne checker
  // (L5d); its lifecycle lives here so neither service owns the other.
  const seriesAnalyzer = new SeriesAnalyzer(
    context.asAbsolutePath(path.join('python', 'pyneide_series.py')),
    manager,
    pyrightOutput
  );
  context.subscriptions.push(pyrightOutput, seriesAnalyzer);
  const pyright = new PyrightService(context, manager, pyrightOutput, seriesAnalyzer);
  pyright.register();
  const pyneChecker = new PyneCheckerService(context, seriesAnalyzer, pyrightOutput);
  pyneChecker.register();
  // Editor status for request.security() data requirements (own diagnostic
  // collection, computed locally from the symbol map + data tomls).
  const securityStatus = new SecurityStatusService(context, seriesAnalyzer, pyrightOutput);
  securityStatus.register();
  // A run-time security resolution (map/override write) refreshes the status.
  runService.setOnSecurityResolved(() => securityStatus.refreshAll());
  // The security "Download…" choice opens the Symbol Browser armed with a
  // prefill (callback injection avoids a run<->data dependency cycle).
  runService.setShowSymbolBrowser((prefill) =>
    void openSymbolBrowser(context, manager, output, prefill)
  );
  // Run Live picks its symbol, timeframe and history in the same browser
  runService.setPickLiveTarget(pickLiveTarget);
  // "Convert to full @pyne" quick fix on Edge-profile violations.
  new EdgeQuickFixProvider().register(context);
  // Declared-type hovers when Pylance (or another pyright) supersedes the
  // bundled server — there is no LSP middleware to rewrite through then.
  new PyneHoverProvider(seriesAnalyzer, () => !pyright.running).register(context);
  registerLibraryCompletion(context);
  registerLibraryDefinition(context);
  registerLibraryHelp(context);

  registerWorkspaceView(context, chartManager);
  const inputsView = new InputsViewManager(
    context,
    manager,
    output,
    scriptStyles,
    (chartKey) => runService.rerunOpenChart(chartKey)
  );
  const dashboards = new DashboardEditorProvider({
    context,
    output: runService.runOutput,
    resolveEnv: () => resolveLiveChartEnv(manager),
    pickLive: pickLiveTarget,
    compile: compileService,
    hubs: providerHubs,
    candles: candleServices,
    editInputs: async (request) => {
      const uri = await editInputsUri(request.scriptUri, compileService);
      if (uri) await inputsView.openDashboardEntry({ ...request, scriptUri: uri });
    },
  });
  dashboards.register();
  chartManager.onSelectData = (chartKey, live) => {
    if (isLiveChartKey(chartKey)) void liveCharts.reselect(chartKey);
    else void runService.reselectChartData(chartKey, live);
  };
  chartManager.onSelectTimeframe = (chartKey, timeframe) => {
    if (isLiveChartKey(chartKey)) void liveCharts.setTimeframe(chartKey, timeframe);
    else void runService.changeLiveTimeframe(chartKey, timeframe);
  };
  chartManager.onLiveChartClosed = (chartKey) => liveCharts.onChartClosed(chartKey);
  context.subscriptions.push(vscode.commands.registerCommand('pyneide.newDashboard', () => newDashboard()));
  context.subscriptions.push(
    registerReportCommand(context, { context, manager, pineLs }, auth, compileOutput),
    vscode.commands.registerCommand('pyneide.editInputs', async (
      arg?: { uri?: vscode.Uri; tab?: InputsTab } | vscode.Uri
    ) => {
      const explicitUri = arg instanceof vscode.Uri ? arg : arg?.uri;
      const explicitScript = explicitUri && /\.(?:pine|py)$/i.test(explicitUri.fsPath)
        ? explicitUri
        : undefined;
      const chartScript = chartManager.activeInputScriptPath();
      const target = explicitScript ?? (chartScript ? vscode.Uri.file(chartScript) : undefined);
      const uri = await editInputsUri(target, compileService);
      if (uri) void inputsView.open(uri, arg instanceof vscode.Uri ? undefined : arg?.tab);
    }),
    vscode.commands.registerCommand('pyneide.dataDownloadWizard', () =>
      openSymbolBrowser(context, manager, output)
    ),
    vscode.commands.registerCommand('pyneide.openSymbolBrowser', () =>
      openSymbolBrowser(context, manager, output)
    ),
    vscode.commands.registerCommand('pyneide.openPlugins', () =>
      PluginsPanel.show(context, plugins)
    ),
    vscode.commands.registerCommand('pyneide.dataUpdate', (node?: { uri?: vscode.Uri }) =>
      dataFileAction(context, manager, output, ohlcvEditors, node, updateData)
    ),
    vscode.commands.registerCommand('pyneide.dataTruncate', (node?: { uri?: vscode.Uri }) =>
      dataFileAction(context, manager, output, ohlcvEditors, node, truncateData)
    ),
    vscode.commands.registerCommand('pyneide.dataDownloadTimeframe', (node?: { uri?: vscode.Uri }) =>
      dataFileAction(context, manager, output, ohlcvEditors, node, downloadOtherTimeframe)
    ),
    vscode.commands.registerCommand(
      'pyneide.dataPreviewChart',
      (node?: { uri?: vscode.Uri } | vscode.Uri) => previewDataChart(chartManager, node)
    ),
    vscode.commands.registerCommand('pyneide.editSymbolMap', () => editSymbolMapCommand()),
    vscode.commands.registerCommand('pyneide.openSymbolMap', () =>
      openSymbolMapCommand(context, manager, output, securityStatus)
    ),
    vscode.commands.registerCommand('pyneide.showDataRequirements', (uri?: vscode.Uri) =>
      runService.showDataRequirements(uri)
    )
  );

  watchForLostPlugins(context, manager, plugins);
  void initialCheck(context, manager).then(() => manager.autoUpdateCheck());
  const updateTimer = setInterval(() => void manager.autoUpdateCheck(), 60 * 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(updateTimer) });
  void pineLs.initialize();
}

/**
 * The workdir and Python of a live chart without a script: the workspace's, as
 * the Symbol Browser resolves them.
 */
async function resolveLiveChartEnv(manager: EnvManager): Promise<LiveChartEnv | undefined> {
  manager = manager.forResource(undefined);
  const folder = manager.projectUri && vscode.workspace.getWorkspaceFolder(manager.projectUri);
  const workdir = resolveWorkspaceWorkdir(folder);
  if (!folder || !workdir?.exists) {
    void vscode.window.showWarningMessage(
      'PyneIDE: no Pyne workspace found — initialize one first.'
    );
    return undefined;
  }
  const pythonBin = await manager.ensureReady(
    'A live chart uses the pyne provider service, so the Python environment must be set up first.'
  );
  return pythonBin ? { workdir: workdir.path, pythonBin, resource: folder.uri } : undefined;
}

/**
 * Open the symbol browser (searchable list + live syminfo + inline download).
 * If the provider service cannot start, the browser offers to fall back to the
 * F9C QuickPick download wizard.
 */
async function openSymbolBrowser(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel,
  prefill?: SecurityPrefill
): Promise<void> {
  manager = manager.forResource(prefill ? vscode.Uri.file(prefill.chartKey ?? prefill.workdir) : undefined);
  const folder = manager.projectUri && vscode.workspace.getWorkspaceFolder(manager.projectUri);
  const workdir = prefill ? { path: prefill.workdir, exists: fs.existsSync(prefill.workdir) } : resolveWorkspaceWorkdir(folder);
  if (!manager.projectUri || !workdir?.exists) {
    void vscode.window.showWarningMessage(
      'PyneIDE: no Pyne workspace found — initialize one first.'
    );
    return;
  }
  const pythonBin = await manager.ensureReady(
    'The symbol browser uses the pyne provider service, so the Python environment must be set up first.'
  );
  if (!pythonBin) return;
  SymbolBrowserPanel.show(
    context,
    {
      pythonBin,
      resource: manager.projectUri,
      bridgeRoot: vscode.Uri.joinPath(context.extensionUri, 'python').fsPath,
      workdir: workdir.path,
      output,
      onServiceUnavailable: () => void legacyDownloadWizard(context, manager, output),
    },
    prefill
  );
}

/**
 * The F9C multi-step QuickPick download wizard (provider -> symbol -> timeframe
 * -> range), shelling out to `pyne data download`. Fallback when the provider
 * service is unavailable.
 */
async function legacyDownloadWizard(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel
): Promise<void> {
  manager = manager.forResource();
  const folder = manager.projectUri && vscode.workspace.getWorkspaceFolder(manager.projectUri);
  const workdir = resolveWorkspaceWorkdir(folder);
  if (!workdir?.exists) return;
  const pythonBin = await manager.ensureReady(
    'Downloading OHLCV data uses the pyne CLI, so the Python environment must be set up first.'
  );
  if (!pythonBin) return;
  await downloadData(context, workdir.path, pythonBin, output);
}

/**
 * Resolve the compiled `.py` to inspect for the "Edit inputs" command, from a
 * tree node, an explicit Uri (editor/title), or the active editor. The bridge
 * imports the `.py`, so a `.pine` source is compiled on demand first — exactly
 * like a run: the content-hash cache skips the API when nothing changed, a
 * stale output recompiles, and a `.py` the user has edited triggers the same
 * overwrite prompt. Returns undefined if compilation did not produce a `.py`.
 */
async function editInputsUri(
  arg: { uri?: vscode.Uri } | vscode.Uri | undefined,
  compile: CompileService
): Promise<vscode.Uri | undefined> {
  let uri: vscode.Uri | undefined;
  if (arg instanceof vscode.Uri) uri = arg;
  else if (arg && arg.uri instanceof vscode.Uri) uri = arg.uri;
  else uri = vscode.window.activeTextEditor?.document.uri;
  if (!uri) return undefined;

  if (/\.py$/i.test(uri.fsPath)) return uri;

  if (/\.pine$/i.test(uri.fsPath)) {
    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.isDirty) await doc.save();
    const compiled = await compile.ensureCompiledForRun(doc);
    return compiled ? vscode.Uri.file(compiled) : undefined;
  }

  void vscode.window.showWarningMessage(
    'PyneIDE: input editing needs a Pyne (.py) or Pine (.pine) script.'
  );
  return undefined;
}

/**
 * Data-item "Preview chart" action: decode the `.ohlcv` host-side and open a
 * bars-only ChartPanel preview — no bridge run.
 */
function previewDataChart(
  chartManager: ChartManager,
  // The Data tree passes its node; the OHLCV table's title-bar button passes
  // the edited resource itself.
  node: { uri?: vscode.Uri } | vscode.Uri | undefined
): void {
  const uri = node instanceof vscode.Uri ? node : node?.uri;
  if (!uri) return;
  try {
    const { start, bars } = buildOhlcvPreview(uri.fsPath);
    chartManager.openDataPreview(uri.fsPath, start, bars);
  } catch (err) {
    void vscode.window.showErrorMessage(
      `PyneIDE: could not preview data — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Shared plumbing for the Data-item Update/Truncate actions: resolves the
 * workdir and Python env, then runs `action` against the picked `.ohlcv` path.
 */
async function dataFileAction(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel,
  ohlcvEditors: OhlcvEditorProvider,
  node: { uri?: vscode.Uri } | undefined,
  action: (ctx: DataActionContext) => Promise<void>
): Promise<void> {
  const uri = node?.uri;
  if (!uri) return;
  const workdir = resolveWorkspaceWorkdir(vscode.workspace.getWorkspaceFolder(uri), path.dirname(uri.fsPath));
  if (!workdir?.exists) {
    void vscode.window.showWarningMessage(
      'PyneIDE: no Pyne workspace found — initialize one first.'
    );
    return;
  }
  const pythonBin = await manager.forResource(uri).ensureReady(
    'Downloading OHLCV data needs the pyne provider service, so the Python environment must be set up first.'
  );
  if (!pythonBin) return;
  await action({
    workdir: workdir.path,
    pythonBin,
    bridgeRoot: vscode.Uri.joinPath(context.extensionUri, 'python').fsPath,
    ohlcvPath: uri.fsPath,
    output,
  });
  // The action rewrote the file — push it into an open table right away instead
  // of waiting for a file-watcher event.
  await ohlcvEditors.reload(uri.fsPath);
}

/**
 * Open (creating if absent) the workdir's global `config/symbol_map.toml` so
 * the user can hand-edit the TV-symbol -> provider-native mappings.
 */
async function editSymbolMapCommand(): Promise<void> {
  const workdir = resolveWorkspaceWorkdir();
  if (!workdir?.exists) {
    void vscode.window.showWarningMessage(
      'PyneIDE: no Pyne workspace found — initialize one first.'
    );
    return;
  }
  const filePath = ensureSymbolMapFile(workdir.path);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(doc);
}

/**
 * Open the whole-map Symbol Map webview editor for the active workdir. A map
 * edit inside the panel redirects downloads to the Symbol Browser (reusing the
 * same prefill flow the run-time security "Download…" choice uses) and, via
 * `onChanged`, refreshes the workspace tree and the request.security() status.
 */
function openSymbolMapCommand(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel,
  securityStatus: SecurityStatusService
): void {
  const workdir = resolveWorkspaceWorkdir();
  if (!workdir?.exists) {
    void vscode.window.showWarningMessage(
      'PyneIDE: no Pyne workspace found — initialize one first.'
    );
    return;
  }
  SymbolMapPanel.show(context, {
    workdir: workdir.path,
    showSymbolBrowser: (prefill) => void openSymbolBrowser(context, manager, output, prefill),
    onChanged: () => {
      void vscode.commands.executeCommand('pyneide.workspace.refresh');
      securityStatus.refreshAll();
    },
  });
}

/**
 * A venv rebuild (Repair, or a pin bump raising the env schema) wipes the
 * plugins PyneIDE installed, and a PyneCore update can leave an older plugin
 * release unable to load. Nothing else notices — the environment verifies as
 * healthy — so compare what we installed against what is loadable whenever the
 * environment turns ready, and offer the newest compatible releases. Declining,
 * or a repair that did not help, is remembered for the session only, so the
 * next window asks again.
 */
function watchForLostPlugins(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  plugins: PluginService
): void {
  const status = new Map<string, { running: boolean; declined: boolean }>();
  const names = (list: ManagedPlugin[], withVersion = false): string =>
    list.map((p) => (withVersion && p.version ? `${p.package} ${p.version}` : p.package)).join(', ');
  const check = async (project: EnvManager, state: EnvState): Promise<void> => {
    const key = project.projectUri?.toString();
    if (!key || state.kind !== 'ready') return;
    const progress = status.get(key) ?? { running: false, declined: false };
    status.set(key, progress);
    if (progress.running || progress.declined) return;
    progress.running = true;
    const service = plugins.forResource(project.projectUri);
    const projectName = path.basename(project.projectUri!.fsPath);
    let retryRequested = false;
    try {
      const { missing, broken } = await service.unloadableManagedPlugins();
      if (!missing.length && !broken.length) return;
      const update = broken.length > 0;
      const action = update ? 'Update' : 'Reinstall';
      const message = update
        ? `PyneIDE: ${broken.length} plugin(s) in ${projectName} fail to load with PyneCore ` +
          `${state.verify.pynecoreVersion} (${names(broken, true)})` +
          (missing.length ? ` and ${missing.length} are missing (${names(missing)})` : '') +
          '. Update to the latest compatible versions?'
        : `PyneIDE: ${missing.length} previously installed plugin(s) are missing from ` +
          `${projectName} (${names(missing)}). Reinstall?`;
      const choice = await vscode.window.showInformationMessage(message, action, 'Not Now');
      const repaired = choice === action && await service.repairManagedPlugins(
        [...broken, ...missing],
        { verb: action, gerund: update ? 'Updating' : 'Reinstalling' }
      );
      if (!repaired) { progress.declined = true; return; }
      const after = await service.unloadableManagedPlugins();
      const still = [...after.broken, ...after.missing];
      if (still.length) {
        // The newest compatible release does not load either: asking again
        // would only repeat the same install
        progress.declined = true;
        const log = 'Show Log';
        const pick = await vscode.window.showWarningMessage(
          `PyneIDE: ${names(still)} still cannot be loaded in ${projectName}. The environment log has the error.`,
          log
        );
        if (pick === log) await vscode.commands.executeCommand('pyneide.showEnvironmentLog');
      }
    } catch (err) {
      await showNetworkError({
        headline: 'repairing plugins failed', error: err,
        target: pypiTarget('Repairing plugins'),
        retry: () => { retryRequested = true; },
      });
    } finally { progress.running = false; }
    if (retryRequested) await check(project, state);
  };
  context.subscriptions.push(manager.onDidChangeProjectState(({ manager: project, state }) => void check(project, state)));
}

async function initialCheck(
  context: vscode.ExtensionContext,
  manager: EnvManager
): Promise<void> {
  await Promise.all((vscode.workspace.workspaceFolders ?? []).map(
    (folder) => manager.forProject(folder.uri).check()
  ));
  const project = manager.forResource();
  if (!project.projectUri) return;
  const state = project.state;
  if (state.kind !== 'needs-setup') return;
  const folder = vscode.workspace.getWorkspaceFolder(project.projectUri);
  const hasPyneDocument = vscode.workspace.textDocuments.some((document) =>
    vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() === project.projectUri!.toString() &&
    (document.languageId === 'pine' || document.languageId === 'pyne')
  );
  if (!resolvePyneIdeWorkdir(folder) && !hasPyneDocument && !project.selection) return;
  if (state.cause === 'outdated') {
    await project.setup();
    return;
  }
  const promptKey = `${SETUP_PROMPTED_KEY}:${project.projectUri.toString()}`;
  if (context.globalState.get<boolean>(promptKey)) return;
  await context.globalState.update(promptKey, true);
  const choice = await vscode.window.showInformationMessage(
    'PyneIDE needs a Python environment for this project ' +
      `(first setup downloads about ${SETUP_DOWNLOAD_MB} MB; shared downloads are reused). Set it up now?`,
    'Setup Now', 'Later'
  );
  if (choice === 'Setup Now') await project.setup();
}

/**
 * In a Pyne workspace, Pylance would supersede the bundled pyright, and then
 * neither the per-access index filter nor the hover rewrite can run — another
 * extension's output cannot be modified, only stacked next to (which shows two
 * contradicting types). Pylance honors `python.languageServer`: "None" turns
 * its server off for this workspace, letting the bundled server take over with
 * the full Pyne-aware pipeline, while other (non-Pyne) workspaces keep Pylance.
 *
 * Written once at workspace scope, and only from "Initialize Pyne Project" —
 * turning another extension off is intrusive enough that it must follow an
 * explicit request, never a guess about what kind of project this is. An
 * explicit workspace-level value the user set themselves is respected and
 * never overwritten. No undo button: a Pyne project gains nothing from
 * Pylance, and a one-click way back would be clicked unread. Returns whether
 * Pylance was turned off now, so the init message can say so.
 */
async function takeOverPythonAnalysis(): Promise<boolean> {
  if (!vscode.extensions.getExtension(PYLANCE_EXTENSION)) return false;
  const config = vscode.workspace.getConfiguration('python');
  if (config.get<string>('languageServer') === 'None') return false;
  if (config.inspect<string>('languageServer')?.workspaceValue !== undefined) return false;
  try {
    await routeAnalysisToPyne();
  } catch {
    // No writable workspace (e.g. no folder open) — nothing to take over.
    return false;
  }
  return true;
}

/**
 * On env-ready, teach the generated pyrightconfig about the interpreter
 * PyneIDE actually runs scripts with:
 *
 * - `extraPaths` gets the pynecore src root, but only for an editable/dev
 *   install, whose import-hook finder type checkers cannot follow. A regular
 *   wheel install resolves through the interpreter (its root is
 *   site-packages), so it needs no entry and the config stays clean.
 * - `pythonVersion` gets the venv's version. Checkers otherwise infer it from
 *   the interpreter the editor selected, and the managed venv sits in
 *   globalStorage where Pylance never sees it — so an old default interpreter
 *   would silently analyze modern stubs against an ancient stdlib.
 * - `venvPath`/`venv` point package resolution at that same environment, which
 *   `pythonVersion` alone does not do: a wheel install gets no `extraPaths`,
 *   so an editor aimed at another interpreter would not find `pynecore` at all.
 */
function reconcilePyrightConfig(state: EnvState, folder?: vscode.WorkspaceFolder): void {
  if (state.kind !== 'ready') return;
  const workdir = resolvePyneIdeWorkdir(folder);
  if (!workdir) return;
  const root = state.verify.pynecoreRoot;
  const editable = root !== undefined && path.basename(root) !== 'site-packages';
  const options = {
    extraPaths: editable && root ? [root] : [],
    pythonVersion: state.verify.pythonVersion,
    pythonBin: state.pythonBin,
  };
  ensurePyrightConfig(workdir.path, options);
  if (folder && folder.uri.fsPath !== workdir.path) ensurePyrightConfig(folder.uri.fsPath, options);
}

/**
 * Scaffolding is delegated to the pynecore CLI (single source of truth), so
 * the Python environment must be ready first. Returns the pyne binary path,
 * or undefined when the environment is unavailable (after informing the user).
 */
async function ensurePyneCli(manager: EnvManager): Promise<string | undefined> {
  const pythonBin = await manager.ensureReady(
    'Initializing a Pyne project uses the pyne CLI, so the Python environment ' +
      'must be set up first.'
  );
  if (!pythonBin) return undefined;
  const pyneBin = pyneBinPath(pythonBin);
  if (!fs.existsSync(pyneBin)) {
    void vscode.window.showErrorMessage(
      `PyneIDE: pyne CLI not found at ${pyneBin} — ` +
        'the selected Python environment does not have pynecore installed.'
    );
    return undefined;
  }
  return pyneBin;
}

type AgentEnvironment = Pick<AgentSkillsOptions,
  'pythonBin' | 'pyneBin' | 'runtimeVersion' | 'pynecoreDocs'>;

/** The project environment's part of the agent files; reports why it is unavailable. */
async function agentEnvironment(manager: EnvManager): Promise<AgentEnvironment | undefined> {
  const pyneBin = await ensurePyneCli(manager);
  if (!pyneBin) return undefined;
  const environment = manager.state;
  if (environment.kind !== 'ready') return undefined;
  const pynecoreDocs = environment.verify.pynecoreDocs;
  if (!pynecoreDocs) {
    void vscode.window.showErrorMessage(
      `PyneIDE: PyneCore ${environment.verify.pynecoreVersion ?? ''} in ${environment.pythonBin} ` +
        'has no documentation (pynecore.docs_path()). Reinstall PyneCore, then try again.'
    );
    return undefined;
  }
  return {
    pythonBin: environment.pythonBin,
    pyneBin,
    runtimeVersion: environment.verify.pynecoreVersion,
    pynecoreDocs,
  };
}

/** Rewrite the agent files of an initialized project, without touching its workdir. */
async function updateAgentFilesCommand(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel
): Promise<void> {
  const folder = agentProjectFolder();
  const workdir = folder && resolvePyneIdeWorkdir(folder);
  if (!folder || !workdir) {
    void vscode.window.showWarningMessage('PyneIDE: initialize a Pyne project before updating its agent files.');
    return;
  }
  const environment = await agentEnvironment(manager.forProject(folder.uri));
  if (!environment) return;
  try {
    const result = ensureProjectAgentSkills({
      projectRoot: folder.uri.fsPath,
      workdir: workdir.path,
      extensionPath: context.extensionPath,
      extensionVersion: context.extension.packageJSON.version as string,
      ...environment,
      log: (msg) => output.appendLine(msg),
    });
    void vscode.window.showInformationMessage(
      `PyneIDE: agent files updated (${result.created} created, ${result.updated} updated, ` +
        `${result.removed} removed, ${result.preserved} user-edited files kept).`
    );
  } catch (err) {
    void vscode.window.showErrorMessage(
      `PyneIDE: failed to update agent files: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function initProjectCommand(
  context: vscode.ExtensionContext,
  manager: EnvManager,
  output: vscode.OutputChannel
): Promise<void> {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  const folder = (activeUri && vscode.workspace.getWorkspaceFolder(activeUri)) ?? vscode.workspace.workspaceFolders?.[0];
  let projectUri = folder?.uri;
  if (!projectUri) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      openLabel: 'Initialize Pyne project here',
    });
    projectUri = picked?.[0];
    if (!projectUri) return;
  }
  manager = manager.forProject(projectUri);
  const environment = await agentEnvironment(manager);
  if (!environment) return;
  const { pyneBin } = environment;
  const log = (msg: string): void => output.appendLine(msg);
  const writeAgentSkills = (projectRoot: string, workdir: string): void => {
    ensureProjectAgentSkills({
      projectRoot,
      workdir,
      extensionPath: context.extensionPath,
      extensionVersion: context.extension.packageJSON.version as string,
      ...environment,
      log,
    });
  };

  if (folder) {
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: '$(root-folder) Use this folder',
          description: 'scripts/, data/, config/, output/ go directly into the workspace folder',
          root: true,
        },
        {
          label: '$(new-folder) Create a workdir/ subfolder',
          description: 'pyne CLI default layout, found by name-based search',
          root: false,
        },
      ],
      { placeHolder: 'Where should the Pyne project structure be created?' }
    );
    if (!choice) return;

    try {
      const target = choice.root ? folder.uri.fsPath : path.join(folder.uri.fsPath, 'workdir');
      const result = await scaffoldWorkdirWithCli(pyneBin, target, log);
      if (choice.root) {
        await vscode.workspace
          .getConfiguration('pyneide', folder.uri)
          .update('workdir', '.', vscode.ConfigurationTarget.WorkspaceFolder);
      }
      if (!choice.root) {
        // Pylance only reads the config at the workspace root, so the
        // workdir/ subfolder layout needs it there too.
        ensurePyrightConfig(folder.uri.fsPath);
      }
      const visibility = vscode.workspace.getConfiguration('pyneide', folder.uri);
      const explicitVisibility = visibility.inspect<boolean>('showAgentFiles');
      const showAgentFiles = explicitVisibility?.workspaceFolderValue ??
        explicitVisibility?.workspaceValue ?? explicitVisibility?.globalValue;
      hideGeneratedFiles(folder.uri.fsPath, showAgentFiles);
      ensurePyneSnippets(folder.uri.fsPath, context.extensionPath);
      writeAgentSkills(folder.uri.fsPath, result.workdir);
      seedPineDemos(context.extensionPath, path.join(result.workdir, 'scripts'), log);
      updateTerminalEnv(context, manager);
      const pylanceOff = await takeOverPythonAnalysis();
      const doc = await vscode.workspace.openTextDocument(result.demoScript);
      await vscode.window.showTextDocument(doc);
      const done = result.created
        ? `PyneIDE: Pyne project initialized at ${result.workdir}.`
        : `PyneIDE: existing project completed at ${result.workdir} (user-edited files were preserved).`;
      void vscode.window.showInformationMessage(
        pylanceOff
          ? `${done} Pylance is turned off in this workspace only, so PyneIDE can provide ` +
              'Pyne-aware Python analysis. You can change "python.languageServer" in the ' +
              'workspace settings, but it is not recommended.'
          : done
      );
    } catch (err) {
      void vscode.window.showErrorMessage(
        `PyneIDE: failed to initialize project: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return;
  }

  const baseDir = projectUri.fsPath;

  try {
    const result = await scaffoldWorkdirWithCli(pyneBin, baseDir, log);
    const pylance = vscode.extensions.getExtension(PYLANCE_EXTENSION) !== undefined;
    if (!markProjectAsWorkdir(baseDir, pylance)) {
      void vscode.window.showWarningMessage(
        'PyneIDE: could not update .vscode/settings.json (unparseable); ' +
          'set "pyneide.workdir": "." there manually.'
      );
    }
    hideGeneratedFiles(baseDir);
    ensurePyneSnippets(baseDir, context.extensionPath);
    writeAgentSkills(baseDir, result.workdir);
    seedPineDemos(context.extensionPath, path.join(result.workdir, 'scripts'), log);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(baseDir));
  } catch (err) {
    void vscode.window.showErrorMessage(
      `PyneIDE: failed to initialize project: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function deactivate(): void {}
