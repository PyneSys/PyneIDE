/**
 * Symbol browser webview: the searchable symbol list + live symbol info + inline
 * download bar. Mirrors the `pyne data download` TUI in VSCode idioms.
 *
 * The list is virtualized (only the visible window of rows lives in the DOM), so
 * a provider's thousands of symbols scroll smoothly; the filter binds into a
 * `positions` index the same way the OHLCV table does. The row under the cursor
 * is looked up with a 150 ms debounce (matching the TUI) via a `requestSyminfo`
 * carrying a monotonic reqId, so a stale reply for a row the cursor already left
 * is dropped.
 */
import { defaultBroker } from '../brokerDefaults';
import { TIMEFRAMES } from '@pynesys/pyne-ui/data';
import type { ExtendedHistoryInfo, ExtendedHistoryResult } from '../extendedHistory';
import type {
  BrokerInfo,
  ProviderInfo,
  SymInfoDict,
} from '../providerService';
import type {
  BrowserDefaults,
  BrowserInMessage,
  BrowserOutMessage,
  LiveModeInfo,
} from '../symbolBrowserMessages';
import { installTooltips } from '@pynesys/pyne-ui/tooltip';
import { installVscodeTheme } from '@pynesys/pyne-ui/theme';

// The tooltips style themselves with PyneUI's theme tokens
installVscodeTheme();
installTooltips();

const ROW_H = 22;
const OVERSCAN = 8;
const SYMINFO_DEBOUNCE_MS = 150;

/** Sentinel option value that reveals the neighbouring free-text / date input. */
const CUSTOM = '__custom__';
// Field model mirrored from the TUI wizard (cli/utils/symbol_browser.py): same
// options, same order, same defaults — only the widgets are VSCode's.
const FROM_OPTIONS: [string, string][] = [
  ['continue', 'Continue / resume'],
  ['1', '1 day back'],
  ['7', '7 days back'],
  ['30', '30 days back'],
  ['90', '90 days back'],
  ['180', '180 days back'],
  ['365', '365 days back'],
  [CUSTOM, 'Custom date…'],
];
/** From value: the whole PyneIDE extended history the user's limit allows. */
const EXTENDED = 'extended';
/** From value: the API key's history, shown disabled without a key. */
const EXTENDED_KEY = 'extended-key';
/** The provider PyneIDE's extended history covers (see ../extendedHistory.ts). */
const EXTENDED_PROVIDER = 'biquote';
const TO_OPTIONS: [string, string][] = [
  ['now', 'now'],
  [CUSTOM, 'Custom date…'],
];
/** A live chart's history: the last N bars (the bridge's `--live-from -N`). */
const LIVE_FROM_OPTIONS: [string, string][] = [
  ['-500', 'last 500 bars'],
  ['-1000', 'last 1,000 bars'],
  ['-2000', 'last 2,000 bars'],
  ['-5000', 'last 5,000 bars'],
  ['-10000', 'last 10,000 bars'],
  ['-15000', 'last 15,000 bars'],
  ['-20000', 'last 20,000 bars'],
  ['-25000', 'last 25,000 bars'],
];

interface VsCodeApi {
  postMessage(message: BrowserOutMessage): void;
}
declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const providerSel = el<HTMLSelectElement>('provider');
const brokerSel = el<HTMLSelectElement>('broker');
const brokerLabel = el<HTMLLabelElement>('broker-label');
const filterInput = el<HTMLInputElement>('filter');
const listStatus = el<HTMLDivElement>('list-status');
const viewport = el<HTMLDivElement>('viewport');
const spacer = el<HTMLDivElement>('spacer');
const windowEl = el<HTMLDivElement>('window');
const infoEmpty = el<HTMLDivElement>('info-empty');
const infoBody = el<HTMLDivElement>('info-body');
const timeframeSel = el<HTMLSelectElement>('timeframe');
const timeframeCustom = el<HTMLInputElement>('timeframe-custom');
const fromLabel = el<HTMLLabelElement>('from-label');
const fromSel = el<HTMLSelectElement>('from');
const fromDate = el<HTMLInputElement>('from-date');
const toLabel = el<HTMLLabelElement>('to-label');
const toSel = el<HTMLSelectElement>('to');
const toDate = el<HTMLInputElement>('to-date');
const truncateLabel = el<HTMLLabelElement>('truncate-label');
const truncateChk = el<HTMLInputElement>('truncate');
const extraWrap = el<HTMLSpanElement>('extra-wrap');
const extraChk = el<HTMLInputElement>('extra');
const extraLabel = el<HTMLSpanElement>('extra-label');
const extraHelp = el<HTMLSpanElement>('extra-help');
const historyTradesWrap = el<HTMLSpanElement>('history-trades-wrap');
const historyTradesChk = el<HTMLInputElement>('history-trades');
const downloadBtn = el<HTMLButtonElement>('download');
const liveChartBtn = el<HTMLButtonElement>('live-chart');
const cancelBtn = el<HTMLButtonElement>('cancel');
const progressWrap = el<HTMLDivElement>('progress-wrap');
const progressFill = el<HTMLDivElement>('progress-fill');
const progressText = el<HTMLSpanElement>('progress-text');
const downMsg = el<HTMLDivElement>('down-msg');
const historyRow = el<HTMLDivElement>('history-row');

