import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundled = await build({
  stdin: {
    contents: [
      "export * from './src/dashboard/model';",
      "export { ChartComposer, SLOT_WAIT_MS, TICK_COALESCE_MS } from './src/dashboard/composer';",
      "export { chartHtml } from '@pynesys/pyne-ui/chart';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
// The bundle runs in its own realm: compare its arrays and objects as copies
const module = { exports: {} };
vm.runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, structuredClone });
const m = module.exports;
const plain = (v) => JSON.parse(JSON.stringify(v));

const FILE = `name = "BTC"

[layout]
split = "horizontal"
sizes = [0.6, 0.4]
children = ["btc_1", { split = "vertical", sizes = [1, 1], children = ["eth_5", "btc_60"] }]

[charts.btc_1]
provider = "ccxt:BINANCE:BTC/USDT@1"

[[charts.btc_1.scripts]]
id = "ema_fast"
path = "scripts/ema.py"
inputs = { length = 9 }

[[charts.btc_1.scripts]]
id = "ema_slow"
path = "scripts/ema.py"
inputs = { length = 21 }

[charts.eth_5]
provider = "ccxt:BINANCE:ETH/USDT@5"
history = -300

[charts.btc_60]
provider = "ccxt:BINANCE:BTC/USDT@60"
history = "2026-11-01"
`;

test('a dashboard file parses into charts, scripts and a layout', () => {
  const d = m.parseDashboard(FILE);
  assert.equal(d.name, 'BTC');
  assert.deepEqual(plain(d.layout), {
    split: 'horizontal', sizes: [0.6, 0.4],
    children: ['btc_1', { split: 'vertical', sizes: [0.5, 0.5], children: ['eth_5', 'btc_60'] }],
  });
  assert.equal(d.charts.btc_1.history, '-500');
  assert.equal(d.charts.eth_5.history, '-300');
  assert.equal(d.charts.btc_60.history, '2026-11-01');
  assert.deepEqual(plain(d.charts.btc_1.scripts), [
    { id: 'ema_fast', path: 'scripts/ema.py', inputs: { length: 9 } },
    { id: 'ema_slow', path: 'scripts/ema.py', inputs: { length: 21 } },
  ]);
});

test('serializing and parsing again keeps the dashboard', () => {
  const d = m.parseDashboard(FILE);
  const again = m.parseDashboard(m.serializeDashboard(d));
  assert.deepEqual(plain(again), plain(d));
});

test('a chart keeps its drawings: bar times and prices, style and Fibonacci levels', () => {
  const file = `[charts.a]
provider = "ccxt:BINANCE:BTC/USDT@60"

[[charts.a.drawings]]
tool = "segment"
timeframe = "60"
color = "#F23645"
width = 2
dash = "dotted"
points = [ [ 2026-11-24T10:00:00.000Z, 97000.5 ], [ 2026-11-24T12:00:00.000Z, 98250 ] ]

[[charts.a.drawings]]
tool = "fibRetracement"
points = [ [ 2026-11-24T10:00:00Z, 1 ], [ 2026-11-24T11:00:00Z, 2 ] ]

[[charts.a.drawings.levels]]
value = 0.618
color = "#089981"
`;
  const d = m.parseDashboard(file);
  assert.deepEqual(plain(d.charts.a.drawings), [
    {
      tool: 'segment', timeframe: '60',
      points: [{ timestamp: Date.UTC(2026, 10, 24, 10), value: 97000.5 }, { timestamp: Date.UTC(2026, 10, 24, 12), value: 98250 }],
      style: { color: '#F23645', width: 2, dash: 'dotted' },
    },
    {
      tool: 'fibRetracement',
      points: [{ timestamp: Date.UTC(2026, 10, 24, 10), value: 1 }, { timestamp: Date.UTC(2026, 10, 24, 11), value: 2 }],
      style: { color: '#2962FF', width: 1, dash: 'solid' },
      levels: [{ value: 0.618, color: '#089981', visible: true }],
    },
  ]);
  const text = m.serializeDashboard(d);
  assert.match(text, /points = \[ \[ 2026-11-24T10:00:00\.000Z, 97000\.5 \]/);
  assert.deepEqual(plain(m.parseDashboard(text)), plain(d));
  // A point the chart has no bar time for is left out, and so is a drawing left without points
  d.charts.a.drawings[0].points = [{ dataIndex: 3, value: 1 }];
  assert.equal(m.parseDashboard(m.serializeDashboard(d)).charts.a.drawings.length, 1);
  assert.throws(
    () => m.parseDashboard('[charts.a]\nprovider = "p"\n[[charts.a.drawings]]\ntool = "segment"\npoints = [[1, 2]]'),
    /charts\.a\.drawings\[0\]\.points\[0\] must be \[time, price\]/);
  assert.throws(
    () => m.parseDashboard('[charts.a]\nprovider = "p"\n[[charts.a.drawings]]\ntool = "segment"\n' +
      'color = "red"\npoints = [[2026-11-24T10:00:00Z, 2]]'),
    /charts\.a\.drawings\[0\]\.color must be #RRGGBB/);
});

test('malformed dashboards are refused with the place of the error', () => {
  assert.throws(() => m.parseDashboard('charts = 1'), /charts must be a table/);
  assert.throws(() => m.parseDashboard('[charts.a]\nhistory = "-5"'), /charts\.a\.provider/);
  assert.throws(() => m.parseDashboard('[charts."a b"]\nprovider = "p"'), /chart key/);
  assert.throws(
    () => m.parseDashboard('[charts.a]\nprovider = "p"\n[[charts.a.scripts]]\nid = "x"\npath = "s"\n' +
      '[[charts.a.scripts]]\nid = "x"\npath = "t"'),
    /used twice/);
  assert.throws(() => m.parseDashboard('name = ['), m.DashboardFormatError);
});

test('the layout is repaired to hold every chart exactly once', () => {
  const d = m.parseDashboard(`
[layout]
split = "vertical"
children = ["a", "gone", "a"]
[charts.a]
provider = "p"
[charts.b]
provider = "q"
`);
  assert.deepEqual(plain(d.layout), { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'b'] });
  assert.equal(m.parseDashboard('[charts.a]\nprovider = "p"').layout, 'a');
});

const WINDOWS_FILE = `
[layout]
split = "horizontal"
children = ["a", "b"]

[windows.second]
title = "Majors"

[windows.second.layout]
split = "vertical"
sizes = [0.7, 0.3]
children = ["c", "d"]

[windows.third.layout]
split = "horizontal"
children = ["e"]

[charts.a]
provider = "p:X:A@1"
[charts.b]
provider = "p:X:B@1"
[charts.c]
provider = "p:X:C@1"
[charts.d]
provider = "p:X:D@1"
[charts.e]
provider = "p:X:E@1"
`;

test('a dashboard keeps further windows, each with its own layout and title', () => {
  const d = m.parseDashboard(WINDOWS_FILE);
  assert.deepEqual(plain(d.layout), { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'b'] });
  assert.deepEqual(Object.keys(d.windows), ['second', 'third']);
  assert.equal(d.windows.second.title, 'Majors');
  assert.deepEqual(plain(d.windows.second.layout), { split: 'vertical', sizes: [0.7, 0.3], children: ['c', 'd'] });
  assert.equal(d.windows.third.title, undefined);
  assert.equal(d.windows.third.layout, 'e');
  assert.equal(m.windowOf(d, 'a'), undefined);
  assert.equal(m.windowOf(d, 'd'), 'second');
  assert.equal(m.windowOf(d, 'e'), 'third');
  const text = m.serializeDashboard(d);
  assert.match(text, /\[windows\.second\]\ntitle = "Majors"/);
  assert.deepEqual(plain(m.parseDashboard(text)), plain(d));
  // A dashboard without windows writes none
  assert.doesNotMatch(m.serializeDashboard(m.parseDashboard('[charts.a]\nprovider = "p"')), /windows/);
});

test('every chart is in exactly one window, and a window without charts is dropped', () => {
  const d = m.parseDashboard(`
[layout]
split = "horizontal"
children = ["a"]
[windows.w1.layout]
split = "horizontal"
children = ["a", "b", "gone"]
[windows.w2.layout]
split = "horizontal"
children = ["b"]
[windows.w3]
title = "Empty"
[charts.a]
provider = "p"
[charts.b]
provider = "q"
[charts.c]
provider = "r"
`);
  // a stays in the dashboard's own layout, b in the first window that places it,
  // c (placed nowhere) joins the dashboard's own layout
  assert.deepEqual(plain(d.layout), { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'c'] });
  assert.deepEqual(Object.keys(d.windows), ['w1']);
  assert.equal(d.windows.w1.layout, 'b');
  assert.throws(() => m.parseDashboard('[windows."a b".layout]\nchildren = ["x"]\nsplit = "horizontal"'),
    /window key may hold/);
  assert.throws(() => m.parseDashboard('windows = 1'), /windows must be a table/);
  assert.throws(() => m.parseDashboard('[windows.w]\ntitle = 3'), /windows\.w\.title/);
});

test('a chart opens a new window, or joins one; an emptied window goes', () => {
  const d = m.parseDashboard(WINDOWS_FILE);
  // A window key the dashboard does not have is a new window
  const key = m.uniqueKey('window', Object.keys(d.windows));
  assert.equal(key, 'window');
  let next = { ...d, charts: { ...d.charts, f: { provider: 'p:X:F@1', history: '-500', scripts: [] } } };
  next = m.withLayout(next, key, m.insertBeside(m.layoutOf(next, key), undefined, 'f', 'horizontal'));
  assert.deepEqual(plain(next.windows.window), { layout: 'f' });
  assert.equal(m.windowOf(next, 'f'), 'window');
  // An existing window takes the chart at its right edge
  next = m.withLayout(next, 'third', m.insertBeside(m.layoutOf(next, 'third'), undefined, 'g', 'horizontal'));
  assert.deepEqual(plain(next.windows.third.layout), { split: 'horizontal', sizes: [0.5, 0.5], children: ['e', 'g'] });
  // The result survives the file (g, which has no chart, is left out)
  const again = m.parseDashboard(m.serializeDashboard(next));
  assert.equal(again.windows.window.layout, 'f');
  assert.equal(again.windows.third.layout, 'e');
  // A window without a layout is no window
  assert.deepEqual(Object.keys(m.withLayout(again, 'window', undefined).windows), ['second', 'third']);
});

test('removing a window removes its charts with it', () => {
  const d = m.parseDashboard(WINDOWS_FILE);
  const next = m.removeWindow(d, 'second');
  assert.deepEqual(Object.keys(next.windows), ['third']);
  assert.deepEqual(Object.keys(next.charts), ['a', 'b', 'e']);
  assert.deepEqual(plain(m.parseDashboard(m.serializeDashboard(next))), plain(next));
  assert.equal(m.removeWindow(d, 'nope'), d);
});

test('removing the last chart of a window removes the window', () => {
  const d = m.parseDashboard(WINDOWS_FILE);
  let next = m.removeChart(d, 'e');
  assert.equal(next.charts.e, undefined);
  assert.equal(next.windows.third, undefined);
  next = m.removeChart(next, 'c');
  assert.equal(next.windows.second.layout, 'd');
  next = m.removeChart(next, 'a');
  assert.equal(next.layout, 'b');
  assert.deepEqual(plain(m.withLayout(next, 'second', undefined).windows), {});
});

test('a chart goes beside another, splitting its cell', () => {
  let layout = m.insertBeside(undefined, undefined, 'a', 'horizontal');
  assert.equal(layout, 'a');
  layout = m.insertBeside(layout, 'a', 'b', 'horizontal');
  assert.deepEqual(plain(layout), { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'b'] });
  // Same direction: a sibling in the same split, the target's share halved
  layout = m.insertBeside(layout, 'a', 'c', 'horizontal');
  assert.deepEqual(plain(layout), { split: 'horizontal', sizes: [0.25, 0.25, 0.5], children: ['a', 'c', 'b'] });
  // Other direction: the cell becomes a split
  layout = m.insertBeside(layout, 'b', 'd', 'vertical');
  assert.deepEqual(plain(layout), {
    split: 'horizontal', sizes: [0.25, 0.25, 0.5],
    children: ['a', 'c', { split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'd'] }],
  });
});

