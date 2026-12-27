/**
 * The date a bar is named by in the lists of data files.
 */
const HOUR_MS = 3_600_000;

/**
 * Date of a bar as `YYYY-MM-DD`. A daily or longer bar has the date of its trading
 * day: a market that opens in the evening (forex at 17:00 New York) trades for the
 * next day, so its Monday bar is stamped on Sunday. Any other bar has its UTC date.
 */
export function barDate(tsMs: number, period?: string, timezone?: string): string {
  let shown = tsMs;
  if (period && timezone && /^\d*[DWM]$/.test(period)) {
    try {
      const local: Record<string, number> = {};
      const format = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric',
      });
      for (const { type, value } of format.formatToParts(tsMs)) local[type] = Number(value);
      const opensInTheEvening = local.hour >= 12;
      shown = Date.UTC(local.year, local.month - 1, local.day) + (opensInTheEvening ? 24 * HOUR_MS : 0);
    } catch {
      // A time zone Node does not know: the UTC date is the best there is.
    }
  }
  return new Date(shown).toISOString().slice(0, 10);
}