// --- state -------------------------------------------------------------------

let providers: ProviderInfo[] = [];
let currentMultiBroker = false;
let allSymbols: string[] = [];
/** Indices into `allSymbols` that pass the current filter, in list order. */
let positions: number[] = [];
let selected = -1; // index into `positions`
let lastSelection: BrowserDefaults['selection'];
let syminfoReqId = 0;
let lastSyminfoReqId = 0;
let syminfoTimer: ReturnType<typeof setTimeout> | undefined;
let downloading = false;
/** Set while the browser picks a live chart's symbol (Run Live). */
let liveMode: LiveModeInfo | null = null;

// Download-target state: does the .ohlcv file of the current symbol + timeframe
// already exist? Drives the Truncate toggle and the smart From default.
let targetReqId = 0;
let lastTargetReqId = 0;
let targetTimer: ReturnType<typeof setTimeout> | undefined;
let targetExists = false;
/** True while a probe started by a symbol change is in flight: its answer
 * re-picks the From default, the way the TUI does on entering the wizard. */
let smartFromPending = false;
/** Last target-probe failure (an invalid custom timeframe, or a dead service). */
let targetError: string | undefined;
/** PyneIDE's extended history of the current target; null until known or when there is none. */
let extended: { info: ExtendedHistoryInfo; hasKey: boolean } | null = null;
/** The provider|symbol|timeframe `extended` belongs to: a re-probe of the same target keeps it. */
let extendedTarget = '';
/** From was set by the smart default, not by the user, so a later answer may re-pick it. */
let fromAutoPicked = false;

// --- init / messaging --------------------------------------------------------

window.addEventListener('message', (ev: MessageEvent<BrowserInMessage>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'init':
      onInit(msg.providers, msg.defaults);
      break;
    case 'brokers':
      onBrokers(msg.provider, msg.supported, msg.brokers, msg.error);
      break;
    case 'symbolsLoading':
      if (isCurrentList(msg.provider, msg.broker)) listStatus.textContent = 'Loading symbols…';
      break;
    case 'symbols':
      if (isCurrentList(msg.provider, msg.broker)) onSymbols(msg.symbols, msg.error);
      break;
    case 'syminfo':
      if (msg.reqId === lastSyminfoReqId) renderSyminfo(msg.symbol, msg.info);
      break;
    case 'syminfoError':
      if (msg.reqId === lastSyminfoReqId) renderSyminfoError(msg.symbol, msg.message);
      break;
    case 'targetInfo':
      if (msg.reqId === lastTargetReqId) onTargetInfo(msg.exists, msg.error);
      break;
    case 'extendedHistory':
      if (msg.reqId === lastTargetReqId) onExtendedHistory(msg.info, msg.hasKey);
      break;
    case 'downloadProgress':
      onProgress(msg.done, msg.total, msg.indeterminate);
      break;
    case 'downloadDone':
      onDownloadDone(msg.symbol, msg.barsWritten, msg.extended ?? null, msg.hasKey);
      break;
    case 'downloadError':
      onDownloadError(msg.message);
      break;
    case 'prefill':
      onPrefill(msg.symbol, msg.timeframe);
      break;
    case 'liveMode':
      setLiveMode(msg.live);
      break;
  }
});

/**
 * Seed the search box (and timeframe) for a security download. The symbols may
 * still be loading, so the filter value is applied now and re-applied whenever a
 * fresh symbol list arrives (`applyFilter` reads the box every time).
 */
function onPrefill(symbol: string, timeframe?: string): void {
  filterInput.value = symbol;
  if (timeframe) {
    setTimeframe(timeframe);
    persist();
  }
  applyFilter();
}

function onInit(list: ProviderInfo[], defaults: BrowserDefaults): void {
  lastSelection = defaults.selection;
  providers = list;
  if (list.length === 0) {
    listStatus.textContent = 'Provider service unavailable.';
  }
  fillProviders();

  fillOptions(timeframeSel, [...TIMEFRAMES.map((tf): [string, string] => [tf, tf]), [CUSTOM, 'Custom…']]);
  setTimeframe(liveMode?.timeframe || defaults.timeframe || '1D');
  fillRangeOptions();

  const shown = shownProviders();
  const startProvider = defaults.provider && shown.some((p) => p.name === defaults.provider)
    ? defaults.provider
    : shown[0]?.name;
  if (startProvider) {
    providerSel.value = startProvider;
    pendingBrokerDefault = defaults.broker;
    selectProvider(startProvider);
  }
}

/** The providers the selector offers: only the live ones while picking a live chart. */
function shownProviders(): ProviderInfo[] {
  return liveMode ? providers.filter((p) => p.live) : providers;
}

function fillProviders(): void {
  providerSel.innerHTML = '';
  for (const p of shownProviders()) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.display_name && p.display_name !== p.name ? `${p.name} — ${p.display_name}` : p.name;
    providerSel.appendChild(opt);
  }
}

