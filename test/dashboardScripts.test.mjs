// A change of a dashboard chart's scripts starts only the scripts it touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents: [
      "export { DashboardEditorProvider } from './src/dashboard/dashboardEditor';",
      "export { ChartFeed, MAX_KEPT_BARS } from './src/dashboard/chartFeed';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false,
  plugins: [{ name: 'bridge-fixture', setup(b) {
    b.onLoad({ filter: /\/run\/bridgeClient\.ts$/ }, () => ({
      contents: 'export const BridgeRun = { start: (options) => fixture.start(options) };',
    }));
  } }],
});

function load(vscode, fixture) {
  const module = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module, exports: module.exports, require: (name) => (name === 'vscode' ? vscode : require(name)),
    fixture, setTimeout, clearTimeout, console, process, Buffer, URL,
  });
  return module.exports;
}

const T0 = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
/** Candles (or a script's bars, with its plot value) `from`..`to`. */
const bars = (from, to, plot) => ({
  e: 'bars',
  d: Array.from({ length: to - from }, (_, i) =>
    [T0 + (from + i) * MINUTE, 1, 2, 0, 1, 10, ...(plot === undefined ? [] : [[plot + from + i]])]),
});
const start = (extra = {}) => ({
  e: 'start', script: '', scriptTitle: '', scriptType: 'indicator', overlay: true,
  range: { from: T0, to: T0 + 3 * MINUTE }, live: {}, ...extra,
});
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

const chartFile = (scripts, provider = 'ccxt:BINANCE:BTC/USDT@1') => [
  'name = "T"', '', '[charts.btc]', `provider = "${provider}"`, 'history = "-3"',
  ...scripts.flatMap(({ id, length }) => [
    '', '[[charts.btc.scripts]]', `id = "${id}"`, 'path = "scripts/ema.py"', `inputs = { length = ${length} }`,
  ]),
].join('\n');

/** An open dashboard whose runners the test plays. */
async function open(t, scripts) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-dashboard-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const name of ['dashboard-frame.js', 'chart-webview.js']) fs.writeFileSync(path.join(root, 'dist', name), '');
  fs.writeFileSync(path.join(root, 'scripts', 'ema.py'), '"""@pyne"""\n');

  const candles = [];
  const launched = [];
  const posted = [];
  /** A runner the test drives; it exits when it is told to. */
  const runner = (list, options) => {
    let exit;
    const run = {
      options, cancelled: false,
      exited: new Promise((resolve) => { exit = resolve; }),
      cancel() { run.cancelled = true; },
      kill() { exit(null); },
      exit: (code = 0) => exit(code),
      send: (...events) => { for (const event of events) options.onEvent(event); },
    };
    list.push(run);
    return run;
  };

  const disposable = { dispose() {} };
  let changed;
  let receive;
  let text = chartFile(scripts);
  const uri = { fsPath: path.join(root, 't.dashboard.toml'), toString: () => 'file:///t.dashboard.toml' };
  const document = { uri, getText: () => text };
  const vscode = {
    Uri: {
      file: (fsPath) => ({ fsPath }),
      joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts), toString: () => parts.join('/') }),
    },
    EventEmitter: class {
      event = () => disposable;
      fire() {}
      dispose() {}
    },
    TabInputWebview: class {},
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidChangeTextDocument: (callback) => { changed = callback; return disposable; },
    },
    window: { tabGroups: { all: [] }, showWarningMessage: async () => undefined },
    commands: { executeCommand: async () => undefined },
  };
  const m = load(vscode, { start: (options) => runner(launched, options) });
  let disposed;
  const panel = {
    active: true,
    webview: {
      asWebviewUri: (u) => u.fsPath,
      postMessage: async (msg) => { posted.push(msg); },
      onDidReceiveMessage: (callback) => { receive = callback; return disposable; },
    },
    onDidChangeViewState: () => disposable,
    onDidDispose: (callback) => { disposed = callback; return disposable; },
  };
  let hubs = 0;
  const provider = new m.DashboardEditorProvider({
    context: { extensionUri: { fsPath: root }, subscriptions: [] },
    output: { appendLine() {} },
    resolveEnv: async () => ({ workdir: root, pythonBin: 'python', resource: uri }),
    hubs: { acquire: async () => { hubs++; return { env: {}, release: () => { hubs--; } }; } },
    candles: { start: async (options) => runner(candles, options) },
  });
  provider.resolveCustomTextEditor(document, panel);
  t.after(() => {
    disposed();
    for (const run of [...candles, ...launched]) run.exit();
  });
  await settle();
  receive({ type: 'ready' });
  receive({ type: 'frame', key: 'btc', message: { type: 'ready' } });
  const messages = (type) => posted.filter((p) => p.type === 'chart' && p.message.type === type).map((p) => p.message);
  return {
    candles, launched, messages,
    hubs: () => hubs,
    cell: () => messages('cell').at(-1).cell,
    start: () => messages('reset').at(-1)?.start,
    /** The value of each drawn bar's plots since the last reset. */
    rows: () => {
      const from = posted.findLastIndex((p) => p.message?.type === 'reset');
      const rows = new Map();
      for (const p of posted.slice(from)) {
        if (p.message?.type === 'bars') for (const row of p.message.rows) rows.set((row[0] - T0) / MINUTE, [...row[6]]);
      }
      return Object.fromEntries(rows);
    },
    restart: () => receive({ type: 'restartChart', key: 'btc' }),
    async edit(next, chartProvider) {
      text = chartFile(next, chartProvider);
      changed({ document, contentChanges: [{}] });
      await settle();
    },
  };
}

