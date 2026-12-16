/**
 * Environment bootstrap smoke test — runs WITHOUT VSCode.
 * Downloads uv, creates the pinned venv, installs packages, verifies imports.
 * Usage: node dist/env-smoke.js [storageDir]
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { sha256 } from '../../src/compile/sourcemap';
import { demangleName, demangleVariables } from '../../src/debug/demangle';
import { PineSourceMapper } from '../../src/debug/sourceMapper';
import {
  biquoteSupported,
  bootstrapManagedEnv,
  currentMarker,
  markerUpToDate,
  readMarker,
} from '../../src/env/bootstrap';
import { CancelSource, CancelledError, isCancelledError } from '../../src/env/cancel';
import { BIQUOTE_PACKAGE, DEBUGPY_VERSION, PYNECORE_VERSION } from '../../src/env/constants';
import { execChecked } from '../../src/env/exec';
import { installPackages } from '../../src/env/packages';
import {
  SETUP_TARGET,
  apiTarget,
  describeNetworkError,
  flattenErrorMessage,
} from '../../src/net/errors';
import {
  SetupProgressTracker,
  UvInstallProgress,
  UvVenvProgress,
  parseUvOutput,
  type SetupProgress,
} from '../../src/env/progress';
import { venvPythonPath, managedVenvDir, pyneBinPath, uvEnv } from '../../src/env/uv';
import { findWorkdir, resolveWorkdir, scaffoldWorkdirWithCli } from '../../src/env/workdir';
import { BridgeRun, type BridgeEvent } from '../../src/run/bridgeClient';
import { DapClient } from './dapClient';

const log = (msg: string): void => console.log(msg);

function waitFor(check: () => boolean, what: string, timeoutMs = 60000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout: ${what}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

/** Pyne script with persistent + series state for the debug smoke test. */
const DBGVARS_SCRIPT = `"""
@pyne
Debug variables smoke script
"""
from pynecore import Persistent, Series
from pynecore.lib import script, close, plot


@script.indicator(title="Debug Vars", overlay=True)
def main():
    counter: Persistent[int] = 0
    counter += 1
    smooth: Series[float] = close
    avg = (smooth[0] + smooth[1]) / 2 if counter > 1 else close
    plot(avg, title="avg")
`;

/**
 * Evaluate a pyneide_bridge.debug_inspect helper (base64 JSON array of scalar
 * entries) exactly as the IDE-side DAP proxy does, and decode it.
 */
async function evalPineHelper(
  dap: DapClient,
  frameId: number,
  fn: string,
  call: string
): Promise<Record<string, string>[]> {
  const res = (await dap.request('evaluate', {
    expression: `__import__("pyneide_bridge.debug_inspect", fromlist=["${fn}"]).${call}`,
    frameId,
    context: 'watch',
  })) as { result: string };
  const b64 = /^'([A-Za-z0-9+/=]*)'$/.exec(res.result)?.[1];
  if (b64 === undefined) {
    throw new Error(`debug: ${fn} returned no base64 payload: ${res.result}`);
  }
  const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  return Array.isArray(decoded) ? decoded : [];
}

/**
 * Debug round-trip: bridge with a debugpy listener + a raw DAP client.
 * Covers the import-hook line-preservation contract (the breakpoint is set on
 * a source line of the heavily AST-transformed script and must bind and stop
 * exactly there, with locals visible) and the Pine introspection the IDE-side
 * DAP proxy composes its three scopes from: pine_slots (named Locals state),
 * pine_bar (the Pyne current-bar scope) and pine_globals (imported sources +
 * constants), plus a slot evaluate rendering through the SeriesImpl plugin.
 */
