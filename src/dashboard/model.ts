/**
 * The live dashboard file (`dashboards/<name>.dashboard.toml` in the workdir): what charts
 * it holds, how they are laid out, and which scripts run on each chart with
 * which inputs. vscode-free, so the parsing and the layout edits are testable
 * on their own.
 *
 * ```toml
 * name = "BTC scalping"
 *
 * [layout]
 * split = "horizontal"
 * sizes = [0.6, 0.4]
 * children = ["btc_1", { split = "vertical", sizes = [0.5, 0.5], children = ["eth_5", "btc_60"] }]
 *
 * [windows.second]
 * title = "Majors"
 *
 * [windows.second.layout]
 * split = "horizontal"
 * sizes = [0.5, 0.5]
 * children = ["sol_5", "xrp_5"]
 *
 * [charts.btc_1]
 * provider = "ccxt:BINANCE:BTC/USDT@1"
 * history = "-500"
 * linked = false
 *
 * [[charts.btc_1.scripts]]
 * id = "ema_fast"
 * path = "scripts/ema.py"
 * inputs = { length = 9 }
 * style = { plots = { EMA = { linewidth = 2, colors = { "#2962FFFF" = "#FF6D00FF" } } } }
 *
 * [[charts.btc_1.drawings]]
 * tool = "segment"
 * timeframe = "1"
 * color = "#2962FF"
 * width = 1
 * dash = "solid"
 * points = [ [ 2026-11-24T10:00:00.000Z, 97000.5 ], [ 2026-11-24T11:30:00.000Z, 98250 ] ]
 * ```
 *
 * A layout leaf is a chart key; a split lays its children side by side
 * (`horizontal`) or one under the other (`vertical`), `sizes` being their
 * shares of the split (they sum to 1).
 *
 * `[layout]` is the dashboard's own tab. Each `windows.<key>` is a further
 * window of the same dashboard, with its own layout and an optional `title`, that
 * the dashboard opens as a separate window (to put on another screen). Every chart
 * is in exactly one layout: a chart no layout places joins the dashboard's own,
 * and a window without charts is no window.
 *
 * The charts move together, in all windows; one with `linked = false` moves on
 * its own.
 *
 * A chart's `drawings` are the user's own: each point is a bar time and a
 * price, and a Fibonacci retracement also lists its `levels`
 * (`{ value, color, visible }`). The chart drops a drawing once its bars have
 * left the chart's history (see `DrawingTools`).
 */
import { parse, stringify } from 'smol-toml';

import {
  insertBeside,
  layoutKeys,
  normalizeSizes,
  pruneLayout,
  removeFromLayout,
  uniqueKey,
  type LayoutNode,
  type ScriptKind,
} from '@pynesys/pyne-ui/dashboard';

import {
  clampDrawingWidth,
  DEFAULT_DRAWING_STYLE,
  type DrawingPoint,
  type DrawingRecord,
  type FibLevel,
  isDrawingColor,
  isDrawingDash,
  type ScriptStyle,
} from '@pynesys/pyne-ui/chart';

export {
  insertBeside,
  layoutKeys,
  MIN_SIZE,
  moveInLayout,
  normalizeSizes,
  removeFromLayout,
  resizeSplit,
  uniqueKey,
  type DropSide,
  type LayoutNode,
  type LayoutSplit,
  type ScriptKind,
  type SplitDirection,
} from '@pynesys/pyne-ui/dashboard';

/** Charts one dashboard may hold. */
export const MAX_CHARTS = 6;
/** Indicator instances one chart may run (one script added twice counts twice). */
const MAX_INDICATORS = 4;
/** Strategy instances one chart may run: two would mix their trade markers. */
const MAX_STRATEGIES = 1;

/** Why another script of this kind cannot join the chart, or undefined when it can. */
export function scriptLimitReason(kinds: ScriptKind[], adding: ScriptKind): string | undefined {
  const count = kinds.filter((k) => k === adding).length;
  if (adding === 'strategy' && count >= MAX_STRATEGIES) {
    return `A chart runs at most ${MAX_STRATEGIES} strategy.`;
  }
  if (adding === 'indicator' && count >= MAX_INDICATORS) {
    return `A chart runs at most ${MAX_INDICATORS} indicators.`;
  }
  return undefined;
}

/** The extension of a dashboard file: TOML inside, but told apart from a
 * script's own `.toml` by its name, wherever the file lives. */
export const DASHBOARD_EXT = '.dashboard.toml';

