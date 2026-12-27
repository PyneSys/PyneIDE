"""PyneIDE extended history for Biquote downloads.

Biquote itself keeps only a short window of bars per interval. PyneSys keeps a
longer history of the same instruments on its CDN, and PyneIDE prefills a
Biquote download from it: the older bars come from the CDN, the newest ones from
Biquote as usual. This is a PyneIDE feature; the Biquote plugin knows nothing
about it.

The CDN keeps the bars as Biquote cuts them, on the UTC clock. The plugin builds its
4-hour and daily bars by the trading day instead, as TradingView does, so the CDN's
records go through the plugin's own rules (``pynecore_biquote.grid``) before they are
stored: the prefilled part and the plugin's part of a file follow one calendar.

The number of bars is decided by the IDE host (see ``src/data/extendedHistory.ts``)
and passed in as ``extended_history_bars``.
"""

from __future__ import annotations

import logging
import struct
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from pynecore.types.ohlcv import OHLCV

HISTORY_CDN = "https://ohlcv.pynesys.io"
EXTENDED_PROVIDER = "biquote"

_RECORD = struct.Struct("<6d")  # open time (Unix s), open, high, low, close, volume

HOURLY = "1h"
HOURLY_BARS_MOST = 25_000
"""The most hourly records a download reads to build longer bars from (1.2 MB); older
ones come from the CDN's own bars of the timeframe."""

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class HistoryTail:
    """The newest records of one CDN history file."""
    records: list[tuple[float, float, float, float, float, float]]
    total: int
    """Number of records the whole file holds."""


@dataclass
class PrefillStats:
    """What the prefill added to a download, reported back to the host."""
    bars: int = 0
    available: int = 0
    """Bars the CDN holds for the pair; above ``bars`` when the limit cut the history."""
    limit: int = 0