async function debugSmoke(pythonBin: string, bridgeRoot: string, workdir: string): Promise<void> {
  const scriptPath = path.join(workdir, 'scripts', 'dbgvars.py');
  fs.writeFileSync(scriptPath, DBGVARS_SCRIPT);
  const scriptLines = DBGVARS_SCRIPT.split('\n');
  // The breakpoint sits on the `avg = ...` line: by then the persistent
  // increment and the series add of THIS bar ran, so `smooth` must be a
  // visible local. (Known pynecore transform issue: the rewritten series-add
  // statement itself carries fix_missing_locations fallback positions, so a
  // breakpoint on the LAST source line fires early, mid-assignment — the
  // plain statement lines used here are mapped correctly.)
  const bpLine = scriptLines.findIndex((l) => l.includes('avg =')) + 1;
  if (bpLine <= 0) throw new Error('debug: breakpoint anchor not found in dbgvars.py');

  let endpoint: { host: string; port: number } | undefined;
  const events: BridgeEvent[] = [];
  const run = BridgeRun.start({
    pythonBin,
    bridgeRoot,
    script: 'dbgvars',
    data: 'demo',
    workdir,
    batchSize: 1,
    debugpyPort: 0,
    onEvent: (ev) => {
      events.push(ev);
      if (ev.e === 'debugpy') endpoint = ev;
    },
    onLog: (line) => log(`[debug-bridge] ${line}`),
  });
  await waitFor(() => endpoint !== undefined, 'debugpy endpoint from the bridge');

  const dap = await DapClient.connect(endpoint!.host, endpoint!.port);
  try {
    await dap.request('initialize', {
      adapterID: 'pyne',
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
    });
    // pydevd rejects an EMPTY arguments object on attach; VSCode always sends
    // the resolved launch config here, so mirror that shape.
    const attachDone = dap.request('attach', { justMyCode: false });
    await dap.waitForEvent('initialized');
    const setBp = (await dap.request('setBreakpoints', {
      source: { path: scriptPath },
      breakpoints: [{ line: bpLine }],
    })) as { breakpoints: { verified: boolean; line?: number }[] };
    if (!setBp.breakpoints[0]?.verified) {
      throw new Error(`debug: breakpoint did not verify: ${JSON.stringify(setBp)}`);
    }
    await dap.request('configurationDone', {});
    await attachDone;

    const stopped = (await dap.waitForEvent('stopped')) as {
      reason: string;
      threadId: number;
    };
    if (stopped.reason !== 'breakpoint') {
      throw new Error(`debug: unexpected stop reason: ${stopped.reason}`);
    }
    const stack = (await dap.request('stackTrace', { threadId: stopped.threadId })) as {
      stackFrames: { id: number; line: number; name: string; source?: { path?: string } }[];
    };
    const frame = stack.stackFrames[0];
    if (!frame || frame.line !== bpLine || !frame.source?.path?.endsWith('dbgvars.py')) {
      throw new Error(
        `debug: import hook broke line numbers — stopped at ` +
          `${frame?.source?.path}:${frame?.line}, expected dbgvars.py:${bpLine}`
      );
    }
    const scopes = (await dap.request('scopes', { frameId: frame.id })) as {
      scopes: { name: string; variablesReference: number }[];
    };
    const locals = (await dap.request('variables', {
      variablesReference: scopes.scopes[0].variablesReference,
    })) as { variables: { name: string; value: string }[] };
    const names = locals.variables.map((v) => v.name);
    if (!names.includes('smooth')) {
      throw new Error(`debug: 'smooth' local missing from the stopped frame: ${names.join(', ')}`);
    }

    // Pine state introspection, exactly as the IDE-side DAP proxy does it:
    // the helper lists the named persistent/series slots of the frame...
    const slotsEval = (await dap.request('evaluate', {
      expression:
        '__import__("pyneide_bridge.debug_inspect", fromlist=["pine_slots"])' +
        '.pine_slots(locals(), "main")',
      frameId: frame.id,
      context: 'watch',
    })) as { result: string };
    const b64 = /^'([A-Za-z0-9+/=]*)'$/.exec(slotsEval.result)?.[1];
    if (b64 === undefined) {
      throw new Error(`debug: pine_slots returned no base64 payload: ${slotsEval.result}`);
    }
    const slots = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as {
      name: string;
      param: string;
      slot: number;
      kind: string;
    }[];
    const counter = slots.find((s) => s.name === 'counter');
    const smooth = slots.find((s) => s.name === 'smooth');
    if (counter?.kind !== 'var' || smooth?.kind !== 'series') {
      throw new Error(`debug: pine_slots missed the state names: ${JSON.stringify(slots)}`);
    }
    // The synthetic Pyne scope: the current bar's runtime values, read live off
    // pynecore.lib. bar_index leads (the first thing a Pine dev looks for).
    const bar = await evalPineHelper(dap, frame.id, 'pine_bar', 'pine_bar()');
    const barIndex = bar.find((c) => c.name === 'bar_index');
    const closeBar = bar.find((c) => c.name === 'close');
    if (barIndex === undefined || !/^\d+$/.test(barIndex.value) || closeBar === undefined) {
      throw new Error(`debug: Pyne scope missing bar_index/close: ${JSON.stringify(bar)}`);
    }
    // The curated Globals scope: the script's imported value sources. dbgvars
    // imports `close`, which the transform rewrote to lib.close — pine_globals
    // must reconstruct it from the source and resolve its current value.
    const globals = await evalPineHelper(dap, frame.id, 'pine_globals', 'pine_globals(globals())');
    const closeGlobal = globals.find((c) => c.name === 'close');
    if (closeGlobal === undefined || !/\d/.test(closeGlobal.value)) {
      throw new Error(
        `debug: Globals scope missing imported source 'close': ${JSON.stringify(globals)}`
      );
    }

    // Watch resolution: the transform rewrote `close` to lib.close and dropped
    // the import, so a bare `close` watch is a NameError until bind_sources
    // binds it into the module globals (the proxy does this at every stop; the
    // raw DAP client here calls it directly). Then `close` must evaluate.
    const bound = (await dap.request('evaluate', {
      expression:
        '__import__("pyneide_bridge.debug_inspect", fromlist=["bind_sources"]).bind_sources(globals())',
      frameId: frame.id,
      context: 'watch',
    })) as { result: string };
    if (!/^[1-9]/.test(bound.result)) {
      throw new Error(`debug: bind_sources bound no imported sources: ${bound.result}`);
    }
    const closeWatch = (await dap.request('evaluate', {
      expression: 'close',
      frameId: frame.id,
      context: 'watch',
    })) as { result: string };
    if (!/^\d/.test(closeWatch.result.replace('-', ''))) {
      throw new Error(`debug: bare 'close' watch did not resolve after bind: ${closeWatch.result}`);
    }
    // ...and the slots evaluate to live values: the persistent already
    // incremented on this first bar, the series buffer renders through the
    // SeriesImpl presentation plugin (pydevd_plugins/).
    const counterEval = (await dap.request('evaluate', {
      expression: `${counter.param}[${counter.slot}]`,
      frameId: frame.id,
      context: 'watch',
    })) as { result: string };
    // `1` or `1.0`: pynecore stores a Pine int as a double, and the raw slot
    // expression is evaluated by debugpy, so it renders the runtime value.
    if (!/^1(\.0)?$/.test(counterEval.result)) {
      throw new Error(`debug: persistent slot value mismatch: ${counterEval.result}`);
    }
    const seriesEval = (await dap.request('evaluate', {
      expression: `${smooth.param}[${smooth.slot}]`,
      frameId: frame.id,
      context: 'watch',
    })) as { result: string };
    if (!seriesEval.result.includes('Series(')) {
      throw new Error(`debug: SeriesImpl presentation plugin inactive: ${seriesEval.result}`);
    }

    // Clear the (per-bar) breakpoint and let the run finish.
    await dap.request('setBreakpoints', { source: { path: scriptPath }, breakpoints: [] });
    await dap.request('continue', { threadId: stopped.threadId });
  } finally {
    dap.close();
  }

  const exitCode = await run.exited;
  const end = events.find((ev) => ev.e === 'end');
  if (exitCode !== 0 || !end || end.e !== 'end' || end.bars === 0 || end.cancelled) {
    throw new Error(`debug: bad run end (exit=${exitCode}, end=${JSON.stringify(end)})`);
  }
  log(
    `Debug smoke OK: breakpoint hit at dbgvars.py:${bpLine}, ` +
      `Pyne/Locals/Globals scopes resolved, ${end.bars} bars completed`
  );
}