const history = (run, plot) =>
  run.send(start(), { e: 'plotKeys', keys: ['EMA'] }, bars(0, 3, plot), { e: 'live' });

/** A dashboard with script `a`, live. */
async function live(t) {
  const d = await open(t, [{ id: 'a', length: 1 }]);
  d.candles[0].send(start(), bars(0, 3), { e: 'live' });
  await settle();
  history(d.launched[0], 100);
  assert.equal(d.cell().state, 'live');
  assert.deepEqual(d.rows(), { 0: [100], 1: [101], 2: [102] });
  return d;
}

test('an added script starts alone, and joins the chart once it is live', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 2 }]);
  assert.equal(d.candles.length, 1);
  assert.deepEqual(d.launched.map((r) => r.options.outputName), ['a', 'b']);
  assert.equal(d.launched[1].options.live.from, new Date(T0).toISOString());
  assert.equal(d.candles[0].cancelled || d.launched[0].cancelled, false);
  assert.equal(d.cell().state, 'live');
  assert.deepEqual(d.cell().scripts.map((s) => s.state).join(), 'running,loading');

  // The chart goes on while the new script loads
  d.launched[0].send(bars(3, 4, 100));
  d.candles[0].send(bars(3, 4));
  assert.deepEqual(d.rows()[3], [103]);
  assert.equal(d.messages('reset').length, 1);

  d.launched[1].send(start(), { e: 'plotKeys', keys: ['EMA'] }, bars(0, 4, 200), { e: 'live' });
  assert.deepEqual([...d.start().scripts], ['a', 'b']);
  assert.deepEqual(d.rows(), { 0: [100, 200], 1: [101, 201], 2: [102, 202], 3: [103, 203] });
  for (const run of d.launched) run.send(bars(4, 5, run === d.launched[0] ? 100 : 200));
  d.candles[0].send(bars(4, 5));
  assert.deepEqual(d.rows()[4], [104, 204]);
  assert.equal(d.messages('reset').length, 2);
});

test('a changed script starts again once its old run is over; the others go on', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 2 }]);
  history(d.launched[1], 200);
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 3 }]);
  assert.equal(d.launched[0].cancelled, false);
  assert.equal(d.launched[1].cancelled, true);
  assert.equal(d.launched.length, 2, 'the old run still writes the output files');
  assert.equal(d.cell().scripts.map((s) => s.state).join(), 'running,loading');
  // The stopped script no longer holds the candles back
  d.launched[0].send(bars(3, 4, 100));
  d.candles[0].send(bars(3, 4));
  assert.deepEqual(d.rows()[3], [103, null]);

  d.launched[1].exit();
  await settle();
  assert.equal(d.launched.length, 3);
  assert.equal(d.launched[2].options.inputs.length, 3);
  d.launched[2].send(start(), { e: 'plotKeys', keys: ['EMA'] }, bars(0, 4, 300), { e: 'live' });
  assert.deepEqual(d.rows(), { 0: [100, 300], 1: [101, 301], 2: [102, 302], 3: [103, 303] });
  assert.equal(d.candles.length, 1);
  assert.equal(d.hubs(), 2);
});

test('a removed script leaves at once, and nothing starts', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 2 }]);
  history(d.launched[1], 200);
  await d.edit([{ id: 'b', length: 2 }]);
  assert.equal(d.launched.length, 2);
  assert.equal(d.launched[0].cancelled, true);
  assert.equal(d.launched[1].cancelled, false);
  assert.deepEqual([...d.start().scripts], ['b']);
  assert.deepEqual(d.rows(), { 0: [200], 1: [201], 2: [202] });
});

test('a script edited again before it launched runs once, with the last inputs', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 2 }]);
  await d.edit([{ id: 'a', length: 3 }]);
  await d.edit([{ id: 'a', length: 4 }]);
  assert.equal(d.launched.length, 1);
  d.launched[0].exit();
  await settle();
  assert.equal(d.launched.length, 2);
  assert.equal(d.launched[1].options.inputs.length, 4);
  assert.equal(d.hubs(), 1);
});

test('an added script that fails leaves the chart live and shows its error', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 2 }]);
  d.launched[1].exit(1); // before it sent anything
  await settle();
  assert.equal(d.cell().state, 'live');
  assert.equal(d.cell().scripts[1].state, 'error');
  assert.deepEqual([...d.start().scripts], ['a']);
  assert.deepEqual(d.rows(), { 0: [100], 1: [101], 2: [102] });
  // It is tried again when it changes, and the other one still is not touched
  await d.edit([{ id: 'a', length: 1 }, { id: 'b', length: 3 }]);
  history(d.launched[2], 200);
  assert.deepEqual(d.rows()[2], [102, 202]);
  assert.equal(d.launched[0].cancelled, false);
});