test('removing a chart gives its space to the neighbours and collapses splits', () => {
  const layout = {
    split: 'horizontal', sizes: [0.5, 0.5],
    children: ['a', { split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'c'] }],
  };
  assert.deepEqual(plain(m.removeFromLayout(layout, 'b')),
    { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'c'] });
  assert.deepEqual(plain(m.removeFromLayout(m.removeFromLayout(layout, 'b'), 'a')), 'c');
  assert.equal(m.removeFromLayout('a', 'a'), undefined);
  // A nested split of the same direction merges into its parent
  const nested = {
    split: 'horizontal', sizes: [0.5, 0.5],
    children: ['a', { split: 'vertical', sizes: [0.5, 0.5],
      children: ['b', { split: 'horizontal', sizes: [0.5, 0.5], children: ['c', 'd'] }] }],
  };
  assert.deepEqual(plain(m.removeFromLayout(nested, 'b')),
    { split: 'horizontal', sizes: [0.5, 0.25, 0.25], children: ['a', 'c', 'd'] });
});

test('a chart goes before another, or before the whole layout', () => {
  assert.deepEqual(plain(m.insertBeside('a', 'a', 'b', 'vertical', true)),
    { split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'a'] });
  const row = { split: 'horizontal', sizes: [0.5, 0.5], children: ['a', 'b'] };
  assert.deepEqual(plain(m.insertBeside(row, 'b', 'c', 'horizontal', true)),
    { split: 'horizontal', sizes: [0.5, 0.25, 0.25], children: ['a', 'c', 'b'] });
  assert.deepEqual(plain(m.insertBeside(row, undefined, 'c', 'horizontal', true)),
    { split: 'horizontal', sizes: [1 / 3, 1 / 3, 1 / 3], children: ['c', 'a', 'b'] });
  assert.deepEqual(plain(m.insertBeside(row, undefined, 'c', 'vertical', true)),
    { split: 'vertical', sizes: [0.5, 0.5], children: ['c', row] });
});