/**
 * The IDE-side proxy (PyneDapProxy) forwards this exact wrapped condition so a
 * bare Pine builtin resolves live. Kept in lockstep with `wrapCondition` in
 * src/debug/dapProxy.ts; the smoke uses a raw DAP client, so it mirrors the
 * wrapping the proxy would otherwise apply.
 */
function wrapConditionForSmoke(expr: string): string {
  return `__import__("pyneide_bridge.debug_inspect",fromlist=["cond"]).cond(${JSON.stringify(
    expr
  )},globals(),locals())`;
}

/**
 * Conditional breakpoints: a bare Pine name in a condition (`bar_index == 3`)
 * is a NameError at runtime — the transform rewrote it to `lib.bar_index` and
 * dropped the import — which pydevd surfaces by suspending on EVERY bar. The
 * proxy wraps each condition in `debug_inspect.cond(...)` so the builtins
 * resolve live. This asserts the breakpoint suspends ONLY at the target bar:
 * had the wrapping failed (or the condition errored), the first stop would land
 * on bar 0, not the target.
 */
async function conditionalBreakpointSmoke(
  pythonBin: string,
  bridgeRoot: string,
  workdir: string
): Promise<void> {
  const scriptPath = path.join(workdir, 'scripts', 'dbgvars.py');
  fs.writeFileSync(scriptPath, DBGVARS_SCRIPT);
  const scriptLines = DBGVARS_SCRIPT.split('\n');
  const bpLine = scriptLines.findIndex((l) => l.includes('avg =')) + 1;
  if (bpLine <= 0) throw new Error('cond-debug: breakpoint anchor not found in dbgvars.py');
  const target = 3;

  let endpoint: { host: string; port: number } | undefined;
  const events: BridgeEvent[] = [];
  const run = BridgeRun.start({
    pythonBin,
    bridgeRoot,
    script: 'dbgvars',
    data: 'demo',
    workdir,
    batchSize: 1,
    debugpyPort: 0,
    onEvent: (ev) => {
      events.push(ev);
      if (ev.e === 'debugpy') endpoint = ev;
    },
    onLog: (line) => log(`[cond-debug-bridge] ${line}`),
  });
  await waitFor(() => endpoint !== undefined, 'debugpy endpoint from the bridge');

  const dap = await DapClient.connect(endpoint!.host, endpoint!.port);
  try {
    await dap.request('initialize', {
      adapterID: 'pyne',
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
    });
    const attachDone = dap.request('attach', { justMyCode: false });
    await dap.waitForEvent('initialized');
    const setBp = (await dap.request('setBreakpoints', {
      source: { path: scriptPath },
      breakpoints: [{ line: bpLine, condition: wrapConditionForSmoke(`bar_index == ${target}`) }],
    })) as { breakpoints: { verified: boolean }[] };
    if (!setBp.breakpoints[0]?.verified) {
      throw new Error(`cond-debug: conditional breakpoint did not verify: ${JSON.stringify(setBp)}`);
    }
    await dap.request('configurationDone', {});
    await attachDone;

    const stopped = (await dap.waitForEvent('stopped')) as { reason: string; threadId: number };
    if (stopped.reason !== 'breakpoint') {
      throw new Error(`cond-debug: unexpected stop reason: ${stopped.reason}`);
    }
    const stack = (await dap.request('stackTrace', { threadId: stopped.threadId })) as {
      stackFrames: { id: number }[];
    };
    const frame = stack.stackFrames[0];
    const bar = await evalPineHelper(dap, frame.id, 'pine_bar', 'pine_bar()');
    const barIndex = bar.find((c) => c.name === 'bar_index');
    if (barIndex?.value !== String(target)) {
      throw new Error(
        `cond-debug: conditional breakpoint stopped at the wrong bar — ` +
          `bar_index=${barIndex?.value}, expected ${target} (a bare-name NameError would ` +
          `stop on every bar, landing on bar 0)`
      );
    }

    await dap.request('setBreakpoints', { source: { path: scriptPath }, breakpoints: [] });
    await dap.request('continue', { threadId: stopped.threadId });
  } finally {
    dap.close();
  }

  const exitCode = await run.exited;
  const end = events.find((ev) => ev.e === 'end');
  if (exitCode !== 0 || !end || end.e !== 'end' || end.bars === 0 || end.cancelled) {
    throw new Error(`cond-debug: bad run end (exit=${exitCode}, end=${JSON.stringify(end)})`);
  }
  log(`Conditional breakpoint smoke OK: suspended only at bar_index==${target}`);
}