test('scripts edited while the chart starts launch with its history', async (t) => {
  const d = await open(t, [{ id: 'a', length: 1 }]);
  await d.edit([{ id: 'b', length: 2 }]);
  assert.equal(d.candles.length, 1);
  d.candles[0].send(start(), bars(0, 3), { e: 'live' });
  await settle();
  assert.deepEqual(d.launched.map((r) => r.options.outputName), ['b']);
  assert.equal(d.cell().state, 'loading');
  // Without the script it waited for, the chart is live
  await d.edit([]);
  assert.equal(d.cell().state, 'live');
  assert.deepEqual(d.rows(), { 0: [], 1: [], 2: [] });
});

test('another symbol, a restart and a failed chart start everything again', async (t) => {
  const d = await live(t);
  await d.edit([{ id: 'a', length: 1 }], 'ccxt:BINANCE:ETH/USDT@1');
  assert.equal(d.candles[0].cancelled && d.launched[0].cancelled, true);
  assert.equal(d.candles.length, 1, 'the old runners still write the output files');
  d.candles[0].exit();
  d.launched[0].exit();
  await settle();
  assert.equal(d.candles.length, 2);

  d.restart();
  d.candles[1].exit();
  await settle();
  assert.equal(d.candles.length, 3);

  d.candles[2].exit(1);
  await settle();
  assert.equal(d.cell().state, 'error');
  assert.equal(d.cell().scripts[0].state, 'error', 'a script of a stopped chart does not load');
  await d.edit([{ id: 'a', length: 2 }], 'ccxt:BINANCE:ETH/USDT@1');
  assert.equal(d.candles.length, 4);
});

test('a joining script keeps the drawings, trades, colors and the forming bar of the others', () => {
  const { ChartFeed } = load({}, {});
  let out = [];
  const feed = new ChartFeed({ emit: (event) => (event.e === 'start' ? (out = [event]) : out.push(event)) });
  feed.setScripts(['a']);
  const a = feed.addRun('a');
  feed.base(start());
  feed.base(bars(0, 3));
  feed.base({ e: 'live' });
  assert.equal(feed.isLive(), false);
  const line = (id, op, y) => ({ op, obj: 'line', id, i: 1, ...(op === 'delete' ? {} : { s: { id, x1: 0, x2: 1, y1: y } }) });
  for (const event of [
    start({ scriptType: 'strategy' }), { e: 'plotKeys', keys: ['EMA'] }, bars(0, 3, 100),
    { e: 'colors', d: [[T0, { EMA: '#ff0000' }]] },
    { e: 'drawings', d: [line(1, 'create', 5), line(2, 'create', 6)] },
    { e: 'drawings', d: [line(1, 'update', 7), line(2, 'delete')] },
    { e: 'trades', d: [{ entryBar: 0, exitBar: 1 }] },
    { e: 'openTrades', d: [{ entryBar: 2, exitBar: -1 }] },
    { e: 'live' },
  ]) feed.script(a, event);
  feed.base({ e: 'tick', ran: false, d: [T0 + 3 * MINUTE, 1, 2, 0, 1.5, 3] });

  feed.setScripts(['b', 'a']);
  const b = feed.addRun('b');
  feed.script(b, start());
  feed.script(b, { e: 'live' });
  const of = (e) => JSON.parse(JSON.stringify(out.filter((event) => event.e === e)));
  assert.deepEqual([...out[0].scripts], ['b', 'a']);
  assert.deepEqual(of('drawings').flatMap((event) => event.d).map((rec) => [rec.op, rec.s.y1]), [['update', 7]]);
  assert.equal(of('trades').length, 1);
  assert.equal(of('openTrades').at(-1).d.length, 1);
  assert.deepEqual(of('colors')[0].d, [[T0, { 'a: EMA': '#ff0000' }]]);
  assert.equal(of('tick').at(-1).d[4], 1.5);
});

test('a chart of very many bars does not keep them for a change of its scripts', () => {
  const { ChartFeed, MAX_KEPT_BARS } = load({}, {});
  let drawn = 0;
  const feed = new ChartFeed({ emit: (event) => { if (event.e === 'bars') drawn += event.d.length; } });
  feed.setScripts([]);
  feed.base(start());
  feed.base(bars(0, MAX_KEPT_BARS));
  feed.base({ e: 'live' });
  assert.equal(feed.canChange(), true);
  feed.base(bars(MAX_KEPT_BARS, MAX_KEPT_BARS + 1));
  assert.equal(feed.canChange(), false);
  feed.base(bars(MAX_KEPT_BARS + 1, MAX_KEPT_BARS + 2));
  assert.equal(drawn, MAX_KEPT_BARS + 2);
});