/** Whether a file name is a dashboard's. */
export function isDashboardFile(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(DASHBOARD_EXT);
}

/** A dashboard's name from its file name: `btc-scalping.dashboard.toml` -> `btc-scalping`. */
export function dashboardStem(fileName: string): string {
  return isDashboardFile(fileName) ? fileName.slice(0, -DASHBOARD_EXT.length) : fileName;
}

/** History of a new chart: the last 500 bars. */
export const DEFAULT_HISTORY = '-500';
export interface DashboardScript {
  /** Unique within its chart: names the output files and the legend group. */
  id: string;
  /** The script, relative to the workdir (`scripts/ema.py`, `scripts/x.pine`). */
  path: string;
  /** Input values by `main()` parameter name, over the script's own
   * declarations; the script's `.toml` plays no part. */
  inputs?: Record<string, unknown>;
  /** Script settings (decorator arguments), over the script's own
   * declarations; the script's `.toml` plays no part. */
  settings?: Record<string, unknown>;
  /** How the chart draws the script's plots, over the script's own style. */
  style?: ScriptStyle;
  /** A strategy also trades on the history (and carries that position live). */
  tradeOnHistory?: boolean;
}

export interface DashboardChart {
  /** A live provider string with its timeframe (`ccxt:BINANCE:BTC/USDT@1`). */
  provider: string;
  /** History start: a date, days, or `-N` bars. */
  history: string;
  scripts: DashboardScript[];
  /** The user's drawings on the chart. */
  drawings?: DrawingRecord[];
  /** False when the chart moves on its own; the others move together. */
  linked?: false;
}

/** A further window of a dashboard. */
export interface DashboardWindow {
  title?: string;
  /** Never undefined in a parsed dashboard: a window without charts is dropped. */
  layout: LayoutNode | undefined;
}

export interface Dashboard {
  name?: string;
  /** The dashboard tab's own layout. */
  layout: LayoutNode | undefined;
  /** The further windows by key, in file order. */
  windows: Record<string, DashboardWindow>;
  charts: Record<string, DashboardChart>;
}

/** A file that does not describe a dashboard. */
export class DashboardFormatError extends Error {}

/** A chart key / script id: a TOML bare key and a file name at once. */
const KEY_RE = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DashboardFormatError(`${where} must be a non-empty string`);
  }
  return value;
}

function optionalTable(value: unknown, where: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new DashboardFormatError(`${where} must be a table`);
  return value;
}

/** A script's style: its tables are checked, the values in them are the chart's to read. */
function parseStyle(raw: Record<string, unknown>, where: string): ScriptStyle {
  for (const [id, plot] of Object.entries(optionalTable(raw.plots, `${where}.plots`) ?? {})) {
    if (!isRecord(plot)) throw new DashboardFormatError(`${where}.plots.${id} must be a table`);
    optionalTable(plot.colors, `${where}.plots.${id}.colors`);
  }
  return raw as ScriptStyle;
}

function parseScript(raw: unknown, where: string): DashboardScript {
  if (!isRecord(raw)) throw new DashboardFormatError(`${where} must be a table`);
  const id = requireString(raw.id, `${where}.id`);
  if (!KEY_RE.test(id)) {
    throw new DashboardFormatError(`${where}.id may hold letters, digits, _ and - only: ${id}`);
  }
  const script: DashboardScript = { id, path: requireString(raw.path, `${where}.path`) };
  const inputs = optionalTable(raw.inputs, `${where}.inputs`);
  if (inputs) script.inputs = inputs;
  const settings = optionalTable(raw.settings, `${where}.settings`);
  if (settings) script.settings = settings;
  const style = optionalTable(raw.style, `${where}.style`);
  if (style) script.style = parseStyle(style, `${where}.style`);
  if (raw.trade_on_history !== undefined) {
    if (typeof raw.trade_on_history !== 'boolean') {
      throw new DashboardFormatError(`${where}.trade_on_history must be true or false`);
    }
    script.tradeOnHistory = raw.trade_on_history;
  }
  return script;
}

function parsePoint(raw: unknown, where: string): DrawingPoint {
  if (!Array.isArray(raw) || raw.length !== 2 || !(raw[0] instanceof Date) ||
    typeof raw[1] !== 'number' || !Number.isFinite(raw[0].getTime()) || !Number.isFinite(raw[1])) {
    throw new DashboardFormatError(`${where} must be [time, price], the time a date-time`);
  }
  return { timestamp: raw[0].getTime(), value: raw[1] };
}

