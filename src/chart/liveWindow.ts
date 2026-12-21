/**
 * A live chart keeps at most {@link LIVE_MAX_BARS} bars: the oldest ones are
 * dropped, {@link LIVE_TRIM_BARS} at a time, so the chart reloads its data once
 * every that many bars instead of on every new one.
 */
import type { ChartEvent, ChartInMessage, ChartStream } from '@pynesys/pyne-ui/chart';

export const LIVE_MAX_BARS = 20_000;
export const LIVE_TRIM_BARS = 1_000;

/** How many bars to drop from the front of a live chart holding `length` bars. */
export function liveTrimCount(length: number): number {
  return length > LIVE_MAX_BARS ? length - (LIVE_MAX_BARS - LIVE_TRIM_BARS) : 0;
}

/** Record an event in the chart's stream and keep a live chart within its bar
 * limit; the chart page messages it becomes. */
export function applyWithinLimit(stream: ChartStream, event: ChartEvent): ChartInMessage[] {
  const messages = stream.apply(event);
  if (event.e !== 'bars' || !stream.snap?.start.live) return messages;
  return [...messages, ...stream.dropOldest(liveTrimCount(stream.snap.bars.length))];
}