/** The From / To fields of a download, or the history of a live chart. */
function fillRangeOptions(): void {
  if (liveMode) {
    fillLiveFromOptions(liveMode.from);
  } else {
    fillFromOptions();
    setFrom('continue');
  }
  fillOptions(toSel, TO_OPTIONS);
  setTo('now');
}

/**
 * The download From choices: the extended history first when the target has
 * one, with the API key's deeper history shown (disabled) without a key. The
 * current choice survives a rebuild when it still exists.
 */
function fillFromOptions(): void {
  const current = fromSel.value;
  const options: [string, string][] = [FROM_OPTIONS[0]];
  if (extended) {
    const { info, hasKey } = extended;
    options.push([EXTENDED, `Extended history (${count(hasKey ? info.keyBars : info.freeBars)} bars)`]);
    if (!hasKey && info.keyBars > info.freeBars) {
      options.push([EXTENDED_KEY, `${count(info.keyBars)} bars with a PyneSys subscription`]);
    }
  }
  options.push(...FROM_OPTIONS.slice(1));
  fillOptions(fromSel, options);
  const keyOption = fromSel.querySelector<HTMLOptionElement>(`option[value="${EXTENDED_KEY}"]`);
  if (keyOption) keyOption.disabled = true;
  if (options.some(([value]) => value === current) && current !== EXTENDED_KEY) setFrom(current);
  else setFrom(current === EXTENDED ? '365' : 'continue');
}

/**
 * The live history choices. With the extended history known, a choice it cannot
 * fill is disabled: only the smallest one reaching past the available bars stays
 * (it takes all there is). Those an API key would fill say so. `preferred` is
 * kept when still allowed, else the largest allowed choice is taken.
 */
function fillLiveFromOptions(preferred: string): void {
  fillOptions(fromSel, LIVE_FROM_OPTIONS);
  const reach = extended ? (extended.hasKey ? extended.info.keyBars : extended.info.freeBars) : Infinity;
  const keyReach = extended && !extended.hasKey ? extended.info.keyBars : reach;
  let previous = 0;
  let largest = LIVE_FROM_OPTIONS[0][0];
  const options = Array.from(fromSel.options);
  for (const option of options) {
    if (previous >= reach) {
      option.disabled = true;
      if (previous < keyReach) option.textContent += ' (PyneSys subscription)';
    } else {
      largest = option.value;
    }
    previous = -Number(option.value);
  }
  const choice = options.find((option) => option.value === preferred);
  if (!choice) setFrom(LIVE_FROM_OPTIONS[0][0]);
  else setFrom(choice.disabled ? largest : preferred);
}

function setExtended(next: { info: ExtendedHistoryInfo; hasKey: boolean } | null): void {
  extended = next;
  if (liveMode) fillLiveFromOptions(fromSel.value);
  else fillFromOptions();
  renderHistoryRow();
}

function onExtendedHistory(info: ExtendedHistoryInfo | null, hasKey: boolean): void {
  setExtended(info ? { info, hasKey } : null);
  // The smart default ran before this answer: starting a new file, take the extended history
  if (info && !liveMode && fromAutoPicked && !targetExists && fromSel.value === '365') {
    setFrom(EXTENDED);
  }
}

/**
 * The line under the download / live bar for the provider the extended history
 * covers: how deep the history reaches, that PyneSys caches and serves it, what
 * an API key adds, and the data attribution. Built from text nodes: nothing from
 * the host is parsed as HTML.
 */
function renderHistoryRow(): void {
  historyRow.textContent = '';
  if (providerSel.value !== EXTENDED_PROVIDER) {
    historyRow.hidden = true;
    return;
  }
  const text = (value: string): void => {
    historyRow.appendChild(document.createTextNode(value));
  };
  if (extended) {
    const { info, hasKey } = extended;
    const bars = hasKey ? info.keyBars : info.freeBars;
    const from = hasKey ? info.keyFrom : info.freeFrom;
    text(`PyneIDE extended history: ${count(bars)} bars, from ${isoDate(from)}, cached and served by PyneSys. `);
    if (hasKey) {
      text('Thank you for supporting PyneSys. ');
    } else if (info.keyBars > info.freeBars) {
      text('Collecting this history is ongoing work: a PyneSys subscription unlocks ' +
        `${count(info.keyBars)} bars, from ${isoDate(info.keyFrom)}. `);
      const link = document.createElement('a');
      link.href = '#';
      link.textContent = 'Add API key';
      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        vscode.postMessage({ type: 'signIn' });
      });
      historyRow.appendChild(link);
      text('. ');
    }
  }
  text('Market data by Biquote.');
  historyRow.hidden = false;
}

function count(value: number): string {
  return value.toLocaleString('en-US');
}

/** Epoch seconds as `YYYY-MM-DD` (UTC). */
function isoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/**
 * Enter or leave the live-chart pick. In it the bar asks for the history of the
 * live chart instead of a download range, only live providers are offered, and
 * Start Live replaces Download.
 */
