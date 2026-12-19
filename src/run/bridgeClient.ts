/**
 * Client for the pyneide_bridge Python process (vscode-free).
 *
 * Spawns `<python> -m pyneide_bridge ...` with PYTHONPATH pointing at the
 * extension's `python/` directory, parses the NDJSON event stream from
 * stdout, forwards stderr lines (pynecore logs + user print()s) to a log
 * callback, and writes control commands (pause/resume/step/cancel) to stdin.
 */
import { extendedHistoryEnv } from '../data/extendedHistory';
import { trackInterpreter } from '../env/usage';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import type {
  BarRow,
  ColorDeltaRow,
  DrawingEventRecord,
  FeedStatusEvent,
  PlotMetaRecord,
  RobustnessEvent,
  StartEvent,
  TickEvent,
  TradeRecord,
} from '@pynesys/pyne-ui/chart';

export const BRIDGE_PROTOCOL_VERSION = 4;

/** The run records the bridge streams; the chart in PyneUI draws them. */
export type {
  BarRow,
  CoinFlipRecord,
  ColorDeltaRow,
  ColorEnc,
  DrawingEventRecord,
  DrawingFamily,
  EquityExcursions,
  FeedStatusEvent,
  MonteCarloRecord,
  Percentiles,
  PlotMetaRecord,
  RobustnessEvent,
  RobustnessReport,
  RobustnessRow,
  SampleSummary,
  StartEvent,
  TickEvent,
  TradeRecord,
} from '@pynesys/pyne-ui/chart';

/** Where a coded PyneCore error was raised (`PyneError.at`). */
export interface ErrorSite {
  /** `main` for the script, a library's import name. */
  module: string;
  /** The Pyne code file the module ran from. */
  path: string;
  /** One-based line in `path`. */
  line: number;
  /** One-based column in `path`. */
  col: number | null;
  /** The Pine line `path` was compiled from, when the run found its sourcemap. */
  pineLine: number | null;
}

/**
 * A failed bridge call. A run stopped by a coded PyneCore error also carries
 * its code, parameters, bar and location; a PyneCore release from before the
 * coded errors sends the message, kind and traceback alone.
 */
export interface ErrorEvent {
  e: 'error';
  message: string;
  kind: string;
  traceback: string;
  code?: string;
  params?: Record<string, string>;
  bar?: number | null;
  time?: number | null;
  at?: ErrorSite | null;
  inSecurity?: boolean;
}

export type BridgeEvent =
  | { e: 'hello'; protocol: number; pid: number }
  | { e: 'debugpy'; host: string; port: number }
  | { e: 'debugMain'; file: string; line: number }
  | { e: 'chartBreakpoint'; phase: 'enter' | 'leave'; time: number }
  | StartEvent
  | { e: 'bars'; d: BarRow[] }
  | { e: 'plotKeys'; keys: string[] }
  | { e: 'plotMeta'; metas: PlotMetaRecord[] }
  | { e: 'colors'; d: ColorDeltaRow[] }
  | { e: 'drawings'; d: DrawingEventRecord[] }
  | { e: 'trades'; d: TradeRecord[] }
  /** The full set of open trades; each set replaces the previous one. */
  | { e: 'openTrades'; d: TradeRecord[] }
  | { e: 'progress'; done: number; total: number }
  | { e: 'robustnessProgress'; phase: string; done: number; total: number }
  | RobustnessEvent
  | { e: 'state'; state: 'paused' | 'running' }
  | { e: 'stats'; d: Record<string, number | null> }
  /**
   * A bridge warning. `source: 'download'` marks the history download's coverage
   * report (e.g. fewer bars than requested): logged, but the panel stays closed.
   */
  | { e: 'log'; level: string; message: string; source?: 'download' }
  /** The script wrote its first output line (a Pine `log.*` line or a `print()`); the line itself arrives on stderr. */
  | { e: 'scriptLog' }
  | ErrorEvent
  | { e: 'end'; bars: number; cancelled: boolean }
  | DownloadEvent
  | { e: 'live' }
  | TickEvent
  | FeedStatusEvent;

