/**
 * Data selection for runs: quickpick over the workdir's .ohlcv files plus a
 * "Download new data…" action that opens the Symbol Browser and stops the run.
 * The CLI download wizard remains available as a fallback.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import {
  ProviderService,
  ProviderServiceError,
  type DownloadResult,
} from '../data/providerService';
import { barDate } from '../data/barDate';
import { parseSymInfo, readOhlcvStats } from '../data/syminfo';
import { SymbolBrowserPanel } from '../data/symbolBrowserPanel';
import { execChecked } from '../env/exec';
import { pyneBinPath } from '../env/uv';
import { flattenErrorMessage, providerTarget } from '../net/errors';
import { showNetworkError } from '../net/notify';
import { listInstalledPlugins } from '../plugins/installed';

const LAST_DATA_KEY = 'pyneide.lastRunData';
const LAST_PROVIDER_KEY = 'pyneide.lastProvider';
const LAST_SYMBOL_KEY = 'pyneide.lastSymbol';
const LAST_TIMEFRAME_KEY = 'pyneide.lastTimeframe';

/** Run, Debug and chart actions must share an unfinished choice for a script. */
const pendingSelections = new WeakMap<vscode.ExtensionContext, Map<string, Promise<string | undefined>>>();

/** Fallback provider names when plugin discovery is unavailable. */
const KNOWN_PROVIDERS = ['ccxt', 'capitalcom', 'tradingview'];

/** TradingView-format timeframes offered by the wizard. */
const TIMEFRAMES = ['1', '5', '15', '60', '240', '1D', '1W'];

interface DataPickItem extends vscode.QuickPickItem {
  action: 'use' | 'download';
  name?: string;
}