function setLiveMode(live: LiveModeInfo | null): void {
  liveMode = live;
  fromLabel.textContent = live ? 'History' : 'From';
  toLabel.hidden = live !== null;
  toSel.hidden = live !== null;
  historyTradesWrap.hidden = !live?.strategy;
  historyTradesChk.checked = Boolean(live?.historyTrades);
  downloadBtn.textContent = live ? 'Start Live' : 'Download';
  if (live) {
    if (live.timeframe) setTimeframe(live.timeframe);
    filterInput.focus();
    filterInput.select();
  }
  if (providers.length > 0) {
    const current = providerSel.value;
    fillProviders();
    fillRangeOptions();
    const shown = shownProviders();
    if (shown.some((p) => p.name === current)) {
      providerSel.value = current;
      // Re-apply the provider's fields (the opt-in data switch, the probe)
      selectProvider(current, true);
    } else if (shown[0]) {
      providerSel.value = shown[0].name;
      selectProvider(shown[0].name);
    } else {
      listStatus.textContent = 'No installed provider streams live data.';
      allSymbols = [];
      positions = [];
      selected = -1;
      renderList();
    }
  }
  setDownMsg(
    live
      ? `${live.script ? `Live chart of ${live.script}` : 'Live chart'}: pick a symbol and a timeframe.`
      : '',
    ''
  );
  renderHistoryRow();
  updateDownloadEnabled();
}

let pendingBrokerDefault: string | undefined;

/** @param keepList Only re-apply the provider's fields: the symbol list stays. */
function selectProvider(name: string, keepList = false): void {
  const info = providers.find((p) => p.name === name);
  // The opt-in data switch exists only for providers that declare one (and is
  // part of a download, not of a live chart), and a provider switch never
  // carries the previous provider's choice over.
  const extra = info?.extra_data ?? null;
  extraWrap.hidden = extra === null || liveMode !== null;
  extraChk.checked = false;
  extraLabel.textContent = extra?.label ?? '';
  extraHelp.title = extra?.help ?? '';
  extraHelp.setAttribute('aria-label', extra?.help ?? '');
  if (keepList) {
    // Back from a live pick the download range starts over: From is re-picked
    // from whether the file exists, as on a symbol change
    scheduleTargetProbe(liveMode === null);
    return;
  }
  currentMultiBroker = Boolean(info?.multi_broker);
  brokerSel.hidden = !currentMultiBroker;
  brokerLabel.hidden = !currentMultiBroker;
  allSymbols = [];
  positions = [];
  selected = -1;
  renderList();
  resetTarget();
  showInfoEmpty('Pick a symbol to see its info.');
  if (currentMultiBroker) {
    listStatus.textContent = 'Loading brokers…';
    vscode.postMessage({ type: 'selectProvider', provider: name });
  } else {
    listStatus.textContent = 'Loading symbols…';
    vscode.postMessage({ type: 'selectBroker', provider: name });
  }
  persist();
}

function onBrokers(provider: string, supported: boolean, brokers: BrokerInfo[], error?: string): void {
  if (providerSel.value !== provider) return;
  if (error) {
    listStatus.textContent = `Broker list failed: ${error}`;
    return;
  }
  if (!supported) {
    // Single-broker provider that just does not enumerate — go straight to symbols.
    brokerSel.hidden = true;
    brokerLabel.hidden = true;
    listStatus.textContent = 'Loading symbols…';
    vscode.postMessage({ type: 'selectBroker', provider });
    return;
  }
  brokerSel.hidden = false;
  brokerLabel.hidden = false;
  brokerSel.innerHTML = '';
  for (const b of brokers) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = b.name && b.name !== b.id ? `${b.id} — ${b.name}` : b.id;
    brokerSel.appendChild(opt);
  }
  const wanted = defaultBroker(provider, brokers, pendingBrokerDefault);
  pendingBrokerDefault = undefined;
  if (wanted) {
    brokerSel.value = wanted;
    listStatus.textContent = 'Loading symbols…';
    vscode.postMessage({ type: 'selectBroker', provider, broker: wanted });
    persist();
  } else {
    listStatus.textContent = 'No brokers.';
  }
}

/** Whether a symbol-list reply belongs to the provider and broker selected now:
 * a reply for an abandoned selection must not install its list. */
function isCurrentList(provider: string, broker: string | undefined): boolean {
  const currentBroker = brokerSel.hidden ? undefined : brokerSel.value;
  return provider === providerSel.value && (broker ?? '') === (currentBroker ?? '');
}

function onSymbols(symbols: string[], error?: string): void {
  if (error) {
    allSymbols = [];
    positions = [];
    selected = -1;
    renderList();
    listStatus.textContent = `Symbols failed: ${error}`;
    return;
  }
  const previous = selectedSymbol();
  const remembered = lastSelection && isCurrentList(lastSelection.provider, lastSelection.broker)
    ? lastSelection.symbol : undefined;
  allSymbols = symbols;
  applyFilter(previous ?? remembered);
}

// --- filtering + virtualization ---------------------------------------------