function parseLevel(raw: unknown, where: string): FibLevel {
  if (!isRecord(raw)) throw new DashboardFormatError(`${where} must be a table`);
  if (typeof raw.value !== 'number' || !Number.isFinite(raw.value)) {
    throw new DashboardFormatError(`${where}.value must be a number`);
  }
  if (!isDrawingColor(raw.color)) throw new DashboardFormatError(`${where}.color must be #RRGGBB`);
  if (raw.visible !== undefined && typeof raw.visible !== 'boolean') {
    throw new DashboardFormatError(`${where}.visible must be true or false`);
  }
  return { value: raw.value, color: raw.color, visible: raw.visible ?? true };
}

function parseDrawing(raw: unknown, where: string): DrawingRecord {
  if (!isRecord(raw)) throw new DashboardFormatError(`${where} must be a table`);
  const tool = requireString(raw.tool, `${where}.tool`);
  if (!Array.isArray(raw.points) || raw.points.length === 0) {
    throw new DashboardFormatError(`${where}.points must be a non-empty array`);
  }
  const points = raw.points.map((p, i) => parsePoint(p, `${where}.points[${i}]`));
  const style = { ...DEFAULT_DRAWING_STYLE };
  if (raw.color !== undefined) {
    if (!isDrawingColor(raw.color)) throw new DashboardFormatError(`${where}.color must be #RRGGBB`);
    style.color = raw.color;
  }
  if (raw.width !== undefined) {
    if (typeof raw.width !== 'number' || !Number.isFinite(raw.width)) {
      throw new DashboardFormatError(`${where}.width must be a number`);
    }
    style.width = clampDrawingWidth(raw.width);
  }
  if (raw.dash !== undefined) {
    if (!isDrawingDash(raw.dash)) {
      throw new DashboardFormatError(`${where}.dash must be "solid", "dashed" or "dotted"`);
    }
    style.dash = raw.dash;
  }
  const drawing: DrawingRecord = { tool, points, style };
  if (raw.timeframe !== undefined) drawing.timeframe = requireString(raw.timeframe, `${where}.timeframe`);
  if (raw.levels !== undefined) {
    if (!Array.isArray(raw.levels)) throw new DashboardFormatError(`${where}.levels must be an array`);
    drawing.levels = raw.levels.map((l, i) => parseLevel(l, `${where}.levels[${i}]`));
  }
  return drawing;
}

function parseChart(raw: unknown, key: string): DashboardChart {
  const where = `charts.${key}`;
  if (!isRecord(raw)) throw new DashboardFormatError(`${where} must be a table`);
  const history = raw.history === undefined ? DEFAULT_HISTORY :
    typeof raw.history === 'number' ? String(raw.history) : requireString(raw.history, `${where}.history`);
  const scriptsRaw = raw.scripts ?? [];
  if (!Array.isArray(scriptsRaw)) throw new DashboardFormatError(`${where}.scripts must be an array`);
  const scripts = scriptsRaw.map((s, i) => parseScript(s, `${where}.scripts[${i}]`));
  const ids = new Set<string>();
  for (const s of scripts) {
    if (ids.has(s.id)) throw new DashboardFormatError(`${where}: script id ${s.id} is used twice`);
    ids.add(s.id);
  }
  const chart: DashboardChart = { provider: requireString(raw.provider, `${where}.provider`), history, scripts };
  if (raw.drawings !== undefined) {
    if (!Array.isArray(raw.drawings)) throw new DashboardFormatError(`${where}.drawings must be an array`);
    const drawings = raw.drawings.map((d, i) => parseDrawing(d, `${where}.drawings[${i}]`));
    if (drawings.length) chart.drawings = drawings;
  }
  if (raw.linked !== undefined) {
    if (typeof raw.linked !== 'boolean') throw new DashboardFormatError(`${where}.linked must be true or false`);
    if (!raw.linked) chart.linked = false;
  }
  return chart;
}

function parseLayout(raw: unknown, where: string): LayoutNode {
  if (typeof raw === 'string') return raw;
  if (!isRecord(raw)) throw new DashboardFormatError(`${where} must be a chart key or a split`);
  if (raw.split !== 'horizontal' && raw.split !== 'vertical') {
    throw new DashboardFormatError(`${where}.split must be "horizontal" or "vertical"`);
  }
  if (!Array.isArray(raw.children) || raw.children.length === 0) {
    throw new DashboardFormatError(`${where}.children must be a non-empty array`);
  }
  const children = raw.children.map((c, i) => parseLayout(c, `${where}.children[${i}]`));
  const sizes = Array.isArray(raw.sizes) && raw.sizes.length === children.length &&
    raw.sizes.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
    ? normalizeSizes(raw.sizes as number[])
    : children.map(() => 1 / children.length);
  return { split: raw.split, sizes, children };
}