test('a chart moves beside another chart or an edge of the dashboard, or trades places', () => {
  const layout = {
    split: 'horizontal', sizes: [0.6, 0.4],
    children: ['a', { split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'c'] }],
  };
  // Its old cell's space goes to the neighbours, it halves the target's cell
  assert.deepEqual(plain(m.moveInLayout(layout, 'a', 'c', 'bottom')),
    { split: 'vertical', sizes: [0.5, 0.25, 0.25], children: ['b', 'c', 'a'] });
  assert.deepEqual(plain(m.moveInLayout(layout, 'b', 'a', 'top')), {
    split: 'horizontal', sizes: [0.6, 0.4],
    children: [{ split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'a'] }, 'c'],
  });
  // No target: an edge of the whole dashboard
  const edge = m.moveInLayout(layout, 'c', undefined, 'left');
  assert.deepEqual(plain({ ...edge, sizes: edge.sizes.map((s) => Math.round(s * 1000) / 1000) }),
    { split: 'horizontal', sizes: [0.333, 0.4, 0.267], children: ['c', 'a', 'b'] });
  // A swap keeps every size
  assert.deepEqual(plain(m.moveInLayout(layout, 'a', 'b', 'swap')), {
    split: 'horizontal', sizes: [0.6, 0.4],
    children: ['b', { split: 'vertical', sizes: [0.5, 0.5], children: ['a', 'c'] }],
  });
  // Onto itself, onto a chart the layout lacks, or a swap without a target: no change
  assert.equal(m.moveInLayout(layout, 'a', 'a', 'left'), layout);
  assert.equal(m.moveInLayout(layout, 'a', 'gone', 'left'), layout);
  assert.equal(m.moveInLayout(layout, 'a', undefined, 'swap'), layout);
  assert.equal(m.moveInLayout('a', 'a', undefined, 'left'), 'a');
});