function applyFilter(preferredSymbol?: string): void {
  const q = filterInput.value.trim().toLowerCase();
  const prevSymbol = preferredSymbol ?? selectedSymbol();
  if (!q) {
    positions = allSymbols.map((_, i) => i);
  } else {
    positions = [];
    for (let i = 0; i < allSymbols.length; i++) {
      if (allSymbols[i].toLowerCase().includes(q)) positions.push(i);
    }
  }
  // Keep the previously selected symbol if it survived the filter, else first.
  selected = -1;
  if (prevSymbol) {
    const at = positions.findIndex((p) => allSymbols[p] === prevSymbol);
    if (at >= 0) selected = at;
  }
  if (selected < 0 && positions.length > 0) selected = 0;

  spacer.style.height = `${positions.length * ROW_H}px`;
  listStatus.textContent = `${positions.length.toLocaleString('en-US')} / ${allSymbols.length.toLocaleString('en-US')} symbols`;
  if (selected >= 0) ensureVisible(selected);
  renderList();
  updateDownloadEnabled();
  if (selected >= 0) {
    onSymbolChanged();
  } else {
    showInfoEmpty(allSymbols.length ? 'No match.' : 'No symbols.');
    setTargetExists(false);
  }
}

let rafPending = false;
function scheduleRender(): void {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    renderList();
  });
}

function renderList(): void {
  const total = positions.length;
  if (total === 0) {
    windowEl.innerHTML = '';
    return;
  }
  const scrollTop = viewport.scrollTop;
  const vh = viewport.clientHeight || 1;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const end = Math.min(total, Math.ceil((scrollTop + vh) / ROW_H) + OVERSCAN);
  windowEl.style.top = `${start * ROW_H}px`;
  const parts: string[] = [];
  for (let row = start; row < end; row++) {
    const sym = allSymbols[positions[row]];
    const cls = row === selected ? 'sym-row sel' : 'sym-row';
    parts.push(`<div class="${cls}" data-row="${row}">${escapeHtml(sym)}</div>`);
  }
  windowEl.innerHTML = parts.join('');
}

viewport.addEventListener('scroll', scheduleRender);
// Async footer content can shrink the list without resizing the window.
new ResizeObserver(() => {
  if (selected >= 0) ensureVisible(selected);
  scheduleRender();
}).observe(viewport);

windowEl.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest('.sym-row') as HTMLElement | null;
  if (!target) return;
  const row = Number(target.dataset.row);
  if (Number.isNaN(row)) return;
  setSelected(row);
});

function setSelected(row: number): void {
  if (row < 0 || row >= positions.length) return;
  selected = row;
  renderList();
  updateDownloadEnabled();
  onSymbolChanged();
}

function ensureVisible(row: number): void {
  const top = row * ROW_H;
  const bottom = top + ROW_H;
  if (top < viewport.scrollTop) viewport.scrollTop = top;
  else if (bottom > viewport.scrollTop + viewport.clientHeight) {
    viewport.scrollTop = bottom - viewport.clientHeight;
  }
}

// --- keyboard ---------------------------------------------------------------

viewport.addEventListener('keydown', (ev) => {
  if (positions.length === 0) return;
  const page = Math.max(1, Math.floor(viewport.clientHeight / ROW_H) - 1);
  let next = selected;
  switch (ev.key) {
    case 'ArrowDown': next = Math.min(positions.length - 1, selected + 1); break;
    case 'ArrowUp': next = Math.max(0, selected - 1); break;
    case 'PageDown': next = Math.min(positions.length - 1, selected + page); break;
    case 'PageUp': next = Math.max(0, selected - page); break;
    case 'Home': next = 0; break;
    case 'End': next = positions.length - 1; break;
    case 'Enter': downloadBtn.focus(); ev.preventDefault(); return;
    default: return;
  }
  ev.preventDefault();
  if (next !== selected) {
    selected = next;
    ensureVisible(selected);
    renderList();
    updateDownloadEnabled();
    onSymbolChanged();
  }
});

window.addEventListener('keydown', (ev) => {
  if (ev.key === '/' && document.activeElement !== filterInput) {
    filterInput.focus();
    filterInput.select();
    ev.preventDefault();
  }
});

filterInput.addEventListener('input', () => applyFilter());

// --- syminfo ----------------------------------------------------------------

/** The cursor moved onto another symbol: refresh its info and re-pick the
 * download defaults for it (TUI: what entering the wizard does). */
function onSymbolChanged(): void {
  const symbol = selectedSymbol();
  if (symbol) {
    lastSelection = {
      provider: providerSel.value,
      broker: brokerSel.hidden ? undefined : brokerSel.value || undefined,
      symbol,
    };
    persist();
  }
  scheduleSyminfo();
  scheduleTargetProbe(true);
}

function scheduleSyminfo(): void {
  if (syminfoTimer) clearTimeout(syminfoTimer);
  const symbol = selectedSymbol();
  if (!symbol) return;
  showInfoLoading(symbol);
  syminfoTimer = setTimeout(() => {
    const reqId = ++syminfoReqId;
    lastSyminfoReqId = reqId;
    vscode.postMessage({
      type: 'requestSyminfo',
      reqId,
      provider: providerSel.value,
      broker: currentMultiBroker ? brokerSel.value : undefined,
      symbol,
    });
  }, SYMINFO_DEBOUNCE_MS);
}

function selectedSymbol(): string | undefined {
  if (selected < 0 || selected >= positions.length) return undefined;
  return allSymbols[positions[selected]];
}

