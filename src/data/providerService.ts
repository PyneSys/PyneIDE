/**
 * Host-side client for the `pyneide_bridge --provider-service` process: a
 * long-lived NDJSON RPC endpoint feeding the symbol browser (see
 * python/pyneide_bridge/provider_service.py).
 *
 * The process is spawned lazily on the first request and kept alive across
 * requests (provider instances cache their symbol lists / configs there). Each
 * request carries a correlation `id`; the reply is `{e:'result', id, result}`
 * or `{e:'result', id, error}`, with `{e:'progress', id, ...}` in between for a
 * download. If the process dies, every pending request rejects and the next
 * request respawns it.
 *
 * With provider hubs the service has no process of its own: the workdir's hub
 * process answers its requests, so the providers' SDKs and market lists are
 * loaded once for the symbol browser and the live runs. Without a hub (a
 * PyneCore that has none) it runs its own process as described above.
 */
import { trackInterpreter } from '../env/usage';
import { extendedHistoryBars, type ExtendedHistoryResult } from './extendedHistory';
import type { HubService, ProviderHubs } from '../run/providerHub';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';

/** A structured provider-side failure (mirrors the service's error payload). */
export class ProviderServiceError extends Error {
  constructor(
    message: string,
    readonly kind: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'ProviderServiceError';
  }
}

/** Progress of an in-flight `download` request (seconds of the run window). */
export interface DownloadProgressEvent {
  done: number;
  total: number;
  /** True while the window end is open-ended (fetch-all) — total is a lower
   * bound, so the bar should render indeterminate. */
  indeterminate?: boolean;
}

export interface RequestOptions {
  /** Streamed progress events (download only). */
  onProgress?: (p: DownloadProgressEvent) => void;
  /** Reject after this many ms with no reply. 0 disables the timeout (used for
   * downloads, whose duration is unbounded). Defaults to 60s. */
  timeoutMs?: number;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (p: DownloadProgressEvent) => void;
  timer?: NodeJS.Timeout;
  /** Written to a process: lost when that process ends. */
  sent?: boolean;
}

export interface ProviderServiceOptions {
  /** Python interpreter of the managed venv with pynecore installed. */
  pythonBin: string;
  /** Directory that CONTAINS the pyneide_bridge package (`<ext>/python`). */
  bridgeRoot: string;
  /** Resolved pyne workdir (the service reads config/ and writes data/). */
  workdir: string;
  /** Diagnostic sink: pynecore logs (stderr) and lifecycle notes. */
  log?: (line: string) => void;
  /** The provider hubs to use instead of the ones set with {@link useProviderHubs}. */
  hubs?: ProviderHubs;
}

let sharedHubs: ProviderHubs | undefined;

/**
 * The provider hubs of the extension: every service created from now on is
 * served by its workdir's hub process.
 */
export function useProviderHubs(hubs: ProviderHubs | undefined): void {
  sharedHubs = hubs;
}

/** Request ids are unique across the services: several may share a hub process. */
let nextRequestId = 1;

export class ProviderService {
  private child: ChildProcessWithoutNullStreams | undefined;
  /** The hub process that serves this service; resolves with undefined without one. */
  private hub: Promise<HubService | undefined> | undefined;
  private readonly pending = new Map<number, Pending>();
  private stdoutBuf = '';
  private disposed = false;
  private paused = false;

  private readonly hubs: ProviderHubs | undefined;

  constructor(private readonly opts: ProviderServiceOptions) {
    this.hubs = opts.hubs ?? sharedHubs;
  }