test('a split is resized by its path, keeping every cell visible', () => {
  const layout = {
    split: 'horizontal', sizes: [0.5, 0.5],
    children: ['a', { split: 'vertical', sizes: [0.5, 0.5], children: ['b', 'c'] }],
  };
  const resized = m.resizeSplit(layout, [1], [0.99, 0.01]);
  assert.deepEqual(plain(resized.children[1].sizes.map((s) => Math.round(s * 1000) / 1000)), [0.908, 0.092]);
  assert.deepEqual(plain(m.resizeSplit(layout, [], [3, 1]).sizes), [0.75, 0.25]);
  assert.deepEqual(plain(m.resizeSplit(layout, [], [1])), plain(layout));
});

test('chart keys and script ids are derived and kept unique', () => {
  assert.equal(m.chartKeyFor('ccxt:BINANCE:BTC/USDT@1', []), 'btc_usdt_1');
  assert.equal(m.chartKeyFor('ccxt:BYBIT:BTC/USDT:USDT@60', []), 'btc_usdt_usdt_60');
  assert.equal(m.chartKeyFor('capitalcom:EURUSD@1D', ['eurusd_1d']), 'eurusd_1d-2');
  assert.equal(m.scriptIdFor('scripts/ema.py', ['ema', 'ema-2']), 'ema-3');
  assert.equal(m.scriptIdFor('scripts/My Script.pine', []), 'my_script');
});