function showInfoEmpty(text: string): void {
  infoBody.hidden = true;
  infoEmpty.hidden = false;
  infoEmpty.textContent = text;
}

function showInfoLoading(symbol: string): void {
  infoEmpty.hidden = true;
  infoBody.hidden = false;
  infoBody.innerHTML = `<h2>${escapeHtml(symbol)}</h2><div id="info-sub">Loading…</div>`;
}

function renderSyminfoError(symbol: string, message: string): void {
  infoEmpty.hidden = true;
  infoBody.hidden = false;
  infoBody.innerHTML =
    `<h2>${escapeHtml(symbol)}</h2>` +
    `<div id="info-sub" style="color:var(--vscode-errorForeground,#f48771)">${escapeHtml(message)}</div>`;
}

interface Group {
  title: string;
  keys: string[];
}
const INFO_GROUPS: Group[] = [
  { title: 'Identification', keys: ['ticker', 'prefix', 'type', 'currency', 'basecurrency', 'timezone'] },
  { title: 'Pricing', keys: ['mintick', 'pricescale', 'minmove', 'pointvalue', 'mincontract', 'volumetype'] },
  { title: 'Fees & spread', keys: ['avg_spread', 'taker_fee', 'maker_fee'] },
  { title: 'Reference', keys: ['country', 'sector', 'industry', 'isin', 'expiration_date', 'current_contract'] },
  {
    title: 'Fundamentals',
    keys: [
      'employees', 'shareholders', 'shares_outstanding_total', 'shares_outstanding_float',
      'target_price_average', 'target_price_high', 'target_price_low', 'target_price_median',
      'recommendations_total', 'recommendations_buy', 'recommendations_buy_strong',
      'recommendations_hold', 'recommendations_sell', 'recommendations_sell_strong',
    ],
  },
];
const TS_FIELDS = new Set(['expiration_date', 'recommendations_date', 'target_price_date']);
// pynecore SymInfo schedule days are Python weekdays: 0=Mon … 6=Sun.
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function renderSyminfo(symbol: string, info: SymInfoDict): void {
  infoEmpty.hidden = true;
  infoBody.hidden = false;
  const parts: string[] = [];
  const desc = typeof info.description === 'string' && info.description ? info.description : symbol;
  parts.push(`<h2>${escapeHtml(String(desc))}</h2>`);
  // No `period` here: symbol info is timeframe-independent, so period is only a
  // cosmetic label (the real timeframe is picked in the download bar below).
  const subBits: string[] = [];
  if (info.ticker && info.ticker !== desc) subBits.push(escapeHtml(String(info.ticker)));
  if (info.type) subBits.push(escapeHtml(String(info.type)));
  if (info.currency) subBits.push(escapeHtml(String(info.currency)));
  parts.push(`<div id="info-sub">${subBits.join(' · ') || '&nbsp;'}</div>`);

  for (const group of INFO_GROUPS) {
    const rows: string[] = [];
    for (const key of group.keys) {
      const raw = info[key];
      if (raw === null || raw === undefined || raw === '') continue;
      rows.push(`<div class="k">${escapeHtml(key)}</div><div class="v">${escapeHtml(fmtValue(key, raw))}</div>`);
    }
    if (rows.length) {
      parts.push(`<div class="info-group"><h3>${group.title}</h3><div class="kv-grid">${rows.join('')}</div></div>`);
    }
  }

  const hours = renderHours(info.opening_hours);
  if (hours) parts.push(`<div class="info-group"><h3>Trading hours</h3>${hours}</div>`);

  infoBody.innerHTML = parts.join('');
}

function renderHours(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const rows: string[] = [];
  for (const iv of value) {
    if (!iv || typeof iv !== 'object') continue;
    const rec = iv as { day?: number; start?: string; end?: string };
    const day = typeof rec.day === 'number' ? (DAY_NAMES[rec.day] ?? String(rec.day)) : '';
    rows.push(
      `<tr><td class="day">${escapeHtml(day)}</td>` +
      `<td>${escapeHtml(fmtTime(rec.start))} – ${escapeHtml(fmtTime(rec.end))}</td></tr>`
    );
  }
  return rows.length ? `<table class="hours">${rows.join('')}</table>` : undefined;
}

function fmtTime(t: string | undefined): string {
  if (!t) return '—';
  // ISO time "HH:MM:SS" -> "HH:MM" (keep seconds only when non-zero).
  return t.endsWith(':00') ? t.slice(0, 5) : t;
}

function fmtValue(key: string, raw: unknown): string {
  if (TS_FIELDS.has(key) && typeof raw === 'number') {
    const d = new Date(raw * 1000);
    return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  }
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  return String(raw);
}

// --- download bar -----------------------------------------------------------

function fillOptions(sel: HTMLSelectElement, opts: [string, string][]): void {
  sel.innerHTML = '';
  for (const [value, label] of opts) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    sel.appendChild(opt);
  }
}

/** Select a timeframe, dropping into the Custom text field for anything that is
 * not one of the presets (the TUI's `Custom...` option). */