/** Parse a dashboard file. A layout that misses charts or names unknown ones
 * is repaired (see {@link normalizeLayout}), anything else malformed throws. */
export function parseDashboard(text: string): Dashboard {
  let raw: Record<string, unknown>;
  try {
    raw = parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new DashboardFormatError(err instanceof Error ? err.message : String(err));
  }
  const chartsRaw = raw.charts ?? {};
  if (!isRecord(chartsRaw)) throw new DashboardFormatError('charts must be a table');
  const charts: Record<string, DashboardChart> = {};
  for (const [key, value] of Object.entries(chartsRaw)) {
    if (!KEY_RE.test(key)) {
      throw new DashboardFormatError(`chart key may hold letters, digits, _ and - only: ${key}`);
    }
    charts[key] = parseChart(value, key);
  }
  const name = raw.name === undefined ? undefined : requireString(raw.name, 'name');
  const layout = raw.layout === undefined ? undefined : parseLayout(raw.layout, 'layout');
  const windowsRaw = optionalTable(raw.windows, 'windows') ?? {};
  const windows: Record<string, DashboardWindow> = {};
  for (const [key, value] of Object.entries(windowsRaw)) {
    const where = `windows.${key}`;
    if (!KEY_RE.test(key)) {
      throw new DashboardFormatError(`window key may hold letters, digits, _ and - only: ${key}`);
    }
    if (!isRecord(value)) throw new DashboardFormatError(`${where} must be a table`);
    const window: DashboardWindow = {
      layout: value.layout === undefined ? undefined : parseLayout(value.layout, `${where}.layout`),
    };
    if (value.title !== undefined) window.title = requireString(value.title, `${where}.title`);
    windows[key] = window;
  }
  return normalizeDashboard({ name, layout, windows, charts });
}

/**
 * The dashboard with every chart in exactly one layout: a chart a layout
 * already placed leaves the later ones (the dashboard's own layout first, then
 * the windows in file order), a chart no layout places joins the dashboard's
 * own at the right edge, and a window left without charts is dropped.
 */
