/**
 * PyneIDE extended history: Biquote downloads are prefilled from the PyneSys
 * history CDN (see `python/pyneide_bridge/extended_history.py`).
 *
 * Extended history is an honor-system feature. The server does not enforce
 * these limits, and we will not try to. Collecting and hosting this data takes
 * ongoing work: without a PyneSys API key you get up to 5,000 bars, and a key
 * unlocks the full history. Raising the number below works, but please don't.
 */
export const HONOR_SYSTEM_BAR_LIMIT = 5_000;

/** The history the CDN keeps per pair; what a PyneSys API key unlocks. */
export const API_KEY_BAR_LIMIT = 25_000;

/**
 * Expiry of the stored PyneSys API key: undefined when no key is stored, null
 * for a key without an expiry. Kept by `AuthService`.
 */
let keyExpiry: Date | null | undefined;
const keyListeners = new Set<() => void>();

export function setExtendedHistoryKey(expiry: Date | null | undefined): void {
  keyExpiry = expiry;
  for (const listener of keyListeners) listener();
}

/** Call `listener` whenever the stored key changes; returns the unsubscribe. */
export function onHistoryKeyChange(listener: () => void): () => void {
  keyListeners.add(listener);
  return () => keyListeners.delete(listener);
}

/** Whether a stored, unexpired PyneSys API key unlocks the full history. */
export function hasHistoryKey(now = Date.now()): boolean {
  return keyExpiry === null || (keyExpiry !== undefined && keyExpiry.getTime() > now);
}

/** The most extended-history bars a download may take. */
export function extendedHistoryBars(now = Date.now()): number {
  return hasHistoryKey(now) ? API_KEY_BAR_LIMIT : HONOR_SYSTEM_BAR_LIMIT;
}

/**
 * The environment of a bridge process that downloads live history (a live run,
 * the candle service): the limit is fixed for the life of the process.
 */
export function extendedHistoryEnv(now = Date.now()): Record<string, string> {
  return { PYNEIDE_EXTENDED_HISTORY_BARS: String(extendedHistoryBars(now)) };
}

/** What the bridge reports about the prefill of one download. */
export interface ExtendedHistoryResult {
  /** Bars taken from the CDN. */
  bars: number;
  /** Bars the CDN holds for the pair. */
  available: number;
  /** The limit the download ran with. */
  limit: number;
}

/** The provider whose downloads the extended history prefills. */
export const EXTENDED_PROVIDER = 'biquote';

const HISTORY_CDN = 'https://ohlcv.pynesys.io';
const RECORD_BYTES = 48;
const PROBE_TTL_MS = 5 * 60 * 1000;

/** TradingView timeframe -> the CDN's interval name. */
const CDN_TIMEFRAMES: Record<string, string> = {
  '1': '1m', '5': '5m', '15': '15m', '30': '30m', '60': '1h', '240': '4h', '1D': '1d', D: '1d',
};

/** How deep the extended history of one symbol + timeframe reaches. */
export interface ExtendedHistoryInfo {
  /** Bars the CDN holds. */
  total: number;
  /** First bar (epoch seconds) within the honor-system limit. */
  freeFrom: number;
  /** Bars within the honor-system limit. */
  freeBars: number;
  /** First bar (epoch seconds) within the API key limit. */
  keyFrom: number;
  /** Bars within the API key limit. */
  keyBars: number;
}

type Fetch = typeof fetch;

const probes = new Map<string, { until: number; info: Promise<ExtendedHistoryInfo | null> }>();

/**
 * Read how deep the CDN history of a pair reaches: the first record gives the
 * file size (Content-Range), and one 8-byte read per limit gives the date it
 * starts at. Resolves null when the CDN has no history for the pair.
 */
export function probeExtendedHistory(
  symbol: string,
  timeframe: string,
  fetchFn: Fetch = fetch,
  now = Date.now()
): Promise<ExtendedHistoryInfo | null> {
  const interval = CDN_TIMEFRAMES[timeframe.trim().toUpperCase()];
  if (!interval || !/^[A-Za-z0-9._-]+$/.test(symbol)) return Promise.resolve(null);
  const key = `${symbol}|${interval}`;
  const cached = probes.get(key);
  if (cached && cached.until > now) return cached.info;
  const info = readProbe(`${HISTORY_CDN}/v3/bars/${symbol}/${interval}.bin`, fetchFn);
  probes.set(key, { until: now + PROBE_TTL_MS, info });
  info.catch(() => probes.delete(key));
  return info;
}

async function readProbe(url: string, fetchFn: Fetch): Promise<ExtendedHistoryInfo | null> {
  const first = await readOpenTime(url, 0, fetchFn);
  if (!first) return null;
  const total = first.total;
  const startOf = async (bars: number): Promise<number> => {
    const index = Math.max(0, total - bars);
    if (index === 0) return first.openTime;
    const record = await readOpenTime(url, index, fetchFn);
    if (!record) throw new Error(`History CDN: record ${index} of ${url} is missing`);
    return record.openTime;
  };
  const freeBars = Math.min(total, HONOR_SYSTEM_BAR_LIMIT);
  const keyBars = Math.min(total, API_KEY_BAR_LIMIT);
  return { total, freeBars, keyBars, freeFrom: await startOf(freeBars), keyFrom: await startOf(keyBars) };
}

/** The open time of record `index` and the record count of the file, or null on 404. */
async function readOpenTime(
  url: string,
  index: number,
  fetchFn: Fetch
): Promise<{ openTime: number; total: number } | null> {
  const offset = index * RECORD_BYTES;
  const res = await fetchFn(url, { headers: { Range: `bytes=${offset}-${offset + 7}` } });
  if (res.status === 404) return null;
  if (res.status !== 206) throw new Error(`History CDN: HTTP ${res.status} for ${url}`);
  const size = Number(res.headers.get('content-range')?.split('/')[1]);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!Number.isFinite(size) || bytes.length !== 8) throw new Error(`History CDN: unexpected range reply for ${url}`);
  return { openTime: new DataView(bytes.buffer).getFloat64(0, true), total: Math.floor(size / RECORD_BYTES) };
}