def fetch_tail(symbol: str, timeframe: str, bars: int, timeout: float = 30.0) -> HistoryTail | None:
    """Read the newest ``bars`` records of a CDN history file with one Range request.

    :param symbol: Biquote symbol, e.g. ``EURUSD``.
    :param timeframe: Biquote interval, e.g. ``1h``.
    :param bars: Number of newest records to read.
    :param timeout: Request timeout in seconds.
    :return: The records, or None if the CDN has no history for the pair.
    """
    import httpx  # a dependency of the Biquote plugin, so present whenever it is used

    response = httpx.get(f"{HISTORY_CDN}/v3/bars/{symbol}/{timeframe}.bin",
                         headers={"Range": f"bytes=-{bars * _RECORD.size}"},
                         timeout=timeout, follow_redirects=True)
    if response.status_code == 404:
        return None
    response.raise_for_status()
    data = response.content
    total_bytes = len(data)
    content_range = response.headers.get("content-range", "")
    if response.status_code == 206 and "/" in content_range:
        total_bytes = int(content_range.rsplit("/", 1)[1])
    assert len(data) % _RECORD.size == 0, f"Truncated history file: {len(data)} bytes"
    records = [_RECORD.unpack_from(data, offset) for offset in range(0, len(data), _RECORD.size)]
    return HistoryTail(records=records[-bars:], total=total_bytes // _RECORD.size)


def fetch_bars(provider: Any, bars: int,
               fetch: Callable[[str, str, int], HistoryTail | None]) -> HistoryTail | None:
    """The newest closed bars of the CDN history, stamped as the provider stamps its own.

    :param provider: A Biquote provider instance bound to a symbol and timeframe.
    :param bars: The most bars to return.
    :param fetch: The CDN reader.
    :return: The bars, or None if the CDN has no history for the pair.
    """
    if not hasattr(provider, "bar_grid"):  # A plugin that stores Biquote's own bars
        return fetch(provider.symbol, provider.xchg_timeframe, bars)
    from pynecore_biquote.grid import SessionGrid, build_bars, join_history
    from pynecore_biquote.rest import RestBar

    def bars_of(tail: HistoryTail | None) -> list[Any]:
        return [RestBar(int(record[0] * 1000), *record[1:], False) for record in tail.records] if tail else []

    grid = provider.bar_grid()
    if isinstance(grid, SessionGrid):
        # The CDN's weeks have a sixth daily bar, Sunday evening's
        own = fetch(provider.symbol, provider.xchg_timeframe, bars * 6 // 5 + 1 if grid.daily else bars)
        if own is None:
            return None
        hourly = fetch(provider.symbol, HOURLY, min(bars * (24 if grid.daily else 4), HOURLY_BARS_MOST))
        built = join_history(bars_of(hourly), bars_of(own), grid)
    else:
        own = fetch(provider.symbol, provider.xchg_timeframe, bars)
        if own is None:
            return None
        built = build_bars(bars_of(own), grid)
    if built and built[-1].is_open:  # The provider completes it
        built.pop()
    return HistoryTail(records=[(bar.timestamp / 1000, *bar[1:6]) for bar in built[-bars:]], total=own.total)


def install_prefill(provider: Any, bars: int,
                    fetch: Callable[[str, str, int], HistoryTail | None] = fetch_tail) -> PrefillStats:
    """Make the provider's next ``download_ohlcv`` start with the CDN history.

    :param provider: A Biquote provider instance bound to a symbol and timeframe.
    :param bars: The most bars to take from the CDN, counted from the newest one.
    :param fetch: The CDN reader (replaced in tests).
    :return: Statistics, filled in when the download runs.
    """
    original = provider.download_ohlcv
    stats = PrefillStats(limit=bars)

    def download_ohlcv(time_from: datetime, time_to: datetime,
                       on_progress: Callable[[datetime], None] | None = None,
                       limit: int | None = None, with_extra: bool = False):
        return _prefilled_download(provider, original, bars, stats, fetch, time_from, time_to,
                                   on_progress, limit, with_extra)

    provider.download_ohlcv = download_ohlcv
    return stats


def enable_live_prefill(bars: int) -> bool:
    """Prefill every download of the Biquote provider class in this process.

    The live modes download their history through PyneCore, which builds the
    provider itself; the class is patched instead of the instance. The limit is
    fixed for the life of the bridge process.

    :param bars: The most bars to take from the CDN; 0 or less leaves the class alone.
    :return: Whether the class is (now) patched.
    """
    if bars <= 0:
        return False
    try:
        from pynecore.core.plugin import load_plugin
        provider_class = load_plugin(EXTENDED_PROVIDER)
    except Exception:  # The plugin is not installed: there is nothing to prefill
        return False
    if getattr(provider_class, "_pyneide_prefill", False):
        return True
    original = provider_class.download_ohlcv

    def download_ohlcv(self: Any, time_from: datetime, time_to: datetime,
                       on_progress: Callable[[datetime], None] | None = None,
                       limit: int | None = None, with_extra: bool = False):
        bound = original.__get__(self, type(self))
        return _prefilled_download(self, bound, bars, PrefillStats(limit=bars), fetch_tail,
                                   time_from, time_to, on_progress, limit, with_extra)

    provider_class.download_ohlcv = download_ohlcv
    provider_class._pyneide_prefill = True
    return True


def _prefilled_download(provider: Any, original: Callable[..., Any], bars: int,
                        stats: PrefillStats, fetch: Callable[[str, str, int], HistoryTail | None],
                        time_from: datetime, time_to: datetime,
                        on_progress: Callable[[datetime], None] | None,
                        limit: int | None, with_extra: bool) -> Any:
    """Save the CDN bars of the window, then let the provider download what follows them.

    The CDN bars inside the requested window and after the already stored data
    are saved first. The provider then starts at the last of them, and its bars
    up to that one are dropped here: the PyneCore in-memory download replaces
    ``save_ohlcv_data`` with a collector that would keep them. A CDN failure is
    logged and the download continues with the provider alone.
    """
    try:
        tail = fetch_bars(provider, bars, fetch)
    except Exception as exc:  # The CDN is an extra: never fail the download on it
        logger.warning("Extended history is unavailable for %s %s: %s",
                       provider.symbol, provider.xchg_timeframe, exc)
        tail = None
    if tail is None:
        return original(time_from, time_to, on_progress=on_progress, limit=limit,
                        with_extra=with_extra)

    stats.available = tail.total
    from_ms = _epoch_ms(time_from)
    to_ms = _epoch_ms(time_to)
    stored_until = provider.resume_timestamp
    candles = [
        OHLCV(int(record[0] * 1000), record[1], record[2], record[3], record[4], record[5])
        for record in tail.records
        if from_ms <= record[0] * 1000 <= to_ms
        and (stored_until is None or record[0] * 1000 > stored_until)
    ]
    if not candles:
        return original(time_from, time_to, on_progress=on_progress, limit=limit,
                        with_extra=with_extra)

    if stored_until is not None and tail.records[0][0] * 1000 > stored_until:
        logger.warning("The stored data of %s %s ends before the extended history starts: "
                       "the file has a gap", provider.symbol, provider.xchg_timeframe)
    provider.save_ohlcv_data(candles)
    stats.bars = len(candles)
    boundary = candles[-1].timestamp
    last = datetime.fromtimestamp(boundary / 1000, UTC).replace(tzinfo=None)
    if on_progress is not None:
        on_progress(last)

    own_save = "save_ohlcv_data" in vars(provider)
    save = provider.save_ohlcv_data

    def save_after_boundary(data: OHLCV | list[OHLCV]) -> None:
        batch = [data] if isinstance(data, OHLCV) else data
        save([candle for candle in batch if candle.timestamp > boundary])

    provider.save_ohlcv_data = save_after_boundary
    try:
        return original(max(_naive_utc(time_from), last), time_to, on_progress=on_progress,
                        limit=limit, with_extra=with_extra)
    finally:
        if own_save:
            provider.save_ohlcv_data = save
        else:
            del provider.save_ohlcv_data


def _naive_utc(moment: datetime) -> datetime:
    return moment if moment.tzinfo is None else moment.astimezone(UTC).replace(tzinfo=None)


def _epoch_ms(moment: datetime) -> int:
    return int(_naive_utc(moment).replace(tzinfo=UTC).timestamp() * 1000)