/** Progress of a live chart's history download. */
export type DownloadEvent =
  | { e: 'download'; step: 'symbolInfo' }
  /** `done`/`total`: seconds of the download window covered so far / in all. */
  | { e: 'download'; step: 'history'; done: number; total: number }
  /** A transient failure: the download is tried again after `delay` seconds. */
  | { e: 'download'; step: 'retry'; attempt: number; delay: number; message: string };

export interface BridgeRunOptions {
  /** Python interpreter of the (managed) venv with pynecore installed. */
  pythonBin: string;
  /** Directory that CONTAINS the pyneide_bridge package (`<ext>/python`). */
  bridgeRoot: string;
  /** Script path or bare name (resolved against `<workdir>/scripts`).
   * Omitted for a data-only preview. */
  script?: string;
  /** .ohlcv path or bare name (resolved against `<workdir>/data`). Not with `live`. */
  data?: string;
  /** Stream raw candles only (chart preview), no script run. */
  dataOnly?: boolean;
  /** Resolved pyne workdir (always explicit — never rely on cwd). */
  workdir: string;
  /** Run window start/end, epoch seconds UTC. */
  timeFrom?: number;
  timeTo?: number;
  /** Chart timeframe override (TradingView format, e.g. "60", "1D"). */
  timeframe?: string;
  /** Security data mappings, "TIMEFRAME=file" or "SYMBOL:TIMEFRAME=file". */
  security?: string[];
  batchSize?: number;
  /**
   * Start a debugpy listener in the bridge and wait for the IDE to attach
   * before running the script (0 = pick a free port). The actual endpoint
   * arrives in the `debugpy` event.
   */
  debugpyPort?: number;
  /** Profile the run per source line (`output/<stem>_profile.json`). */
  profile?: boolean;
  /**
   * Run the robustness tests after the last bar: the JSON settings object
   * (`pyneide_bridge.robustness` reads its keys; an empty object takes the defaults).
   */
  robustness?: Record<string, unknown>;
  /**
   * Live chart instead of `data`: download the provider string's history into
   * memory, run the script on it, then on the provider's live feed.
   * `from`: history start (date, days or -N bars, default -500 bars);
   * `historyTrades`: a strategy trades on the history too; `outputLimitMB`: the
   * plot CSV and viz NDJSON stop growing at this size (0: no limit). Data only,
   * no trading.
   */
  live?: {
    provider: string;
    from?: string;
    historyTrades?: boolean;
    outputLimitMB?: number;
    /** The script runs on its own declarations and `inputs`/`settings` only:
     * its `.toml` is neither read nor written (a dashboard's scripts). */
    noScriptToml?: boolean;
  };
  /** With `live`: input values keyed by the `main()` parameter name, over the
   * script's `.toml` (or its declarations, with `noScriptToml`) for this run only. */
  inputs?: Record<string, unknown>;
  /** With `live`: script settings (decorator arguments), over the script's
   * `.toml` (or its declarations, with `noScriptToml`) for this run only. */
  settings?: Record<string, unknown>;
  /** With `live`: the output directory, relative to the workdir (default `output`). */
  outputDir?: string;
  /** With `live`: the output file name stem (default: the script's). */
  outputName?: string;
  /** Extra environment variables of the bridge process. */
  env?: Record<string, string>;
  onEvent: (event: BridgeEvent) => void;
  /** stderr lines: pynecore logs and user print() output. */
  onLog?: (line: string) => void;
}

export class BridgeRun {
  /** Resolves with the process exit code (null when killed by signal). */
  readonly exited: Promise<number | null>;