  /**
   * Issue one RPC and resolve with its `result`. Rejects with a
   * `ProviderServiceError` on a provider-side failure, or a plain Error if the
   * process dies or the request times out. Spawns the process if needed.
   */
  request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: RequestOptions = {}
  ): Promise<T> {
    return this.requestWithHandle<T>(method, params, options).result;
  }

  /**
   * Like {@link request}, but also returns the correlation `id` so a
   * long-running request (a download) can be cancelled with {@link cancel}.
   */
  requestWithHandle<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: RequestOptions = {}
  ): { id: number; result: Promise<T> } {
    if (this.disposed) {
      return { id: -1, result: Promise.reject(new Error('Provider service disposed')) };
    }
    if (this.paused) {
      return { id: -1, result: Promise.reject(new Error('PyneCore is being updated')) };
    }
    if (method === 'download') {
      // Every download front-end gets the user's extended-history limit; the
      // bridge applies it to the providers the feature covers.
      params = { extended_history_bars: extendedHistoryBars(), ...params };
    }
    const id = nextRequestId++;
    const timeoutMs = options.timeoutMs ?? 60_000;

    const result = new Promise<T>((resolve, reject) => {
      const entry: Pending = {
        resolve: resolve as (value: unknown) => void,
        reject,
        onProgress: options.onProgress,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          this.postCancel(id);
          reject(new Error(`Request '${method}' timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      // A request cancelled while it waits for the hub is not written
      void this.send({ cmd: 'rpc', id, method, params }, true, () => this.pending.get(id) === entry).then((sent) => {
        if (sent) entry.sent = true;
        else this.settleReject(id, new Error('Provider service is not running'));
      });
    });
    return { id, result };
  }

  /**
   * Drop an in-flight request: tell the service to stop, and settle the local
   * promise now (a cancelled browse request emits no reply; a download emits a
   * Cancelled result we no longer have a handler for). Safe to call with an
   * unknown id.
   */
  cancel(id: number): void {
    this.postCancel(id);
    this.settleReject(id, new ProviderServiceError('Cancelled', 'Cancelled', false));
  }

  dispose(): void {
    this.disposed = true;
    // A shared hub process outlives the service: its downloads must stop too
    for (const [id, entry] of this.pending) {
      if (entry.sent) this.postCancel(id);
    }
    this.rejectAll(new Error('Provider service disposed'));
    this.killChild();
    const hub = this.hub;
    this.hub = undefined;
    void hub?.then((service) => service?.release());
  }

  /**
   * Drop the running process so the next request spawns a fresh one. Needed
   * after a plugin install/uninstall: entry points are discovered at import
   * time, so a live service would keep serving the old provider set.
   */
  restart(): void {
    this.rejectAll(new Error('Provider service restarted'));
    this.killChild();
    const hub = this.hub;
    void hub?.then((service) => {
      if (service) service.recycle();
      // Without a hub so far: the next request looks for one again
      else if (this.hub === hub) this.hub = undefined;
    });
  }

  async pauseForPackageChange(): Promise<void> {
    this.paused = true;
    const hub = this.hub;
    this.hub = undefined;
    if (hub) {
      this.rejectAll(new Error('Provider service restarted'));
      // The hub's process must be gone too before the packages change
      await (await hub)?.releaseNow();
    }
    const child = this.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    this.restart();
    await exited;
  }

  resumeAfterPackageChange(): void {
    this.paused = false;
  }

  private killChild(): void {
    const child = this.child;
    this.child = undefined;
    child?.stdin.end();
    child?.kill('SIGTERM');
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;

    const args = ['-X', 'utf8', '-m', 'pyneide_bridge', '--provider-service', '--workdir', this.opts.workdir];
    const pythonPath = process.env.PYTHONPATH
      ? `${this.opts.bridgeRoot}${path.delimiter}${process.env.PYTHONPATH}`
      : this.opts.bridgeRoot;
    const child = spawn(this.opts.pythonBin, args, {
      cwd: this.opts.workdir,
      env: {
        ...process.env,
        PYTHONPATH: pythonPath,
        PYNE_WORK_DIR: this.opts.workdir,
        PYTHONUNBUFFERED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    trackInterpreter(child, this.opts.pythonBin);
    this.child = child;
    this.stdoutBuf = '';

    child.stdout.setEncoding('utf8');
    // A restarted service's old process may still flush or exit after its
    // replacement is up: only the current child's events count.
    child.stdout.on('data', (chunk: string) => {
      if (child === this.child) this.onStdout(chunk);
    });

    let stderrBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
      let nl: number;
      while ((nl = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, nl);
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.trim()) this.opts.log?.(line);
      }
    });

    child.on('error', (err) => {
      this.opts.log?.(`[provider-service] spawn failed: ${err.message}`);
      this.onChildGone(child, new Error(`Provider service failed to start: ${err.message}`));
    });
    child.on('close', (code) => {
      this.opts.log?.(`[provider-service] exited (code ${code ?? 'signal'})`);
      this.onChildGone(child, new Error(`Provider service exited (code ${code ?? 'signal'})`));
    });

    return child;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.opts.log?.(`[provider-service] unparseable line: ${line.slice(0, 200)}`);
        continue;
      }
      this.handleEvent(event);
    }
  }

  private handleEvent(event: Record<string, unknown>): void {
    const e = event.e;
    if (e === 'hello') return; // startup handshake — nothing to correlate
    if (e === 'progress') {
      const id = event.id as number;
      const entry = this.pending.get(id);
      entry?.onProgress?.({
        done: Number(event.done) || 0,
        total: Number(event.total) || 0,
        indeterminate: Boolean(event.indeterminate),
      });
      return;
    }
    if (e === 'result') {
      const id = event.id as number;
      if (event.error) {
        const err = event.error as { kind?: string; message?: string; retryable?: boolean };
        this.settleReject(
          id,
          new ProviderServiceError(err.message ?? 'Provider error', err.kind ?? 'Error', Boolean(err.retryable))
        );
      } else {
        this.settleResolve(id, event.result);
      }
      return;
    }
    if (e === 'error') {
      // A top-level service crash (from __main__): fail everything in flight.
      const message = String(event.message ?? 'Provider service error');
      this.opts.log?.(`[provider-service] fatal: ${message}`);
      this.rejectAll(new Error(message));
    }
  }

  private settleResolve(id: number, value: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(value);
  }

  private settleReject(id: number, err: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(err);
  }

  private onChildGone(child: ChildProcessWithoutNullStreams, err: Error): void {
    if (child !== this.child) return;
    this.child = undefined;
    this.rejectAll(err);
  }

  private rejectAll(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  /**
   * The hub process ended: rejects the requests written to it. The ones still
   * waiting for its replacement (after {@link restart}) go to the new process.
   */
  private rejectSent(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  /**
   * Writes one command to the service: the hub process when there is one, the
   * service's own process otherwise.
   *
   * @param start Start the process when it is not running.
   * @returns false when the command could not be written.
   */
  private async send(cmd: object, start: boolean, wanted: () => boolean): Promise<boolean> {
    if (this.hubs && (start || this.hub)) {
      this.hub ??= this.joinHub(this.hubs);
      const hub = await this.hub;
      if (this.disposed || this.paused || !wanted()) return false;
      if (hub) return hub.send(cmd, wanted);
    }
    const child = start ? this.ensureChild() : this.child;
    return this.writeChild(child, cmd);
  }

  /**
   * Tells the service to stop request `id`, at once and also after
   * {@link dispose}: the hub process may run on for other holders.
   */
  private postCancel(id: number): void {
    const cmd = { cmd: 'cancel', id };
    const hub = this.hub;
    if (!hub) {
      this.writeChild(this.child, cmd);
      return;
    }
    void hub.then((service) => {
      if (service) service.post(cmd);
      else this.writeChild(this.child, cmd);
    });
  }

  private writeChild(child: ChildProcessWithoutNullStreams | undefined, cmd: object): boolean {
    if (!child || !child.stdin.writable) return false;
    child.stdin.write(JSON.stringify(cmd) + '\n');
    return true;
  }

  private async joinHub(hubs: ProviderHubs): Promise<HubService | undefined> {
    const hub = await hubs.acquireService(this.opts.pythonBin, this.opts.workdir, (event) => this.handleEvent(event));
    hub?.onGone(() => this.rejectSent(new Error('Provider service exited')));
    return hub;
  }
}

// ---- typed request wrappers -------------------------------------------------

/** One installed data provider. */
export interface ProviderInfo {
  name: string;
  display_name: string;
  multi_broker: boolean;
  /** The provider streams live data: it can feed a live chart. */
  live: boolean;
  /** The opt-in per-bar data the provider downloads only on request (e.g. a
   * cTrader ask side rebuilt from ticks), or null when it has none. */
  extra_data: ExtraDataInfo | null;
  summary: string;
}

/** A provider's opt-in download data: the checkbox label and its help text. */
export interface ExtraDataInfo {
  label: string;
  help: string;
}

/** One broker/exchange of a multi-broker provider. */
export interface BrokerInfo {
  id: string;
  name: string;
}

export interface BrokersResult {
  /** False when the provider does not enumerate brokers (single-broker). */
  supported: boolean;
  brokers: BrokerInfo[];
}

/** A fully serialized SymInfo (flat fields + opening_hours / session arrays). */
export type SymInfoDict = Record<string, unknown>;

/** Where a download would land (`ohlcv_path`), and whether it is already there. */
export interface OhlcvPathResult {
  path: string;
  exists: boolean;
}

export interface DownloadResult {
  ohlcv_path: string;
  bars_written: number;
  from: number;
  to: number;
  fetch_all: boolean;
  syminfo: SymInfoDict | null;
  /** The extended-history prefill; null when it did not apply. Missing from older bridges. */
  extended_history?: ExtendedHistoryResult | null;
}

export interface DownloadRequest {
  provider: string;
  broker?: string;
  symbol: string;
  timeframe: string;
  /** Epoch seconds, or the string 'continue' to resume an existing file. */
  from: number | 'continue';
  to: number;
  truncate?: boolean;
  /** Also download the provider's opt-in per-bar data (`extra_data`). */
  extra_data?: boolean;
}