function listOhlcv(dataDir: string): { name: string; mtime: number }[] {
  try {
    return fs
      .readdirSync(dataDir)
      .filter((n) => n.endsWith('.ohlcv'))
      .map((n) => ({
        name: n.slice(0, -'.ohlcv'.length),
        mtime: fs.statSync(path.join(dataDir, n)).mtimeMs,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function describeData(dataDir: string, name: string): string | undefined {
  const parts: string[] = [];
  let period: string | undefined;
  let timezone: string | undefined;
  // The sidecar .toml starts with simple key = "value" lines; a cheap regex
  // scrape gives symbol + timeframe without a TOML parser.
  try {
    const head = fs.readFileSync(path.join(dataDir, `${name}.toml`), 'utf8').slice(0, 2048);
    const get = (key: string): string | undefined =>
      new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(head)?.[1];
    const ticker = get('ticker');
    period = get('period');
    timezone = get('timezone');
    if (ticker) parts.push(period ? `${ticker} @ ${period}` : ticker);
  } catch {
    // Coverage is available even without a syminfo sidecar.
  }
  try {
    const stats = readOhlcvStats(path.join(dataDir, `${name}.ohlcv`));
    if (stats.firstTs !== undefined && stats.lastTs !== undefined) {
      parts.push(`${barDate(stats.firstTs, period, timezone)} -> ${barDate(stats.lastTs, period, timezone)}`);
    }
  } catch {
    // Keep the symbol description when the binary cannot be read.
  }
  return parts.join(' · ') || undefined;
}

/**
 * The data name remembered for a script (keyed by its source path), or
 * undefined when nothing is remembered or the remembered `.ohlcv` is gone.
 * Lets a run reuse the last choice silently instead of prompting every time.
 */
export function getRememberedData(
  context: vscode.ExtensionContext,
  workdir: string,
  scriptKey: string
): string | undefined {
  const name = context.workspaceState.get<Record<string, string>>(LAST_DATA_KEY, {})[scriptKey];
  if (!name) return undefined;
  return fs.existsSync(path.join(workdir, 'data', `${name}.ohlcv`)) ? name : undefined;
}

/** Forget a failed script's data binding so the next run prompts again. */
export async function forgetRememberedData(
  context: vscode.ExtensionContext,
  scriptKey: string
): Promise<void> {
  const lastMap = { ...context.workspaceState.get<Record<string, string>>(LAST_DATA_KEY, {}) };
  if (!(scriptKey in lastMap)) return;
  delete lastMap[scriptKey];
  await context.workspaceState.update(LAST_DATA_KEY, lastMap);
}

/**
 * Pick the OHLCV data for a run. Returns the data name to pass
 * to the bridge (bare stem, resolved against `<workdir>/data`). The choice is
 * remembered per script (keyed by `scriptKey`, the user's source path).
 * Choosing a download opens the Symbol Browser and aborts this run.
 */
export async function pickRunData(
  context: vscode.ExtensionContext,
  workdir: string,
  scriptKey: string,
  pythonBin: string,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  let pending = pendingSelections.get(context);
  if (!pending) {
    pending = new Map();
    pendingSelections.set(context, pending);
  }
  const key = JSON.stringify([path.resolve(workdir), scriptKey]);
  const existing = pending.get(key);
  if (existing) return existing;

  const selection = showRunDataPicker(context, workdir, scriptKey, pythonBin, output);
  pending.set(key, selection);
  try {
    return await selection;
  } finally {
    pending.delete(key);
  }
}

async function showRunDataPicker(
  context: vscode.ExtensionContext,
  workdir: string,
  scriptKey: string,
  pythonBin: string,
  output: vscode.OutputChannel
): Promise<string | undefined> {
  const dataDir = path.join(workdir, 'data');
  const files = listOhlcv(dataDir);
  const lastMap = context.workspaceState.get<Record<string, string>>(LAST_DATA_KEY, {});
  const last = lastMap[scriptKey];
  files.sort((a, b) => (a.name === last ? -1 : b.name === last ? 1 : 0));

  const items: DataPickItem[] = files.map((f) => ({
    action: 'use',
    name: f.name,
    label: `$(graph-line) ${f.name}`,
    description: describeData(dataDir, f.name),
    detail: f.name === last ? 'last used for this script' : undefined,
  }));
  items.push({
    action: 'download',
    label: '$(cloud-download) Download new data…',
    description: 'Open the Symbol Browser; run the script again after downloading',
  });

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: files.length
      ? 'Select OHLCV data to run the script on'
      : 'No OHLCV data in the workdir yet — download some',
    matchOnDescription: true,
  });
  if (!picked) return undefined;

  if (picked.action === 'use' && picked.name) {
    const current = context.workspaceState.get<Record<string, string>>(LAST_DATA_KEY, {});
    await context.workspaceState.update(LAST_DATA_KEY, { ...current, [scriptKey]: picked.name });
    return picked.name;
  }

  SymbolBrowserPanel.show(context, {
    pythonBin,
    resource: vscode.Uri.file(scriptKey),
    bridgeRoot: vscode.Uri.joinPath(context.extensionUri, 'python').fsPath,
    workdir,
    output,
  });
  return undefined;
}

interface ProviderInfo {
  name: string;
  display_name?: string;
  version?: string;
  summary?: string;
}

/** Installed data providers, filtered out of the shared plugin listing
 * (entry-point discovery). Falls back to the shipped names when the CLI call
 * fails or predates the `--json` flag. */
async function listProviders(
  pyneBin: string,
  workdir: string,
  output: vscode.OutputChannel
): Promise<ProviderInfo[]> {
  try {
    const { plugins } = await listInstalledPlugins(pyneBin, workdir, (line) =>
      output.appendLine(line)
    );
    const providers = plugins
      .filter((p) => p.capabilities.includes('provider'))
      .map((p) => ({
        name: p.name,
        display_name: p.displayName,
        version: p.version,
        summary: p.summary,
      }));
    if (providers.length) return providers;
  } catch (err) {
    output.appendLine(`PyneIDE: provider discovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return KNOWN_PROVIDERS.map((name) => ({ name }));
}

/** Walk the provider -> symbol -> timeframe -> range wizard, returning the
 * `pyne data download` arguments (after `data download`), or null on cancel. */
async function runDownloadWizard(
  context: vscode.ExtensionContext,
  workdir: string,
  pyneBin: string,
  output: vscode.OutputChannel
): Promise<string[] | null> {
  const providers = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'PyneIDE: listing data providers…' },
    () => listProviders(pyneBin, workdir, output)
  );
  const lastProvider = context.globalState.get<string>(LAST_PROVIDER_KEY);
  const providerItems: vscode.QuickPickItem[] = providers.map((p) => ({
    label: p.name,
    description: [p.display_name !== p.name ? p.display_name : undefined, p.version ? `v${p.version}` : undefined]
      .filter(Boolean)
      .join(' ')
      .trim(),
    detail: p.name === lastProvider ? `last used${p.summary ? ` — ${p.summary}` : ''}` : p.summary,
  }));
  providerItems.push({ label: '$(edit) Other provider…', description: 'type a provider name' });
  const pickedProvider = await vscode.window.showQuickPick(providerItems, {
    placeHolder: 'Data provider',
  });
  if (!pickedProvider) return null;
  let provider: string;
  if (pickedProvider.label.startsWith('$(edit)')) {
    const typed = await vscode.window.showInputBox({
      title: 'Data provider',
      prompt: 'Provider name (e.g. ccxt)',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Provider name is required'),
    });
    if (!typed) return null;
    provider = typed.trim();
  } else {
    provider = pickedProvider.label;
  }
  await context.globalState.update(LAST_PROVIDER_KEY, provider);

  const symbol = await vscode.window.showInputBox({
    title: `Download from ${provider}`,
    prompt: 'Symbol (e.g. BYBIT:BTC/USDT:USDT)',
    value: context.globalState.get<string>(LAST_SYMBOL_KEY, ''),
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Symbol is required'),
  });
  if (!symbol) return null;
  await context.globalState.update(LAST_SYMBOL_KEY, symbol.trim());

  const lastTf = context.globalState.get<string>(LAST_TIMEFRAME_KEY, '1D');
  const timeframe = await vscode.window.showQuickPick(
    TIMEFRAMES.map((tf) => ({ label: tf, description: tf === lastTf ? 'last used' : undefined })),
    { placeHolder: 'Timeframe (TradingView format)' }
  );
  if (!timeframe) return null;
  await context.globalState.update(LAST_TIMEFRAME_KEY, timeframe.label);

  const from = await pickDownloadRange();
  if (from === null) return null;

  return ['data', 'download', provider, '-s', symbol.trim(), '-tf', timeframe.label, '-f', from];
}

/**
 * The "how far back" range picker, shared by the full download wizard and the
 * per-file "download another timeframe" action. Returns the `-f`/`--from`
 * value (`continue`, a day count, or a `YYYY-MM-DD` start date), or null on
 * cancel.
 */
async function pickDownloadRange(): Promise<string | null> {
  const range = await vscode.window.showQuickPick(
    [
      { label: 'Continue / last year', description: 'resume previous download, or 1 year if new', value: 'continue' },
      { label: '30 days', value: '30' },
      { label: '90 days', value: '90' },
      { label: '365 days', value: '365' },
      { label: '$(calendar) Custom date…', description: 'YYYY-MM-DD start date', value: 'custom' },
    ],
    { placeHolder: 'How far back to download?' }
  );
  if (!range) return null;
  if (range.value !== 'custom') return range.value;
  const date = await vscode.window.showInputBox({
    title: 'Download start date',
    prompt: 'Start date (YYYY-MM-DD)',
    ignoreFocusOut: true,
    validateInput: (v) =>
      /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? undefined : 'Expected YYYY-MM-DD',
  });
  if (!date) return null;
  return date.trim();
}

/** Shell out to `pyne <args>` with a progress notification; returns true on
 * success, false on error (an error message with a Show Log action is shown). */
async function runPyne(
  pyneBin: string,
  workdir: string,
  args: string[],
  title: string,
  output: vscode.OutputChannel
): Promise<boolean> {
  const target = providerTarget(title);
  for (;;) {
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title,
          cancellable: false,
        },
        () =>
          execChecked(pyneBin, ['--workdir', workdir, ...args], (line) => output.appendLine(line), {
            timeoutMs: 15 * 60 * 1000,
            env: { ...process.env, PYNE_WORK_DIR: workdir },
          })
      );
      return true;
    } catch (err) {
      if (/\[download\]/.test(flattenErrorMessage(err))) {
        const choice = await vscode.window.showErrorMessage(
          'PyneIDE: this data file has no saved provider — use "Download Data…" to re-download it once.',
          'Download Data…'
        );
        if (choice === 'Download Data…') void vscode.commands.executeCommand('pyneide.dataDownloadWizard');
        return false;
      }
      let retry = false;
      await showNetworkError({
        headline: `${title} failed`,
        error: err,
        target,
        retry: () => {
          retry = true;
        },
        showLog: () => output.show(),
      });
      if (!retry) return false;
    }
  }
}

/**
 * Run the download wizard and `pyne data download`; returns the stem of the
 * freshest .ohlcv in the data dir on success, null to return to the picker.
 */
export async function downloadData(
  context: vscode.ExtensionContext,
  workdir: string,
  pythonBin: string,
  output: vscode.OutputChannel
): Promise<string | undefined | null> {
  const pyneBin = pyneBinPath(pythonBin);
  const args = await runDownloadWizard(context, workdir, pyneBin, output);
  if (!args) return null;

  const dataDir = path.join(workdir, 'data');
  const before = new Set(listOhlcv(dataDir).map((f) => f.name));

  const ok = await runPyne(pyneBin, workdir, args, 'Downloading OHLCV data', output);
  if (!ok) return null;

  // Prefer a newly appeared file; fall back to the freshest (a re-download
  // only touches an existing one).
  const after = listOhlcv(dataDir);
  const fresh = after.filter((f) => !before.has(f.name)).sort((a, b) => b.mtime - a.mtime)[0];
  const newest = fresh ?? after.sort((a, b) => b.mtime - a.mtime)[0];
  if (!newest) {
    void vscode.window.showWarningMessage('PyneIDE: download finished but no .ohlcv appeared.');
    return null;
  }
  return newest.name;
}

/** Everything a Data-item action needs: the resolved env plus the target file. */
export interface DataActionContext {
  workdir: string;
  pythonBin: string;
  /** Directory that CONTAINS the pyneide_bridge package (`<ext>/python`). */
  bridgeRoot: string;
  ohlcvPath: string;
  output: vscode.OutputChannel;
}

/**
 * Download into an existing `.ohlcv` through the provider service, so the
 * notification carries the same real progress (and Cancel) the symbol browser
 * shows — the `pyne data download` CLI only renders its bar into a terminal, so
 * shelling out could offer nothing but a spinner.
 *
 * The provider/broker/symbol come from the file's saved `[download]` string,
 * resolved bridge-side exactly like `pyne data download <path>` resolves it.
 */
async function downloadIntoFile(
  ctx: DataActionContext,
  title: string,
  params: { from: number | 'continue'; truncate?: boolean; timeframe?: string }
): Promise<boolean> {
  const service = new ProviderService({
    pythonBin: ctx.pythonBin,
    bridgeRoot: ctx.bridgeRoot,
    workdir: ctx.workdir,
    log: (line) => ctx.output.appendLine(line),
  });
  let downloaded = false;
  let retryRequested = false;
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      async (progress, token) => {
        // `withProgress` takes increments, the service reports absolute
        // coverage of the requested time window.
        let shown = 0;
        const reportProgress = (p: { done: number; total: number; indeterminate?: boolean }): void => {
          if (p.indeterminate || !p.total) {
            progress.report({ message: 'downloading all available data…' });
            return;
          }
          const percent = Math.min(100, Math.max(0, (p.done / p.total) * 100));
          const increment = Math.max(0, percent - shown);
          shown = percent;
          progress.report({ message: `${percent.toFixed(0)}%`, increment });
        };
        const { id, result } = service.requestWithHandle<DownloadResult>(
          'download',
          {
            path: ctx.ohlcvPath,
            from: params.from,
            to: Math.floor(Date.now() / 1000),
            truncate: params.truncate ?? false,
            timeframe: params.timeframe,
          },
          {
            timeoutMs: 0, // a download's duration is unbounded
            onProgress: reportProgress,
          }
        );
        token.onCancellationRequested(() => service.cancel(id));
        await result;
      }
    );
    downloaded = true;
  } catch (err) {
    const cancelled = err instanceof ProviderServiceError && err.kind === 'Cancelled';
    const noProvider = !cancelled && /\[download\]/.test(flattenErrorMessage(err));
    if (noProvider) {
      const choice = await vscode.window.showErrorMessage(
        'PyneIDE: this data file has no saved provider — use "Download Data…" to re-download it once.',
        'Download Data…'
      );
      if (choice === 'Download Data…') {
        void vscode.commands.executeCommand('pyneide.dataDownloadWizard');
      }
    } else if (!cancelled) {
      await showNetworkError({
        headline: `${title} failed`,
        error: err,
        target: providerTarget(title),
        // Started after the finally below: the retry needs its own service
        // process, and this one is only disposed there.
        retry: () => {
          retryRequested = true;
        },
        showLog: () => ctx.output.show(),
      });
    }
  } finally {
    service.dispose();
  }
  if (retryRequested) return downloadIntoFile(ctx, title, params);
  return downloaded;
}

/**
 * Update an existing `.ohlcv` in place (resume from its last bar), re-using the
 * provider string saved in its sibling `.toml`.
 */
export async function updateData(ctx: DataActionContext): Promise<void> {
  await downloadIntoFile(ctx, `Updating ${path.basename(ctx.ohlcvPath)}`, { from: 'continue' });
}

/**
 * Truncate an `.ohlcv` and re-download it from scratch (modal confirm), using
 * the provider string saved in its sibling `.toml`. Emptying the file first
 * makes `continue` mean "one year back" (or everything, for a fetch-all
 * provider) — the same range `pyne data download --truncate` picks.
 */
export async function truncateData(ctx: DataActionContext): Promise<void> {
  const name = path.basename(ctx.ohlcvPath);
  const choice = await vscode.window.showWarningMessage(
    `Truncate and re-download ${name}? All existing data in this file will be lost.`,
    { modal: true },
    'Truncate & Download'
  );
  if (choice !== 'Truncate & Download') return;
  await downloadIntoFile(ctx, `Re-downloading ${name}`, { from: 'continue', truncate: true });
}

/**
 * Download a DIFFERENT timeframe of the same instrument as an existing
 * `.ohlcv`: read the provider string saved in its sibling `.toml`, drop the
 * `@timeframe` suffix, and re-run `pyne data download` with a new `-tf`. The
 * provider, broker and symbol are taken verbatim from the saved string (so the
 * provider constructor names the new file correctly — see the OHLCV naming
 * rule); a provider string without `@timeframe` is the `request.security()`
 * form, so `-tf` is honored rather than ignored.
 */
export async function downloadOtherTimeframe(ctx: DataActionContext): Promise<void> {
  const { ohlcvPath } = ctx;
  const tomlPath = `${ohlcvPath.slice(0, -path.extname(ohlcvPath).length)}.toml`;
  let providerString: string | undefined;
  try {
    providerString = parseSymInfo(fs.readFileSync(tomlPath, 'utf8')).provider;
  } catch {
    providerString = undefined;
  }
  if (!providerString) {
    void vscode.window.showWarningMessage(
      'PyneIDE: this data file has no saved provider — use "Download Data…" to re-download it once.'
    );
    return;
  }
  const at = providerString.lastIndexOf('@');
  const base = at > 0 ? providerString.slice(0, at) : providerString;
  const currentTf = at > 0 ? providerString.slice(at + 1) : undefined;

  const timeframe = await vscode.window.showQuickPick(
    TIMEFRAMES.map((tf) => ({ label: tf, description: tf === currentTf ? 'current' : undefined })),
    { placeHolder: `New timeframe for ${base}` }
  );
  if (!timeframe) return;
  const from = await pickDownloadRange();
  if (from === null) return;

  const ok = await downloadIntoFile(ctx, `Downloading ${base}@${timeframe.label}`, {
    from: parseFrom(from),
    timeframe: timeframe.label,
  });
  if (ok) void vscode.commands.executeCommand('pyneide.workspace.refresh');
}

/** Turn a wizard range (`continue`, a day count, or `YYYY-MM-DD`) into what the
 * provider service takes: the `continue` sentinel or epoch seconds. */
function parseFrom(value: string): number | 'continue' {
  if (value === 'continue') return 'continue';
  const days = Number(value);
  if (Number.isFinite(days)) return Math.floor(Date.now() / 1000) - days * 86_400;
  return Math.floor(Date.parse(`${value}T00:00:00Z`) / 1000);
}
