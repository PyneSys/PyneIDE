"""PyneIDE extended history for Biquote downloads.

Biquote itself keeps only a short window of bars per interval. PyneSys keeps a
longer history of the same instruments on its CDN, and PyneIDE prefills a
Biquote download from it: the older bars come from the CDN, the newest ones from
Biquote as usual. This is a PyneIDE feature; the Biquote plugin knows nothing
about it.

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

HISTORY_CDN = "https://ohlcv.pynesys.com"
EXTENDED_PROVIDER = "biquote"

_RECORD = struct.Struct("<6d")  # open time (Unix s), open, high, low, close, volume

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


def install_prefill(provider: Any, bars: int,
                    fetch: Callable[[str, str, int], HistoryTail | None] = fetch_tail) -> PrefillStats:
    """Make the provider's next ``download_ohlcv`` start with the CDN history.

    The CDN bars inside the requested window and after the already stored data are
    saved first; the provider then downloads only what follows the last of them. A
    CDN failure is logged and the download continues with the provider alone.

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
        try:
            tail = fetch(provider.symbol, provider.xchg_timeframe, bars)
        except Exception as exc:  # The CDN is an extra: never fail the download on it
            logger.warning("Extended history is unavailable for %s %s: %s",
                           provider.symbol, provider.xchg_timeframe, exc)
            tail = None
        if tail is not None:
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
            if candles:
                if stored_until is not None and tail.records \
                        and tail.records[0][0] * 1000 > stored_until:
                    logger.warning("The stored data of %s %s ends before the extended history "
                                   "starts: the file has a gap", provider.symbol,
                                   provider.xchg_timeframe)
                provider.save_ohlcv_data(candles)
                stats.bars = len(candles)
                last_ms = candles[-1].timestamp
                # The provider's own bars up to here are already stored
                provider.resume_timestamp = last_ms
                last = datetime.fromtimestamp(last_ms / 1000, UTC).replace(tzinfo=None)
                if on_progress is not None:
                    on_progress(last)
                time_from = max(_naive_utc(time_from), last)
        return original(time_from, time_to, on_progress=on_progress, limit=limit,
                        with_extra=with_extra)

    provider.download_ohlcv = download_ohlcv
    return stats


def _naive_utc(moment: datetime) -> datetime:
    return moment if moment.tzinfo is None else moment.astimezone(UTC).replace(tzinfo=None)


def _epoch_ms(moment: datetime) -> int:
    return int(_naive_utc(moment).replace(tzinfo=UTC).timestamp() * 1000)