function setTimeframe(tf: string): void {
  const upper = tf.trim().toUpperCase();
  if (TIMEFRAMES.includes(upper)) {
    timeframeSel.value = upper;
    timeframeCustom.value = '';
  } else {
    timeframeSel.value = CUSTOM;
    timeframeCustom.value = tf.trim();
  }
  timeframeCustom.hidden = timeframeSel.value !== CUSTOM;
}

function setFrom(value: string): void {
  fromSel.value = value;
  fromDate.hidden = fromSel.value !== CUSTOM;
}

function setTo(value: string): void {
  toSel.value = value;
  toDate.hidden = toSel.value !== CUSTOM;
}

/** The effective timeframe: the preset, or whatever is typed in Custom. */
function currentTimeframe(): string {
  return timeframeSel.value === CUSTOM ? timeframeCustom.value.trim().toUpperCase() : timeframeSel.value;
}

// --- download target probe ---------------------------------------------------

/**
 * Ask the host whether the target `.ohlcv` of the current symbol + timeframe
 * exists. With `smartFrom`, the answer also re-picks the From default —
 * `continue` when there is a file to resume, `365` when starting from scratch,
 * which is what the TUI does every time the wizard opens on a symbol.
 */
function scheduleTargetProbe(smartFrom: boolean): void {
  if (smartFrom) smartFromPending = true;
  if (targetTimer) clearTimeout(targetTimer);
  // The target changed: the old probe's answer and the Truncate consent given
  // for the previous file must not apply to this one.
  lastTargetReqId = ++targetReqId;
  targetExists = false;
  truncateLabel.hidden = true;
  truncateChk.checked = false;
  const symbol = selectedSymbol();
  const timeframe = currentTimeframe();
  const target = `${providerSel.value}|${symbol ?? ''}|${timeframe}`;
  if (target !== extendedTarget) {
    extendedTarget = target;
    setExtended(null);
  }
  updateDownloadEnabled();
  if (!symbol || !timeframe) {
    setTargetExists(false);
    return;
  }
  targetTimer = setTimeout(() => {
    const reqId = ++targetReqId;
    lastTargetReqId = reqId;
    vscode.postMessage({
      type: 'requestTarget',
      reqId,
      provider: providerSel.value,
      broker: currentMultiBroker ? brokerSel.value : undefined,
      symbol,
      timeframe,
    });
  }, SYMINFO_DEBOUNCE_MS);
}

function onTargetInfo(exists: boolean, error?: string): void {
  setTargetError(error);
  setTargetExists(exists);
}

function setTargetError(message: string | undefined): void {
  if (message) {
    targetError = message;
    setDownMsg(message, 'err');
  } else if (targetError) {
    // Only wipe the bar's message if it was ours — a download result stays put.
    targetError = undefined;
    setDownMsg('', '');
  }
  updateDownloadEnabled();
}

/** Forget the current target (provider / broker switch): drop a pending probe
 * and any reply still in flight, and clear the fields it drives. */
function resetTarget(): void {
  if (targetTimer) clearTimeout(targetTimer);
  lastTargetReqId = ++targetReqId;
  smartFromPending = false;
  setTargetError(undefined);
  setTargetExists(false);
  extendedTarget = '';
  setExtended(null);
}

function setTargetExists(exists: boolean): void {
  const appeared = exists && !targetExists;
  targetExists = exists;
  // A live chart downloads its own history: there is nothing to truncate
  truncateLabel.hidden = !exists || liveMode !== null;
  // A hidden toggle must not carry a stale "yes", and the TUI's re-inserted
  // Truncate field always starts at No.
  if (!exists || appeared) truncateChk.checked = false;
  if (smartFromPending) {
    smartFromPending = false;
    if (!liveMode) {
      setFrom(exists ? 'continue' : extended ? EXTENDED : '365');
      fromAutoPicked = true;
    }
  }
}

timeframeSel.addEventListener('change', () => {
  timeframeCustom.hidden = timeframeSel.value !== CUSTOM;
  if (timeframeSel.value === CUSTOM) timeframeCustom.focus();
  // A timeframe change only re-checks the target file (From stays as picked) —
  // same as the TUI, where the smart default fires on wizard entry only.
  scheduleTargetProbe(false);
  persist();
});
// Probe per keystroke (debounced anyway), but only persist once the field settles.
timeframeCustom.addEventListener('input', () => scheduleTargetProbe(false));
timeframeCustom.addEventListener('change', persist);
fromSel.addEventListener('change', () => {
  fromDate.hidden = fromSel.value !== CUSTOM;
  fromAutoPicked = false;
});
toSel.addEventListener('change', () => {
  toDate.hidden = toSel.value !== CUSTOM;
});

providerSel.addEventListener('change', () => selectProvider(providerSel.value));
brokerSel.addEventListener('change', () => {
  allSymbols = [];
  positions = [];
  selected = -1;
  renderList();
  resetTarget();
  listStatus.textContent = 'Loading symbols…';
  vscode.postMessage({ type: 'selectBroker', provider: providerSel.value, broker: brokerSel.value });
  persist();
});
function updateDownloadEnabled(): void {
  downloadBtn.disabled = downloading || !selectedSymbol() || !currentTimeframe() || Boolean(targetError);
  // A live chart without a script, beside the download of a live provider's symbol
  liveChartBtn.hidden =
    liveMode !== null || !providers.find((p) => p.name === providerSel.value)?.live;
  liveChartBtn.disabled = !selectedSymbol() || !currentTimeframe();
}

