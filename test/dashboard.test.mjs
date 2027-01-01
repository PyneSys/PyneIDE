import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundled = await build({
  stdin: {
    contents: [
      "export * from './src/dashboard/model';",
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

test('a chart is linked to the others unless the file says otherwise', () => {
  const d = m.parseDashboard('[charts.a]\nprovider = "p"\n[charts.b]\nprovider = "p"\nlinked = false\n' +
    '[charts.c]\nprovider = "p"\nlinked = true\n');
  assert.deepEqual(plain([d.charts.a.linked, d.charts.b.linked, d.charts.c.linked]), [null, false, null]);
  const text = m.serializeDashboard(d);
  assert.equal(text.match(/linked/g).length, 1);
  assert.equal(m.parseDashboard(text).charts.b.linked, false);
  assert.throws(() => m.parseDashboard('[charts.a]\nprovider = "p"\nlinked = "no"'), /charts\.a\.linked must be true or false/);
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

test('a script entry keeps its style, whatever its plots and colors are called', () => {
  const style = {
    precision: 2,
    statusLine: false,
    plots: {
      'Fast MA "x"': { visible: false, colors: { '#2962FFFF': '#FF6D00FF', 'text:#FFFFFFFF': '#00000080' } },
      Level: { price: 50.5, linewidth: 2, linestyle: 'dashed' },
    },
  };
  const d = m.parseDashboard(FILE);
  d.charts.btc_1.scripts[0].style = style;
  const again = m.parseDashboard(m.serializeDashboard(d));
  assert.deepEqual(plain(again.charts.btc_1.scripts[0].style), style);
  assert.equal(again.charts.btc_1.scripts[1].style, undefined);
  again.charts.btc_1.scripts[0].style = {};
  assert.doesNotMatch(m.serializeDashboard(again), /style/);
});

test('a style that is not made of tables is refused with its place', () => {
  const file = (style) => FILE.replace('inputs = { length = 9 }', `style = ${style}`);
  assert.throws(() => m.parseDashboard(file('"red"')), /scripts.*\.style must be a table/);
  assert.throws(() => m.parseDashboard(file('{ plots = { EMA = 1 } }')), /\.style\.plots\.EMA must be a table/);
  assert.throws(() => m.parseDashboard(file('{ plots = { EMA = { colors = "red" } } }')), /EMA\.colors must be a table/);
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

test('chart keys and script ids are derived and kept unique', () => {
  assert.equal(m.chartKeyFor('ccxt:BINANCE:BTC/USDT@1', []), 'btc_usdt_1');
  assert.equal(m.chartKeyFor('ccxt:BYBIT:BTC/USDT:USDT@60', []), 'btc_usdt_usdt_60');
  assert.equal(m.chartKeyFor('capitalcom:EURUSD@1D', ['eurusd_1d']), 'eurusd_1d-2');
  assert.equal(m.scriptIdFor('scripts/ema.py', ['ema', 'ema-2']), 'ema-3');
  assert.equal(m.scriptIdFor('scripts/My Script.pine', []), 'my_script');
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

test('a chart runs at most four indicators and one strategy', () => {
  assert.equal(m.scriptLimitReason(['indicator', 'indicator', 'indicator'], 'indicator'), undefined);
  assert.match(m.scriptLimitReason(['indicator', 'indicator', 'indicator', 'indicator'], 'indicator'), /4 indicators/);
  assert.equal(m.scriptLimitReason(['indicator'], 'strategy'), undefined);
  assert.match(m.scriptLimitReason(['strategy'], 'strategy'), /1 strategy/);
});
