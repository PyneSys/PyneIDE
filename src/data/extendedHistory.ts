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

export function setExtendedHistoryKey(expiry: Date | null | undefined): void {
  keyExpiry = expiry;
}

/** Whether a stored, unexpired PyneSys API key unlocks the full history. */
export function hasHistoryKey(now = Date.now()): boolean {
  return keyExpiry === null || (keyExpiry !== undefined && keyExpiry.getTime() > now);
}

/** The most extended-history bars a download may take. */
export function extendedHistoryBars(now = Date.now()): number {
  return hasHistoryKey(now) ? API_KEY_BAR_LIMIT : HONOR_SYSTEM_BAR_LIMIT;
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