test('a chart runs at most four indicators and one strategy', () => {
  assert.equal(m.scriptLimitReason(['indicator', 'indicator', 'indicator'], 'indicator'), undefined);
  assert.match(m.scriptLimitReason(['indicator', 'indicator', 'indicator', 'indicator'], 'indicator'), /4 indicators/);
  assert.equal(m.scriptLimitReason(['indicator'], 'strategy'), undefined);
  assert.match(m.scriptLimitReason(['strategy'], 'strategy'), /1 strategy/);
});

const MIN = 60_000;
const SLOT_WAIT = m.SLOT_WAIT_MS;
const TICK = m.TICK_COALESCE_MS;
const START = (over = {}) => ({
  e: 'start', script: '', scriptType: 'indicator', overlay: false, syminfo: {}, data: 'p@1',
  range: { from: 0, to: 0, bars: 0 }, live: { provider: 'p@1', historyTrades: false },
  outputs: { plot: '', strat: null, trades: null }, ...over,
});
const row = (t, close, plots = null, ...rest) => [t, close, close, close, close, 1, plots, ...rest];

function composer(ids) {
  const out = [];
  const timers = [];
  const c = new m.ChartComposer(ids.map((id) => ({ id })), {
    emit: (ev) => out.push(plain(ev)),
    schedule: (callback, ms) => timers.push({ callback, ms }),
  });
  // Runs the timers of at most `ms`, in order, and the ones they schedule
  const fire = (ms) => {
    for (let i = 0; i < timers.length;) {
      if (timers[i].ms <= ms) timers.splice(i, 1)[0].callback();
      else i++;
    }
  };
  return { c, out, fire };
}

test('the composer holds the history until every process is live, then merges it', () => {
  const { c, out } = composer(['fast', 'slow']);
  c.base(START({ dataOnly: true }));
  c.base({ e: 'bars', d: [row(0, 1), row(MIN, 2)] });
  c.base({ e: 'feedStatus', state: 'live', attempt: 0, offlineSeconds: null, error: null });
  c.base({ e: 'live' });
  c.slot('fast', START({ script: '/w/scripts/ema.py', overlay: true }));
  c.slot('fast', { e: 'plotKeys', keys: ['EMA'] });
  c.slot('fast', { e: 'plotMeta', metas: [{ id: 'EMA', kind: 'plot', title: 'EMA' }] });
  c.slot('fast', { e: 'bars', d: [row(0, 1, [10]), row(MIN, 2, [11])] });
  c.slot('fast', { e: 'live' });
  assert.equal(out.length, 0, 'nothing before the last process is live');
  c.slot('slow', START({ scriptType: 'strategy', initialCapital: 1000 }));
  c.slot('slow', { e: 'plotKeys', keys: ['EMA'] });
  c.slot('slow', { e: 'bars', d: [row(0, 1, [20], 1000, null), row(MIN, 2, [21], 1001, null)] });
  c.slot('slow', { e: 'live' });

  assert.deepEqual(out.map((ev) => ev.e),
    ['start', 'plotKeys', 'plotMeta', 'plotKeys', 'bars', 'live', 'feedStatus']);
  const start = out[0];
  assert.equal(start.scriptType, 'strategy');
  assert.equal(start.initialCapital, 1000);
  assert.equal(start.dataOnly, undefined);
  assert.equal(start.overlay, false);
  assert.equal(start.scriptTitle, 'fast, slow');
  assert.deepEqual(out[3].keys, ['fast: EMA', 'slow: EMA']);
  assert.deepEqual(out[2].metas, [{ id: 'fast: EMA', kind: 'plot', title: 'fast: EMA', force_overlay: true }]);
  assert.deepEqual(out[4].d, [row(0, 1, [10, 20], 1000, null), row(MIN, 2, [11, 21], 1001, null)]);
});