  private readonly child: ChildProcessWithoutNullStreams;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    this.exited = new Promise((resolve) => {
      child.on('close', (code) => resolve(code));
    });
  }

  static start(opts: BridgeRunOptions): BridgeRun {
    const args = ['-X', 'utf8'];
    // CPython freezes part of the stdlib into the binary, and pydevd cannot map
    // breakpoints into `<frozen ...>` code — it detects this and prints a
    // four-line warning on every attach. The flag costs a little interpreter
    // startup, so it only goes on the runs that actually carry a debugger.
    if (opts.debugpyPort !== undefined) args.push('-X', 'frozen_modules=off');
    args.push('-m', 'pyneide_bridge', '--workdir', opts.workdir);
    if (opts.data !== undefined) args.push('--data', opts.data);
    if (opts.live) {
      args.push('--live', opts.live.provider);
      if (opts.live.from !== undefined) args.push('--live-from', opts.live.from);
      if (opts.live.historyTrades) args.push('--history-trades');
      if (opts.live.noScriptToml) args.push('--no-script-toml');
      if (opts.live.outputLimitMB !== undefined) {
        args.push('--live-output-limit', String(opts.live.outputLimitMB));
      }
    }
    if (opts.inputs) args.push('--inputs', JSON.stringify(opts.inputs));
    if (opts.settings) args.push('--settings', JSON.stringify(opts.settings));
    if (opts.outputDir !== undefined) args.push('--output-dir', opts.outputDir);
    if (opts.outputName !== undefined) args.push('--output-name', opts.outputName);
    if (opts.script) args.push('--script', opts.script);
    if (opts.dataOnly) args.push('--data-only');
    if (opts.timeFrom !== undefined) args.push('--time-from', String(opts.timeFrom));
    if (opts.timeTo !== undefined) args.push('--time-to', String(opts.timeTo));
    if (opts.timeframe) args.push('--timeframe', opts.timeframe);
    for (const sec of opts.security ?? []) args.push('--security', sec);
    if (opts.batchSize) args.push('--batch-size', String(opts.batchSize));
    if (opts.debugpyPort !== undefined) args.push('--debugpy-port', String(opts.debugpyPort));
    if (opts.profile) args.push('--profile');
    if (opts.robustness) args.push('--robustness', JSON.stringify(opts.robustness));

    const pythonPath = process.env.PYTHONPATH
      ? `${opts.bridgeRoot}${path.delimiter}${process.env.PYTHONPATH}`
      : opts.bridgeRoot;
    const child = spawn(opts.pythonBin, args, {
      cwd: opts.workdir,
      env: {
        ...process.env,
        PYTHONPATH: pythonPath,
        PYNE_WORK_DIR: opts.workdir,
        PYTHONUNBUFFERED: '1',
        // Take pynecore's plain (non-Rich) log path. Its RichHandler renders an
        // expanding Table.grid against a 200-column virtual console for non-TTY
        // sinks, so every log line arrives padded to 200 chars and soft-wraps in
        // the output channel. The plain formatter emits the identical layout
        // unpadded, and colouring comes from the channel's `log` grammar anyway.
        PYNE_NO_COLOR_LOG: '1',
        ...(opts.live ? extendedHistoryEnv() : {}),
        ...opts.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    trackInterpreter(child, opts.pythonBin);
    let stdoutBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let event: BridgeEvent;
        try {
          event = JSON.parse(line) as BridgeEvent;
        } catch {
          opts.onLog?.(`[bridge] unparseable event: ${line.slice(0, 200)}`);
          continue;
        }
        opts.onEvent(event.e === 'start' ? { ...event, workdir: opts.workdir } : event);
      }
    });

    let stderrBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
      let nl: number;
      while ((nl = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, nl);
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.trim()) opts.onLog?.(line);
      }
    });

    child.on('error', (err) => {
      opts.onLog?.(`[bridge] spawn failed: ${err.message}`);
    });

    return new BridgeRun(child);
  }

  pause(): void {
    this.send({ cmd: 'pause' });
  }

  resume(): void {
    this.send({ cmd: 'resume' });
  }

  /** While paused: advance N bars, then pause again (bar-stepping basis). */
  step(bars = 1): void {
    this.send({ cmd: 'step', bars });
  }

  /** Graceful stop: the runner finishes the current bar and cleans up. */
  cancel(): void {
    this.send({ cmd: 'cancel' });
  }

  /** Pure chart-breakpoint timestamps handled at the bridge's bar boundary. */
  setChartBreakpointTimestamps(timestamps: readonly number[]): void {
    this.send({ cmd: 'chartBreakpoints', timestamps });
  }

  /** Hard stop; prefer cancel(). SIGKILL, because the bridge maps SIGTERM to
   * the same cooperative cancel as cancel(), which a script stuck inside a bar
   * never reaches. */
  kill(): void {
    this.child.kill('SIGKILL');
  }

  private send(cmd: object): void {
    if (this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify(cmd) + '\n');
    }
  }
}