export function normalizeDashboard(d: Dashboard): Dashboard {
  const known = new Set(Object.keys(d.charts));
  const seen = new Set<string>();
  const keep = (key: string): boolean => {
    if (!known.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  let layout = d.layout === undefined ? undefined : pruneLayout(structuredClone(d.layout), keep);
  const windows: Record<string, DashboardWindow> = {};
  for (const [key, window] of Object.entries(d.windows)) {
    const windowLayout = window.layout === undefined ? undefined : pruneLayout(structuredClone(window.layout), keep);
    if (windowLayout !== undefined) windows[key] = { ...window, layout: windowLayout };
  }
  for (const key of known) {
    if (seen.has(key)) continue;
    layout = layout === undefined ? key : insertBeside(layout, undefined, key, 'horizontal');
  }
  return { ...d, layout, windows };
}

/** The window whose layout holds `chartKey`: a window key, or undefined for
 * the dashboard's own layout (and for a chart no layout holds). */
export function windowOf(d: Dashboard, chartKey: string): string | undefined {
  for (const [key, window] of Object.entries(d.windows)) {
    if (layoutKeys(window.layout).includes(chartKey)) return key;
  }
  return undefined;
}

/** The layout of a window (undefined: the dashboard's own). */
export function layoutOf(d: Dashboard, window: string | undefined): LayoutNode | undefined {
  return window === undefined ? d.layout : d.windows[window]?.layout;
}

/** The dashboard with `layout` in place of a window's (undefined: the
 * dashboard's own); a window key it does not have yet is a new window, and a
 * window left without charts is dropped. */
export function withLayout(d: Dashboard, window: string | undefined, layout: LayoutNode | undefined): Dashboard {
  if (window === undefined) return { ...d, layout };
  const windows = { ...d.windows };
  if (layout === undefined) delete windows[window];
  else windows[window] = { ...windows[window], layout };
  return { ...d, windows };
}

/** The dashboard without further window `window` and the charts in it. */
export function removeWindow(d: Dashboard, window: string): Dashboard {
  const entry = d.windows[window];
  if (!entry) return d;
  const charts = { ...d.charts };
  for (const key of layoutKeys(entry.layout)) delete charts[key];
  const windows = { ...d.windows };
  delete windows[window];
  return { ...d, windows, charts };
}

/** The dashboard without chart `key`; its cell's space goes to its neighbours. */
export function removeChart(d: Dashboard, key: string): Dashboard {
  const window = windowOf(d, key);
  const charts = { ...d.charts };
  delete charts[key];
  return { ...withLayout(d, window, removeFromLayout(layoutOf(d, window), key)), charts };
}

function roundSize(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function layoutToToml(node: LayoutNode): unknown {
  if (typeof node === 'string') return node;
  return { split: node.split, sizes: node.sizes.map(roundSize), children: node.children.map(layoutToToml) };
}

function scriptToToml(s: DashboardScript): Record<string, unknown> {
  const out: Record<string, unknown> = { id: s.id, path: s.path };
  if (s.tradeOnHistory !== undefined) out.trade_on_history = s.tradeOnHistory;
  if (s.inputs && Object.keys(s.inputs).length) out.inputs = s.inputs;
  if (s.settings && Object.keys(s.settings).length) out.settings = s.settings;
  if (s.style && Object.keys(s.style).length) out.style = s.style;
  return out;
}

function drawingToToml(d: DrawingRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { tool: d.tool };
  if (d.timeframe !== undefined) out.timeframe = d.timeframe;
  out.color = d.style.color;
  out.width = d.style.width;
  out.dash = d.style.dash;
  // A point without a bar time has no place outside the chart that drew it
  out.points = d.points
    .filter((p) => p.timestamp !== undefined && p.value !== undefined)
    .map((p) => [new Date(p.timestamp as number), p.value]);
  if (d.levels) out.levels = d.levels.map((l) => ({ value: l.value, color: l.color, visible: l.visible }));
  return out;
}

/** Serialize a dashboard into its file. */
export function serializeDashboard(d: Dashboard): string {
  const out: Record<string, unknown> = {};
  if (d.name !== undefined) out.name = d.name;
  // A lone chart is still a table, so the file keeps one shape
  const layoutTable = (node: LayoutNode): unknown => layoutToToml(typeof node === 'string'
    ? { split: 'horizontal', sizes: [1], children: [node] } : node);
  if (d.layout !== undefined) out.layout = layoutTable(d.layout);
  const windows: Record<string, unknown> = {};
  for (const [key, window] of Object.entries(d.windows)) {
    if (window.layout === undefined) continue;
    const w: Record<string, unknown> = {};
    if (window.title !== undefined) w.title = window.title;
    w.layout = layoutTable(window.layout);
    windows[key] = w;
  }
  if (Object.keys(windows).length) out.windows = windows;
  const charts: Record<string, unknown> = {};
  for (const [key, chart] of Object.entries(d.charts)) {
    const c: Record<string, unknown> = { provider: chart.provider, history: chart.history };
    if (chart.linked === false) c.linked = false;
    if (chart.scripts.length) c.scripts = chart.scripts.map(scriptToToml);
    const drawings = (chart.drawings ?? []).map(drawingToToml)
      .filter((d) => (d.points as unknown[]).length > 0);
    if (drawings.length) c.drawings = drawings;
    charts[key] = c;
  }
  if (Object.keys(charts).length) out.charts = charts;
  return stringify(out) + '\n';
}

/** A chart key for a provider string: `ccxt:BINANCE:BTC/USDT@1` -> `btc_usdt_1`. */
export function chartKeyFor(provider: string, taken: Iterable<string>): string {
  const at = provider.lastIndexOf('@');
  const symbol = at >= 0 ? provider.slice(0, at) : provider;
  const tf = at >= 0 ? provider.slice(at + 1) : '';
  const parts = symbol.split(':');
  // provider:EXCHANGE:SYMBOL -> SYMBOL (a perpetual's settle suffix stays)
  const name = parts.length > 2 ? parts.slice(2).join(':') : parts[parts.length - 1];
  return uniqueKey(tf ? `${name}_${tf}` : name, taken);
}

/** A script id for a script path: `scripts/ema.py` -> `ema`, then `ema-2`, ... */
export function scriptIdFor(scriptPath: string, taken: Iterable<string>): string {
  const file = scriptPath.split(/[\\/]/).pop() ?? scriptPath;
  return uniqueKey(file.replace(/\.[^.]+$/, ''), taken);
}

/** A new, empty dashboard. */
export function emptyDashboard(name: string): Dashboard {
  return { name, layout: undefined, windows: {}, charts: {} };
}