test('a chart without scripts is the base stream, marked data only', () => {
  const { c, out } = composer([]);
  c.base(START({ dataOnly: true }));
  c.base({ e: 'bars', d: [row(0, 1)] });
  c.base({ e: 'live' });
  assert.equal(out[0].dataOnly, true);
  assert.deepEqual(out[1], { e: 'bars', d: [row(0, 1, [])] });
});

function liveComposer(ids = ['a']) {
  const { c, out, fire } = composer(ids);
  c.base(START());
  c.base({ e: 'bars', d: [row(0, 1)] });
  c.base({ e: 'live' });
  for (const id of ids) {
    c.slot(id, START());
    c.slot(id, { e: 'plotKeys', keys: ['x'] });
    c.slot(id, { e: 'bars', d: [row(0, 1, [5])] });
    c.slot(id, { e: 'live' });
  }
  out.length = 0;
  return { c, out, fire };
}

test('live, a slot value waits for its bar and replaces it when it comes late', () => {
  const { c, out, fire } = liveComposer();
  // The slot closed the bar first: it goes out with the base's close
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6])] });
  assert.equal(out.length, 0);
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  assert.deepEqual(out.pop(), { e: 'bars', d: [row(MIN, 2, [6])] });
  // The base closed the bar first: it waits for the slot's value
  c.base({ e: 'bars', d: [row(2 * MIN, 3)] });
  assert.equal(out.length, 0);
  c.slot('a', { e: 'bars', d: [row(2 * MIN, 3, [7])] });
  assert.deepEqual(out.pop(), { e: 'bars', d: [row(2 * MIN, 3, [7])] });
  // A value later than the wait replaces the last merged bar
  c.base({ e: 'bars', d: [row(3 * MIN, 4)] });
  fire(SLOT_WAIT);
  assert.deepEqual(out.pop(), { e: 'bars', d: [row(3 * MIN, 4, [null])] });
  c.slot('a', { e: 'bars', d: [row(3 * MIN, 4, [8])] });
  assert.deepEqual(out.pop(), { e: 'bars', d: [row(3 * MIN, 4, [8])] });
  // A value of an older bar is dropped
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [99])] });
  assert.equal(out.length, 0);
});

test('live, a closed bar is held until every running slot sent it', () => {
  const { c, out } = liveComposer(['a', 'b']);
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6])] });
  assert.equal(out.length, 0, 'b has not sent the bar yet');
  c.slot('b', { e: 'bars', d: [row(MIN, 2, [7])] });
  assert.deepEqual(out, [{ e: 'bars', d: [row(MIN, 2, [6, 7])] }]);
});

test('held bars go out in order when their wait is over; a value after that is dropped', () => {
  const { c, out, fire } = liveComposer(['a', 'b']);
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  c.base({ e: 'bars', d: [row(2 * MIN, 3)] });
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6]), row(2 * MIN, 3, [7])] });
  fire(TICK);
  assert.equal(out.length, 0, 'b has not sent the bars yet');
  fire(SLOT_WAIT);
  assert.deepEqual(out, [
    { e: 'bars', d: [row(MIN, 2, [6, null])] },
    { e: 'bars', d: [row(2 * MIN, 3, [7, null])] },
  ]);
  out.length = 0;
  // A value of a bar a later one followed is lost; one of the last bar replaces it
  c.slot('b', { e: 'bars', d: [row(MIN, 2, [8])] });
  assert.equal(out.length, 0);
  c.slot('b', { e: 'bars', d: [row(2 * MIN, 3, [9])] });
  assert.deepEqual(out, [{ e: 'bars', d: [row(2 * MIN, 3, [7, 9])] }]);
});