/**
 * Pure-Node checks of the F6 Pine-debug building blocks (no Python env):
 * PineSourceMapper direction/snap/staleness semantics and the rename
 * demangler. Runs first so a regression fails fast, before the env bootstrap.
 */
function sourcemapUnitTests(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-map-'));
  const pinePath = path.join(dir, 'foo.pine');
  const pyPath = path.join(dir, 'foo.py');
  fs.writeFileSync(pinePath, '//@version=6\n');
  const pyText = 'print("compiled stand-in")\n';
  fs.writeFileSync(pyPath, pyText);
  // Statements at pine lines 3, 5 (two py statements), 9 — header before py 10.
  const mappings = [
    [10, 3],
    [12, 5],
    [13, 5],
    [17, 9],
  ];
  fs.writeFileSync(
    `${pyPath}.map`,
    JSON.stringify({ version: 1, pine_version: 6, mappings, py_sha256: sha256(pyText) })
  );

  const mapper = new PineSourceMapper();
  if (!mapper.hasPineMapping(pinePath)) throw new Error('mapper: pair not resolved');
  const expect = (what: string, got: unknown, want: unknown): void => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`mapper: ${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    }
  };
  expect('pine 3 exact', mapper.pineToPy(pinePath, 3), { path: pyPath, line: 10 });
  expect('pine 5 first py line', mapper.pineToPy(pinePath, 5), { path: pyPath, line: 12 });
  expect('pine 4 snaps forward', mapper.pineToPy(pinePath, 4), { path: pyPath, line: 12 });
  expect('pine 10 past end', mapper.pineToPy(pinePath, 10), undefined);
  expect('py 10 back', mapper.pyToPine(pyPath, 10), { path: pinePath, line: 3 });
  expect('py 11 forward-fill', mapper.pyToPine(pyPath, 11), { path: pinePath, line: 3 });
  expect('py 13 same pine stmt', mapper.pyToPine(pyPath, 13), { path: pinePath, line: 5 });
  expect('py 9 header unmapped', mapper.pyToPine(pyPath, 9), undefined);
  expect('breakpointable lines', mapper.mappedPineLines(pinePath, 4, 9), [5, 9]);

  // A stale map (the .py was edited after compile) must not translate.
  fs.writeFileSync(pyPath, 'print("edited")\n');
  if (new PineSourceMapper().hasPineMapping(pinePath)) {
    throw new Error('mapper: stale py_sha256 accepted');
  }
  // A map without its .pine source must not translate either.
  fs.writeFileSync(pyPath, pyText);
  fs.rmSync(pinePath);
  if (new PineSourceMapper().hasPineMapping(pinePath)) {
    throw new Error('mapper: missing .pine accepted');
  }

  const demangleCases: [string, string | undefined][] = [
    ['basis__global__', 'basis'],
    ['close__0000002a__', 'close'],
    ['x__global___', 'x'], // collision-dodging extra underscore
    ['field__ren__', 'field'],
    ['member__ren___', 'member'], // class-body variant
    ['plain', undefined],
    ['__state__', undefined],
    ['__block_result__', undefined],
    ['x__DEADBEEF__', undefined], // block ids are lowercase hex
  ];
  for (const [name, want] of demangleCases) {
    const got = demangleName(name);
    if (got !== want) throw new Error(`demangle ${name}: got ${got}, want ${want}`);
  }
  const vars: Record<string, unknown>[] = [
    { name: 'basis__global__', value: '1' },
    { name: 'taken__global__', value: '2' },
    { name: 'taken', value: '3' },
    { name: 'twin__11111111__', value: '4' },
    { name: 'twin__22222222__', value: '5' },
  ];
  demangleVariables(vars);
  const shown = vars.map((v) => v.name);
  const wantShown = ['basis', 'taken__global__', 'taken', 'twin__11111111__', 'twin__22222222__'];
  if (JSON.stringify(shown) !== JSON.stringify(wantShown)) {
    throw new Error(`demangleVariables: got ${JSON.stringify(shown)}`);
  }
  if (vars[0].evaluateName !== 'basis__global__') {
    throw new Error('demangleVariables: evaluateName must address the runtime name');
  }
  log('Sourcemap + demangle unit tests OK');
}

/**
 * Setup progress + failure-explanation unit tests. These run against uv's real
 * piped output shapes: its progress bars are TTY-only, so these line markers
 * are the only progress signal a spawned uv ever gives us.
 */
function setupProgressUnitTests(): void {
  const uvCases: [string, unknown][] = [
    ['Resolved 42 packages in 814ms', { kind: 'resolved', count: 42 }],
    ['Prepared 42 packages in 10.24s', { kind: 'prepared', count: 42 }],
    ['Installed 42 packages in 783ms', { kind: 'installed', count: 42 }],
    ['Downloading pandas (10.8MiB)', { kind: 'downloading', name: 'pandas', bytes: 10.8 * 1024 ** 2 }],
    [
      'Downloading cpython-3.14.0-macos-aarch64-none (download) (23.8MiB)',
      { kind: 'downloading', name: 'cpython-3.14.0-macos-aarch64-none', bytes: 23.8 * 1024 ** 2 },
    ],
    // The completion marker is indented by uv, and carries no size.
    [' Downloaded pandas', { kind: 'downloaded', name: 'pandas' }],
    [' + numpy==2.5.1', undefined],
    ['Using CPython 3.14.0', undefined],
  ];
  for (const [line, want] of uvCases) {
    const got = parseUvOutput(line);
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`parseUvOutput(${JSON.stringify(line)}): got ${JSON.stringify(got)}`);
    }
  }

  const install = new UvInstallProgress();
  const fractions = [
    install.accept('Resolved 10 packages in 1s')?.fraction,
    install.accept(' Downloaded pandas')?.fraction,
    install.accept(' Downloaded numpy')?.fraction,
    install.accept('Prepared 10 packages in 9s')?.fraction,
    install.accept('Installed 10 packages in 1s')?.fraction,
  ];
  if (fractions.some((f) => f === undefined)) throw new Error('UvInstallProgress: missed a marker');
  for (let i = 1; i < fractions.length; i++) {
    if (fractions[i]! <= fractions[i - 1]!) {
      throw new Error(`UvInstallProgress: not increasing: ${JSON.stringify(fractions)}`);
    }
  }
  const venvProgress = new UvVenvProgress();
  const venvStep = venvProgress.accept('Downloading cpython-3.14.0-macos-aarch64-none (24.9MiB)');
  if (!venvStep?.message.includes('MB')) {
    throw new Error(`UvVenvProgress: no size in ${JSON.stringify(venvStep)}`);
  }

  // The bar must never rewind — the recreate pass reports from further back.
  const seen: SetupProgress[] = [];
  const tracker = new SetupProgressTracker((p) => seen.push(p));
  tracker.begin('packages', 'Resolving packages…');
  tracker.within(0.5, 'Downloading packages…');
  tracker.begin('uv', 'Retrying…');
  tracker.done('Done');
  const percents = seen.map((p) => p.percent);
  for (let i = 1; i < percents.length; i++) {
    if (percents[i] < percents[i - 1]) {
      throw new Error(`SetupProgressTracker rewound: ${JSON.stringify(percents)}`);
    }
  }
  if (percents[percents.length - 1] !== 1) throw new Error('SetupProgressTracker: done() != 1');

  const setup = (err: unknown) => describeNetworkError(err, SETUP_TARGET);

  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), {
    code: 'ENOTFOUND',
    hostname: 'github.com',
  });
  const dnsMessage = setup(dns);
  if (!dnsMessage?.summary.includes('github.com') || !dnsMessage.summary.includes('offline')) {
    throw new Error(`describeNetworkError(dns): ${JSON.stringify(dnsMessage)}`);
  }
  // uv's real chain, as execChecked wraps it (captured from uv 0.11 against an
  // unreachable index): the cause worth reporting is the LAST line, not the first.
  const uvFetch = new Error(
    'Command failed (exit 2): uv pip install\n' +
      'error: Request failed after 3 retries in 9.2s\n' +
      '  Caused by: Failed to fetch: `https://pypi.org/simple/pandas/`\n' +
      '  Caused by: error sending request for url (https://pypi.org/simple/pandas/)\n' +
      '  Caused by: client error (Connect)\n' +
      '  Caused by: dns error\n' +
      '  Caused by: failed to lookup address information: nodename nor servname provided'
  );
  if (!setup(uvFetch)?.summary.includes('pypi.org')) {
    throw new Error('describeNetworkError: uv fetch chain not classified');
  }
  const tls = new Error('unable to get local issuer certificate');
  if (!setup(tls)?.hint.includes('NODE_EXTRA_CA_CERTS')) {
    throw new Error('describeNetworkError: TLS case not classified');
  }
  if (!setup(new Error('Download failed with HTTP 403: https://github.com/x'))) {
    throw new Error('describeNetworkError: HTTP status not classified');
  }
  // Local failures keep their own message, and a cancel is not a failure.
  if (setup(new Error('Checksum mismatch for /tmp/uv.tar.gz: expected a, got b'))) {
    throw new Error('describeNetworkError: checksum mismatch must stay unexplained');
  }
  if (setup(new CancelledError())) {
    throw new Error('describeNetworkError: cancel must not be reported as a failure');
  }
  // The hint names what the CALLER needs, not always github.com/pypi.org.
  const api = apiTarget('Pine compilation', 'https://api.pynesys.io');
  const apiHint = setup(dns)?.hint;
  if (!apiHint?.includes('github.com') || describeNetworkError(dns, api)?.hint.includes('github.com')) {
    throw new Error('describeNetworkError: the hint must follow the target');
  }

  // undici keeps the real reason in `cause`: its own message is just
  // "fetch failed", which is what the user used to be shown.
  const fetchFailed = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.pynesys.io'), {
      code: 'ENOTFOUND',
      hostname: 'api.pynesys.io',
    }),
  });
  const offline = describeNetworkError(fetchFailed, api);
  if (!offline?.summary.includes('api.pynesys.io') || !offline.summary.includes('offline')) {
    throw new Error(`describeNetworkError(fetch failed): ${JSON.stringify(offline)}`);
  }
  if (!flattenErrorMessage(fetchFailed).includes('ENOTFOUND api.pynesys.io')) {
    throw new Error(`flattenErrorMessage: cause dropped: ${flattenErrorMessage(fetchFailed)}`);
  }
  // An AggregateError (one error per resolved address) wraps the same way.
  const aggregate = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:443')]), {
      code: 'ECONNREFUSED',
    }),
  });
  if (!describeNetworkError(aggregate, api)?.summary.includes('refused')) {
    throw new Error('describeNetworkError: AggregateError cause not classified');
  }
  // A host the error does not name falls back to the one we called.
  const timeout = new Error('Request timed out after 30000 ms');
  if (!describeNetworkError(timeout, api)?.summary.includes('api.pynesys.io')) {
    throw new Error('describeNetworkError: target host not used as fallback');
  }
  // What the Python side reports through the bridge (urllib3/requests/ccxt).
  const urllib3 = new Error(
    "HTTPSConnectionPool(host='api.bybit.com', port=443): Max retries exceeded with url: /v5/market/kline " +
      '(Caused by NameResolutionError("Failed to resolve \'api.bybit.com\' ' +
      '([Errno -2] Name or service not known)"))'
  );
  const urllib3Message = describeNetworkError(urllib3, api)?.summary;
  if (!urllib3Message?.includes('api.bybit.com') || !urllib3Message.includes('offline')) {
    throw new Error(`describeNetworkError(urllib3): ${JSON.stringify(urllib3Message)}`);
  }
  log('Setup progress + error-explanation unit tests OK');
}