function resolveFrom(): number | 'continue' | undefined {
  const v = fromSel.value;
  if (v === 'continue') return 'continue';
  if (v === CUSTOM) return dateToEpoch(fromDate.value);
  if (v === EXTENDED) {
    if (!extended) return undefined;
    return extended.hasKey ? extended.info.keyFrom : extended.info.freeFrom;
  }
  const days = Number(v);
  return Math.floor(Date.now() / 1000) - days * 86400;
}

function resolveTo(): number | undefined {
  if (toSel.value === CUSTOM) return dateToEpoch(toDate.value);
  return Math.floor(Date.now() / 1000);
}

/** `YYYY-MM-DD` (as an `input[type=date]` gives it) to epoch seconds, UTC. */
function dateToEpoch(value: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

liveChartBtn.addEventListener('click', () => {
  const symbol = selectedSymbol();
  const timeframe = currentTimeframe();
  if (!symbol || !timeframe || liveMode) return;
  vscode.postMessage({
    type: 'openLiveChart',
    provider: providerSel.value,
    broker: currentMultiBroker ? brokerSel.value : undefined,
    symbol,
    timeframe,
  });
});

downloadBtn.addEventListener('click', () => {
  const symbol = selectedSymbol();
  if (!symbol || downloading) return;
  const timeframe = currentTimeframe();
  if (!timeframe) {
    setDownMsg('Pick a timeframe.', 'err');
    return;
  }
  if (liveMode) {
    vscode.postMessage({
      type: 'startLive',
      provider: providerSel.value,
      broker: currentMultiBroker ? brokerSel.value : undefined,
      symbol,
      timeframe,
      from: fromSel.value,
      historyTrades: liveMode.strategy && historyTradesChk.checked,
    });
    return;
  }
  const from = resolveFrom();
  if (from === undefined) {
    setDownMsg('Pick a valid start date.', 'err');
    return;
  }
  const to = resolveTo();
  if (to === undefined) {
    setDownMsg('Pick a valid end date.', 'err');
    return;
  }
  downloading = true;
  updateDownloadEnabled();
  cancelBtn.hidden = false;
  progressWrap.classList.add('on');
  setDownMsg('', '');
  setProgress(0, 0, false);
  vscode.postMessage({
    type: 'download',
    provider: providerSel.value,
    broker: currentMultiBroker ? brokerSel.value : undefined,
    symbol,
    timeframe,
    from,
    to,
    truncate: targetExists && truncateChk.checked,
    extraData: !extraWrap.hidden && extraChk.checked,
  });
});

cancelBtn.addEventListener('click', () => {
  if (downloading) vscode.postMessage({ type: 'cancelDownload' });
});

function onProgress(done: number, total: number, indeterminate?: boolean): void {
  setProgress(done, total, Boolean(indeterminate));
}

function setProgress(done: number, total: number, indeterminate: boolean): void {
  if (indeterminate || total <= 0) {
    progressFill.classList.add('indeterminate');
    progressText.textContent = indeterminate ? '…' : '';
    return;
  }
  progressFill.classList.remove('indeterminate');
  const pct = Math.max(0, Math.min(100, (done / total) * 100));
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${Math.round(pct)}%`;
}

function onDownloadDone(
  symbol: string,
  bars: number,
  prefill: ExtendedHistoryResult | null,
  hasKey: boolean
): void {
  endDownload();
  let text = `Downloaded ${symbol}: ${count(bars)} bars.`;
  if (prefill && prefill.bars > 0) {
    text += ` ${count(prefill.bars)} of them came from the PyneIDE extended history.`;
    const more = prefill.available - prefill.bars;
    if (!hasKey && prefill.bars >= prefill.limit && more > 0) {
      text += ` ${count(more)} more are available with a PyneSys subscription.`;
    }
  }
  setDownMsg(text, 'ok');
  // The file exists now: re-probe so Truncate shows up for a repeat download.
  scheduleTargetProbe(false);
}

function onDownloadError(message: string): void {
  endDownload();
  setDownMsg(message, 'err');
}

function endDownload(): void {
  downloading = false;
  cancelBtn.hidden = true;
  progressWrap.classList.remove('on');
  progressFill.classList.remove('indeterminate');
  progressFill.style.width = '0%';
  progressText.textContent = '';
  updateDownloadEnabled();
}

function setDownMsg(text: string, cls: '' | 'ok' | 'err'): void {
  downMsg.textContent = text;
  downMsg.className = cls;
}

// --- misc -------------------------------------------------------------------

function persist(): void {
  vscode.postMessage({
    type: 'persist',
    provider: providerSel.value || undefined,
    broker: currentMultiBroker ? brokerSel.value || undefined : undefined,
    timeframe: currentTimeframe() || undefined,
    symbol: selectedSymbol(),
  });
}

function p2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'
  );
}

vscode.postMessage({ type: 'ready' });