test('a slot that ends releases the bars held for it', () => {
  const { c, out } = liveComposer(['a', 'b']);
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6])] });
  assert.equal(out.length, 0);
  c.slot('b', { e: 'end', bars: 0, cancelled: false });
  assert.deepEqual(out, [{ e: 'bars', d: [row(MIN, 2, [6, null])] }]);
  out.length = 0;
  // Later bars wait only for the running slots
  c.base({ e: 'bars', d: [row(2 * MIN, 3)] });
  assert.equal(out.length, 0);
  c.slot('a', { e: 'bars', d: [row(2 * MIN, 3, [7])] });
  assert.deepEqual(out, [{ e: 'bars', d: [row(2 * MIN, 3, [7, null])] }]);
});

test('ticks of later bars wait while a closed bar is held', () => {
  const { c, out, fire } = liveComposer();
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  c.base({ e: 'tick', ran: true, d: row(2 * MIN, 3, []) });
  fire(TICK);
  assert.equal(out.length, 0, 'no tick while the closed bar is held');
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6])] });
  assert.deepEqual(out.map((ev) => ev.e), ['bars']);
  fire(TICK);
  assert.deepEqual(out.map((ev) => ev.e), ['bars', 'tick']);
  assert.deepEqual(out[1], { e: 'tick', ran: false, d: row(2 * MIN, 3, [null]) });
});

test('colors and drawings wait for their bar; drawing ids are unique per slot', () => {
  const { c, out } = liveComposer();
  c.slot('a', { e: 'colors', d: [[MIN, { x: '#ff0000ff' }]] });
  c.slot('a', { e: 'drawings', d: [{ i: 1, op: 'create', obj: 'label', id: 3, s: { id: 3, x: 1, y: 2 } }] });
  assert.equal(out.length, 0);
  c.base({ e: 'bars', d: [row(MIN, 2)] });
  assert.equal(out.length, 0, 'the closed bar waits for the slot');
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6])] });
  assert.deepEqual(out.map((ev) => ev.e), ['bars', 'colors', 'drawings']);
  assert.deepEqual(out[1].d, [[MIN, { 'a: x': '#ff0000ff' }]]);
  assert.deepEqual(out[2].d, [{ i: 1, op: 'create', obj: 'label', id: 24, s: { id: 24, x: 1, y: 2 } }]);
});

test('a slot whose history started a bar later is moved onto the base bar indexes', () => {
  const { c, out } = composer(['a']);
  c.base(START());
  c.base({ e: 'bars', d: [row(0, 1), row(MIN, 2), row(2 * MIN, 3)] });
  c.base({ e: 'live' });
  c.slot('a', START({ scriptType: 'strategy' }));
  c.slot('a', { e: 'plotKeys', keys: ['x'] });
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [6]), row(2 * MIN, 3, [7])] });
  c.slot('a', { e: 'drawings', d: [{ i: 1, op: 'create', obj: 'line', id: 0,
    s: { x1: 0, x2: 1, xloc: 'bar_index' } }] });
  c.slot('a', { e: 'trades', d: [{ entryBar: 0, exitBar: 1 }] });
  c.slot('a', { e: 'openTrades', d: [{ entryBar: 1, exitBar: -1 }] });
  c.slot('a', { e: 'live' });
  const bars = out.find((ev) => ev.e === 'bars');
  assert.deepEqual(bars.d.map((r) => r[6]), [[null], [6], [7]]);
  const drawing = out.find((ev) => ev.e === 'drawings').d[0];
  assert.deepEqual([drawing.i, drawing.s.x1, drawing.s.x2], [2, 1, 2]);
  assert.deepEqual(out.find((ev) => ev.e === 'trades').d, [{ entryBar: 1, exitBar: 2 }]);
  assert.deepEqual(out.find((ev) => ev.e === 'openTrades').d, [{ entryBar: 2, exitBar: -1 }]);
});

test('a tick merges the base candle with the slots ticks of the same bar', () => {
  const { c, out, fire } = liveComposer();
  c.slot('a', { e: 'tick', ran: true, d: row(MIN, 2, [8]), colors: { x: '#00ff00ff' }, drawings: [] });
  fire(TICK);
  assert.equal(out.length, 0, 'no tick before the base has one');
  c.base({ e: 'tick', ran: true, d: row(MIN, 2.5, []) });
  fire(TICK);
  assert.deepEqual(out.pop(), {
    e: 'tick', ran: true, d: row(MIN, 2.5, [8]), colors: { 'a: x': '#00ff00ff' }, drawings: [],
  });
  // The bar's close ends its ticks
  c.base({ e: 'bars', d: [row(MIN, 2.6)] });
  c.slot('a', { e: 'bars', d: [row(MIN, 2, [9])] });
  c.slot('a', { e: 'tick', ran: true, d: row(MIN, 2, [9]) });
  fire(TICK);
  assert.equal(out.filter((ev) => ev.e === 'tick').length, 0);
});

