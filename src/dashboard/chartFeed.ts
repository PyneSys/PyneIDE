/**
 * What a dashboard chart draws, put together from its candles and its scripts'
 * runs so that a script can join, change or leave while the others keep running.
 *
 * Every source's events are kept as a chart snapshot. A script that is added or
 * changed runs while the chart goes on as it was; once every such script is
 * live (or stopped), a new `ChartComposer` takes what the sources sent so far and
 * the chart is drawn again, in one go.
 */
import { ChartStream, type ChartEvent } from '@pynesys/pyne-ui/chart';
import { ChartComposer } from '@pynesys/pyne-ui/dashboard';

/** A chart with more bars than this does not keep its sources' events, so a
 * change of its scripts starts the whole chart again. */
export const MAX_KEPT_BARS = 60_000;

/** One run of a script, and what it sent. */
export class ScriptFeed {
  readonly record = new ChartStream();
  /** The run is live or over: the chart need not wait for it. */
  settled = false;
  /** The run ended or failed. */
  over = false;

  constructor(readonly id: string) {}
}

export interface ChartFeedCallbacks {
  /** The merged stream; a `start` begins it anew. */
  emit: (event: ChartEvent) => void;
  /** Schedules a callback (a timer; synchronous in tests). */
  schedule?: (callback: () => void, ms: number) => void;
}

export class ChartFeed {
  private readonly candles = new ChartStream();
  private candlesSettled = false;
  private composer: ChartComposer | undefined;
  /** The chart's scripts, in order. */
  private ids: string[] = [];
  /** The runs the chart draws, by script id. */
  private readonly active = new Map<string, ScriptFeed>();
  /** Runs of added or changed scripts, until every one of them has settled. */
  private readonly pending = new Map<string, ScriptFeed>();
  private kept = true;

  constructor(private readonly callbacks: ChartFeedCallbacks) {}

  /** The chart draws its candles, with the scripts that are in. */
  isLive(): boolean {
    return this.composer?.isLive() === true;
  }

  /** Whether the scripts can still change without starting the chart again. */
  canChange(): boolean {
    return this.kept;
  }

  /** The chart's scripts from now on: the runs of the others leave it at once. */
  setScripts(ids: string[]): void {
    const drawn = this.drawnIds();
    this.ids = ids;
    for (const runs of [this.pending, this.active]) {
      for (const id of [...runs.keys()]) if (!ids.includes(id)) runs.delete(id);
    }
    const switched = this.trySwitch();
    if (!switched && this.composer && this.drawnIds().join('\n') !== drawn.join('\n')) this.compose();
  }

  /** The scripts the chart draws, in the order of its panes. */
  private drawnIds(): string[] {
    return this.ids.filter((id) => this.active.has(id));
  }

  /** A new run of script `id`. The run it replaces has been stopped; what that
   * one drew stays on the chart until the new one is in. */
  addRun(id: string): ScriptFeed {
    const before = this.active.get(id);
    if (before && !before.over) this.script(before, { e: 'end', bars: 0, cancelled: true });
    const feed = new ScriptFeed(id);
    this.pending.set(id, feed);
    return feed;
  }

  /** An event of the candles. */
  base(event: ChartEvent): void {
    if (this.kept) this.candles.apply(event);
    this.composer?.base(event);
    if (event.e === 'live' || event.e === 'end') {
      this.candlesSettled = true;
      this.trySwitch();
    } else if (event.e === 'bars') {
      this.limitRecords();
    }
  }

  /** An event of a script's run; one of a run that left the chart is dropped. */
  script(feed: ScriptFeed, event: ChartEvent): void {
    const pending = this.pending.get(feed.id) === feed;
    const active = this.active.get(feed.id) === feed;
    if ((!pending && !active) || feed.over) return;
    if (this.kept) feed.record.apply(event);
    if (event.e === 'error' || event.e === 'end') feed.over = true;
    if (active) this.composer?.slot(feed.id, event);
    if (event.e === 'live' || feed.over) feed.settled = true;
    if (pending) this.trySwitch();
  }

  /** Once the candles and every new run are in, draw the chart with them; true when it was drawn. */
  private trySwitch(): boolean {
    if (!this.candlesSettled || (this.composer && !this.pending.size)) return false;
    if ([...this.pending.values()].some((feed) => !feed.settled)) return false;
    for (const [id, feed] of this.pending) this.active.set(id, feed);
    this.pending.clear();
    this.compose();
    return true;
  }

  /** Draw the chart anew from what the candles and the active runs sent so far. */
  private compose(): void {
    const feeds = this.drawnIds().map((id) => this.active.get(id)!);
    const { schedule } = this.callbacks;
    const composer: ChartComposer = new ChartComposer(feeds.map(({ id }) => ({ id })), {
      emit: (event) => {
        if (this.composer === composer) this.callbacks.emit(event);
      },
      schedule: schedule && ((callback, ms) => schedule(() => {
        if (this.composer === composer) callback();
      }, ms)),
    });
    this.composer = composer;
    for (const feed of feeds) {
      for (const event of recorded(feed.record)) composer.slot(feed.id, event);
      // A run that ended before its start has no snapshot to tell it
      if (feed.over) composer.slot(feed.id, { e: 'end', bars: 0, cancelled: true });
    }
    for (const event of recorded(this.candles)) composer.base(event);
    this.limitRecords();
  }

  private limitRecords(): void {
    if (!this.kept || !this.composer || this.pending.size) return;
    if ((this.candles.snap?.bars.length ?? 0) <= MAX_KEPT_BARS) return;
    this.kept = false;
    this.candles.snap = undefined;
    for (const feed of this.active.values()) feed.record.snap = undefined;
  }
}

/** The events that make a source's snapshot, as the source would send them now. */
function recorded({ snap }: ChartStream): ChartEvent[] {
  if (!snap) return [];
  const events: ChartEvent[] = [snap.start];
  if (snap.plotKeys.length) events.push({ e: 'plotKeys', keys: snap.plotKeys });
  if (snap.plotMeta.size) events.push({ e: 'plotMeta', metas: [...snap.plotMeta.values()] });
  if (snap.bars.length) events.push({ e: 'bars', d: [...snap.bars] });
  if (snap.colors.length) events.push({ e: 'colors', d: [...snap.colors] });
  if (snap.drawings.size) events.push({ e: 'drawings', d: [...snap.drawings.values()] });
  if (snap.trades.length) events.push({ e: 'trades', d: [...snap.trades] });
  if (snap.openTrades.length) events.push({ e: 'openTrades', d: snap.openTrades });
  if (snap.stats) events.push({ e: 'stats', d: snap.stats });
  if (snap.feedStatus) events.push(snap.feedStatus);
  if (snap.tick) events.push(snap.tick);
  if (snap.live) events.push({ e: 'live' });
  if (snap.ended) events.push({ e: 'end', ...snap.ended });
  return events;
}