/**
 * Cancel mid-download: the request must be torn down, the partial file removed
 * and a CancelledError raised — not a half-finished environment that later
 * looks merely "outdated".
 */
async function setupCancelSmoke(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-cancel-'));
  const source = new CancelSource();
  let sawDownload = false;
  let failure: unknown;
  try {
    await bootstrapManagedEnv({
      storageDir: dir,
      log: () => undefined,
      cancel: source,
      progress: ({ message }) => {
        if (message.startsWith('Downloading')) {
          sawDownload = true;
          source.cancel();
        }
      },
    });
  } catch (err) {
    failure = err;
  }
  if (!sawDownload) throw new Error('cancel: no download progress to cancel on');
  if (!isCancelledError(failure)) {
    throw new Error(`cancel: expected CancelledError, got ${String(failure)}`);
  }
  const leftovers = fs.existsSync(path.join(dir, 'uv'))
    ? fs.readdirSync(path.join(dir, 'uv')).filter((f) => f.endsWith('.tar.gz') || f.endsWith('.zip'))
    : [];
  if (leftovers.length > 0) throw new Error(`cancel: partial download kept: ${leftovers.join(', ')}`);
  if (readMarker(dir)) throw new Error('cancel: env marker written for an unfinished setup');

  // An already-cancelled token must not start any work at all.
  const preCancelled = new CancelSource();
  preCancelled.cancel();
  let early: unknown;
  try {
    await bootstrapManagedEnv({ storageDir: dir, log: () => undefined, cancel: preCancelled });
  } catch (err) {
    early = err;
  }
  if (!isCancelledError(early)) {
    throw new Error(`cancel: pre-cancelled token not honoured (${String(early)})`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  log('Setup cancellation OK');
}

/** A managed PyneCore pin bump must update in place and preserve extra plugins. */
async function managedUpgradeSmoke(pythonBin: string, storageDir: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-upgrade-'));
  try {
    const venv = managedVenvDir(dir);
    await execChecked(pythonBin, ['-m', 'venv', '--without-pip', venv], log);
    const upgradePython = venvPythonPath(venv);
    const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';
    fs.mkdirSync(path.join(dir, 'uv'));
    const uvBin = path.join(dir, 'uv', uvName);
    fs.copyFileSync(path.join(storageDir, 'uv', uvName), uvBin);
    const previousPin = '6.10.6';
    await execChecked(uvBin, ['pip', 'install', '--python', upgradePython,
      `pynesys-pynecore[all]==${previousPin}`, `debugpy==${DEBUGPY_VERSION}`], log, {
      env: uvEnv(storageDir), timeoutMs: 600000,
    });
    const site = (await execChecked(upgradePython, ['-c',
      'import sysconfig; print(sysconfig.get_path("purelib"))'], log)).stdout.trim();
    fs.writeFileSync(path.join(site, 'extra_plugin.py'), 'installed = True\n');
    const pluginMeta = path.join(site, 'pyneide_smoke_plugin-1.0.0.dist-info');
    fs.mkdirSync(pluginMeta);
    fs.writeFileSync(path.join(pluginMeta, 'METADATA'),
      'Metadata-Version: 2.1\nName: pyneide-smoke-plugin\nVersion: 1.0.0\n');
    const sentinel = path.join(venv, 'preserve-on-upgrade');
    fs.writeFileSync(sentinel, 'existing venv');
    fs.writeFileSync(path.join(dir, 'env.json'),
      JSON.stringify({ ...currentMarker(), pynecore: previousPin }));
    if (markerUpToDate(dir)) throw new Error('upgrade: old pin should require an update');
    const lines: string[] = [];
    const result = await bootstrapManagedEnv({ storageDir: dir, log: (line) => lines.push(line) });
    if (!result.verify.ok || result.verify.pynecoreVersion !== PYNECORE_VERSION ||
        !markerUpToDate(dir)) {
      throw new Error(`upgrade: pin was not updated ${JSON.stringify(result.verify)}`);
    }
    if (fs.readFileSync(sentinel, 'utf8') !== 'existing venv' ||
        lines.some((line) => line.includes('Removing existing') || line.includes('Creating venv'))) {
      throw new Error('upgrade: managed venv was rebuilt');
    }
    await execChecked(upgradePython, ['-c',
      'from importlib import metadata; import extra_plugin; ' +
      'assert extra_plugin.installed; assert metadata.version("pyneide-smoke-plugin") == "1.0.0"'], log);
    await execChecked(pyneBinPath(upgradePython), ['--help'], log, { timeoutMs: 60000 });
    log(`Managed upgrade ${previousPin} -> ${PYNECORE_VERSION} preserved the venv and extra plugin`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A plugin dependency must never move the project's installed Core. */
async function pluginCoreConstraintSmoke(pythonBin: string, storageDir: string): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-plugin-constraint-'));
  try {
    const wheel = path.join(root, 'pyneide_conflict-1.0.0-py3-none-any.whl');
    const script = [
      'import sys, zipfile',
      'with zipfile.ZipFile(sys.argv[1], "w") as wheel:',
      '    wheel.writestr("pyneide_conflict-1.0.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: pyneide-conflict\\nVersion: 1.0.0\\nRequires-Dist: pynesys-pynecore>=999.0.0\\n")',
      '    wheel.writestr("pyneide_conflict-1.0.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
      '    wheel.writestr("pyneide_conflict-1.0.0.dist-info/RECORD", "")',
    ].join('\n');
    await execChecked(pythonBin, ['-c', script, wheel], log);
    const versionScript = 'from importlib.metadata import version; print(version("pynesys-pynecore"))';
    const before = (await execChecked(pythonBin, ['-c', versionScript], log)).stdout.trim();
    let rejected = false;
    try {
      await installPackages({ storageDir, pythonBin, packages: [wheel], pynecoreVersion: before, log });
    } catch (err) {
      if (!String(err).includes('999.0.0')) throw err;
      rejected = true;
    }
    if (!rejected) throw new Error('Conflicting plugin installation unexpectedly succeeded');
    const after = (await execChecked(pythonBin, ['-c', versionScript], log)).stdout.trim();
    if (before !== after) throw new Error('Plugin installation changed the selected Core');
    log('Conflicting plugin rejected; selected Core preserved');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
  sourcemapUnitTests();
  setupProgressUnitTests();
  await setupCancelSmoke();
  const storageDir =
    process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-smoke-'));
  log(`Storage dir: ${storageDir}`);

  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || undefined;
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-project-'));
  const environmentDir = path.join(projectRoot, '.pyneide');
  const selectedCore = process.env.PYNEIDE_TEST_CORE === 'latest' ? ''
    : process.env.PYNEIDE_TEST_CORE ?? PYNECORE_VERSION;
  const progressFeed: SetupProgress[] = [];
  const { pythonBin, verify } = await bootstrapManagedEnv({
    storageDir,
    environmentDir,
    pynecoreVersion: selectedCore,
    log,
    proxyUrl,
    progress: (p) => progressFeed.push(p),
  });
  if (!verify.ok) {
    throw new Error(`Verification failed: ${verify.error}`);
  }
  // The progress feed is the notification's only source: it must advance, end
  // full, and never leak a URL into the label (the log carries those).
  if (progressFeed.length === 0) throw new Error('setup reported no progress');
  if (progressFeed[progressFeed.length - 1].percent !== 1) {
    throw new Error('setup progress did not reach 100%');
  }
  const distinct = new Set(progressFeed.map((p) => p.percent));
  if (distinct.size < 3) {
    throw new Error(`setup progress barely moved: ${JSON.stringify([...distinct])}`);
  }
  const url = progressFeed.find((p) => p.message.includes('://'));
  if (url) throw new Error(`setup progress label contains a URL: ${url.message}`);
  if (pythonBin !== venvPythonPath(managedVenvDir(environmentDir))) {
    throw new Error('Unexpected python path for managed venv');
  }
  // Later CI steps (the bridge security smoke) run on this same clean install.
  if (process.env.PYNEIDE_SMOKE_PYTHON_FILE) {
    fs.writeFileSync(process.env.PYNEIDE_SMOKE_PYTHON_FILE, pythonBin);
  }

  // The Biquote plugin comes with every environment whose Core supports it.
  const biquote = await execChecked(pythonBin, ['-I', '-c',
    `import importlib.metadata as m\ntry: print(m.version(${JSON.stringify(BIQUOTE_PACKAGE)}))\nexcept m.PackageNotFoundError: print('')`],
  log, { timeoutMs: 60000 });
  const biquoteVersion = biquote.stdout.trim();
  if (biquoteSupported(selectedCore || undefined) !== Boolean(biquoteVersion)) {
    throw new Error(`Biquote plugin ${biquoteVersion || 'missing'} with Core selection '${selectedCore}'`);
  }
  log(`Biquote plugin: ${biquoteVersion || 'skipped for this Core'}`);

  await managedUpgradeSmoke(pythonBin, storageDir);
  await pluginCoreConstraintSmoke(pythonBin, storageDir);

  // The pyne CLI must start from the venv.
  const pyneBin = pyneBinPath(pythonBin);
  await execChecked(pyneBin, ['--help'], log, { timeoutMs: 60000 });

  // Workdir discovery + CLI scaffolding, subfolder mode (pyne CLI layout).
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-ws-'));
  const before = findWorkdir(base);
  if (before.exists) throw new Error('findWorkdir: false positive');
  const ws = await scaffoldWorkdirWithCli(pyneBin, path.join(base, 'workdir'), log);
  const after = findWorkdir(path.join(base, 'workdir', 'scripts'));
  if (!after.exists || after.path !== ws.workdir) {
    throw new Error(`findWorkdir mismatch: ${after.path} != ${ws.workdir}`);
  }
  if (!fs.existsSync(ws.demoScript)) throw new Error('demo script missing');
  for (const rel of ['config/api.toml', 'data/demo.ohlcv', 'data/demo.toml']) {
    if (!fs.existsSync(path.join(ws.workdir, rel))) throw new Error(`${rel} missing`);
  }
  // Provider config is per-plugin since pynecore 6.6.0 (config/plugins/<name>.toml,
  // one per `pyne.plugin` entry point); assert the layout, not a plugin name.
  const pluginConfigs = path.join(ws.workdir, 'config', 'plugins');
  if (!fs.existsSync(pluginConfigs)) throw new Error('config/plugins missing');
  if (!fs.readdirSync(pluginConfigs).some((f) => f.endsWith('.toml'))) {
    throw new Error('config/plugins has no provider config');
  }

  // Runner bridge end-to-end: demo script on demo data through the NDJSON
  // protocol, exercising pause/resume control on the way.
  const bridgeRoot = path.join(__dirname, '..', 'python');
  const events: BridgeEvent[] = [];
  let sawPaused = false;
  const run = BridgeRun.start({
    pythonBin,
    bridgeRoot,
    script: 'demo',
    data: 'demo',
    workdir: ws.workdir,
    batchSize: 50,
    onEvent: (ev) => {
      events.push(ev);
      // Pause lands during the (slow) pynecore import, well before bar #1;
      // resume as soon as the ack arrives so the run completes.
      if (ev.e === 'hello') run.pause();
      if (ev.e === 'state' && ev.state === 'paused') {
        sawPaused = true;
        run.resume();
      }
    },
    onLog: (line) => log(`[bridge] ${line}`),
  });
  const exitCode = await run.exited;
  if (exitCode !== 0) throw new Error(`bridge exit code ${exitCode}`);
  const byType = <K extends BridgeEvent['e']>(k: K): Extract<BridgeEvent, { e: K }>[] =>
    events.filter((ev): ev is Extract<BridgeEvent, { e: K }> => ev.e === k);
  const hello = byType('hello')[0];
  if (!hello || hello.protocol !== 4) throw new Error('bridge: bad hello');
  const start = byType('start')[0];
  if (!start || !start.syminfo.ticker) throw new Error('bridge: bad start event');
  if (typeof start.overlay !== 'boolean') throw new Error('bridge: start event missing overlay flag');
  if (!sawPaused) throw new Error('bridge: pause/resume control did not round-trip');
  const barCount = byType('bars').reduce((n, ev) => n + ev.d.length, 0);
  const end = byType('end')[0];
  if (!end || end.cancelled || end.bars !== barCount || barCount === 0) {
    throw new Error(`bridge: bad end state (bars=${barCount}, end=${JSON.stringify(end)})`);
  }
  const errEvent = byType('error')[0];
  if (errEvent) throw new Error(`bridge: error event: ${errEvent.message}`);
  log(`Bridge streamed ${barCount} bars`);

  // Data-only chart preview: raw candles from demo.ohlcv, no script.
  const doEvents: BridgeEvent[] = [];
  const doRun = BridgeRun.start({
    pythonBin,
    bridgeRoot,
    data: 'demo',
    workdir: ws.workdir,
    dataOnly: true,
    batchSize: 50,
    onEvent: (ev) => doEvents.push(ev),
    onLog: (line) => log(`[bridge] ${line}`),
  });
  const doExit = await doRun.exited;
  if (doExit !== 0) throw new Error(`data-only bridge exit code ${doExit}`);
  const doStart = doEvents.find((ev): ev is Extract<BridgeEvent, { e: 'start' }> => ev.e === 'start');
  if (!doStart || doStart.dataOnly !== true) throw new Error('data-only: start missing dataOnly flag');
  if (!doStart.syminfo.ticker) throw new Error('data-only: start missing syminfo');
  const doBars = doEvents
    .filter((ev): ev is Extract<BridgeEvent, { e: 'bars' }> => ev.e === 'bars')
    .reduce((n, ev) => n + ev.d.length, 0);
  const doEnd = doEvents.find((ev): ev is Extract<BridgeEvent, { e: 'end' }> => ev.e === 'end');
  if (!doEnd || doEnd.cancelled || doEnd.bars !== doBars || doBars === 0) {
    throw new Error(`data-only: bad end state (bars=${doBars}, end=${JSON.stringify(doEnd)})`);
  }
  if (doEvents.some((ev) => ev.e === 'error')) throw new Error('data-only: error event');
  log(`Data-only preview streamed ${doBars} raw candles`);

  await debugSmoke(pythonBin, bridgeRoot, ws.workdir);
  await conditionalBreakpointSmoke(pythonBin, bridgeRoot, ws.workdir);

  // Project-root mode: the folder itself is the workdir, marked by setting.
  const rootBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-root-'));
  const rootWs = await scaffoldWorkdirWithCli(pyneBin, rootBase, log);
  if (rootWs.workdir !== rootBase || !rootWs.created) {
    throw new Error(`root-mode scaffold mismatch: ${rootWs.workdir}`);
  }
  const bySetting = resolveWorkdir({ setting: '.', wsFolder: rootBase });
  if (!bySetting?.exists || bySetting.path !== rootBase || bySetting.source !== 'setting') {
    throw new Error(`resolveWorkdir setting mode failed: ${bySetting?.path}`);
  }
  const byFallback = resolveWorkdir({ wsFolder: rootBase });
  if (byFallback?.exists !== false || byFallback.source !== 'fallback') {
    throw new Error('resolveWorkdir fallback mode failed');
  }

  log('SMOKE OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