test('the ticks of a still forming last history bar go out until its live close', () => {
  const { c, out, fire } = liveComposer();
  // The history's last bar (time 0) is the downloaded partial bar: the feed goes on forming it
  c.slot('a', { e: 'tick', ran: true, d: row(0, 1.5, [7]), colors: {},
    drawings: [{ i: 0, op: 'update', obj: 'table', id: 1, s: { id: 1, cells: [] } }] });
  c.base({ e: 'tick', ran: true, d: row(0, 1.5, []) });
  fire(TICK);
  assert.deepEqual(out.pop(), {
    e: 'tick', ran: true, d: row(0, 1.5, [7]), colors: {},
    drawings: [{ i: 0, op: 'update', obj: 'table', id: 8, s: { id: 8, cells: [] } }],
  });
  // Its live close ends them: a slot's late tick of the same bar is dropped
  c.base({ e: 'bars', d: [row(0, 1.6)] });
  c.slot('a', { e: 'bars', d: [row(0, 1.6, [8])] });
  c.slot('a', { e: 'tick', ran: true, d: row(0, 1.6, [8]) });
  c.base({ e: 'tick', ran: true, d: row(0, 1.6, []) });
  fire(TICK);
  assert.equal(out.filter((ev) => ev.e === 'tick').length, 0);
});

test('a live close while a slot is loading ends the ticks of its bar', () => {
  const { c, out, fire } = composer(['a']);
  c.base(START());
  c.base({ e: 'bars', d: [row(0, 1)] });
  c.base({ e: 'live' });
  // The base forms and closes the history's partial bar before the slot is live
  c.base({ e: 'tick', ran: true, d: row(0, 1.5, []) });
  c.base({ e: 'bars', d: [row(0, 1.6)] });
  c.slot('a', START());
  c.slot('a', { e: 'plotKeys', keys: ['x'] });
  c.slot('a', { e: 'bars', d: [row(0, 1.6, [5])] });
  c.slot('a', { e: 'live' });
  fire(TICK);
  assert.deepEqual(out.filter((ev) => ev.e === 'bars').at(-1).d, [row(0, 1.6, [5])]);
  assert.equal(out.filter((ev) => ev.e === 'tick').length, 0);
});

test('a slot that fails while loading is left out, the chart still goes live', () => {
  const { c, out } = composer(['a', 'b']);
  c.base(START());
  c.base({ e: 'bars', d: [row(0, 1)] });
  c.base({ e: 'live' });
  c.slot('a', { e: 'error', message: 'boom', kind: 'X', traceback: '' });
  c.slot('b', START());
  c.slot('b', { e: 'plotKeys', keys: ['y'] });
  c.slot('b', { e: 'bars', d: [row(0, 1, [3])] });
  c.slot('b', { e: 'live' });
  assert.equal(out[0].scriptTitle, 'b');
  assert.deepEqual(out.find((ev) => ev.e === 'bars').d, [row(0, 1, [3])]);
  assert.equal(c.isLive(), true);
});

test('a dashboard chart carries the cell controls on its toolbar, a chart tab its output files', () => {
  const ids = (html) => new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const cell = ids(m.chartHtml({ cspSource: 'x', scripts: [], embedded: true }));
  const tab = ids(m.chartHtml({ cspSource: 'x', scripts: [] }));
  for (const id of ['tb-move', 'tb-add-script', 'tb-split', 'tb-full-chart', 'tb-remove-chart']) {
    assert.ok(cell.has(id), `${id} in a dashboard cell`);
    assert.ok(!tab.has(id), `${id} not in a chart tab`);
  }
  for (const id of ['tb-csv-plot', 'tb-csv-trades']) {
    assert.ok(tab.has(id), `${id} in a chart tab`);
    assert.ok(!cell.has(id), `${id} not in a dashboard cell`);
  }
});
