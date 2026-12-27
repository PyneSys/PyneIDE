"""Unit tests of the bridge's extended-history prefill (no network).

Run with a Python that has pynecore: ``python test/extended_history_test.py``.
"""
from datetime import UTC, datetime
from importlib.util import find_spec
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))

from pynecore.types.ohlcv import OHLCV  # noqa: E402
from pyneide_bridge import extended_history  # noqa: E402
from pyneide_bridge.extended_history import HistoryTail, install_prefill  # noqa: E402
from unittest import mock  # noqa: E402

HOUR = 3600


def record(t: float, price: float = 1.0):
    return (t, price, price + 0.5, price - 0.5, price, 10.0)


def naive(seconds: float) -> datetime:
    return datetime.fromtimestamp(seconds, UTC).replace(tzinfo=None)


class Provider:
    """The slice of a provider the prefill touches; its own bars are fixed open times."""

    def __init__(self, own: list[float], resume_ms: int | None = None):
        self.symbol = 'EURUSD'
        self.xchg_timeframe = '1h'
        self.resume_timestamp = resume_ms
        self.saved: list = []
        self.own = own
        self.calls: list[tuple[datetime, datetime]] = []

    def save_ohlcv_data(self, data):
        boundary = self.resume_timestamp
        self.saved.extend(c for c in data if boundary is None or c.timestamp > boundary)

    def download_ohlcv(self, time_from, time_to, on_progress=None, limit=None, with_extra=False):
        self.calls.append((time_from, time_to))
        start_ms = int(time_from.replace(tzinfo=UTC).timestamp() * 1000)
        self.save_ohlcv_data([OHLCV(int(t * 1000), 2.0, 2.5, 1.5, 2.0, 1.0)
                              for t in self.own if t * 1000 >= start_ms])


class PrefillTests(unittest.TestCase):
    def test_cdn_bars_come_first_and_the_provider_continues_after_them(self):
        cdn = [record(t * HOUR) for t in range(100, 110)]
        provider = Provider(own=[108 * HOUR, 109 * HOUR, 110 * HOUR, 111 * HOUR])
        fetched = []

        def fetch(symbol, timeframe, bars):
            fetched.append((symbol, timeframe, bars))
            return HistoryTail(records=cdn, total=len(cdn))

        stats = install_prefill(provider, 5000, fetch=fetch)
        progress = []
        provider.download_ohlcv(naive(0), naive(200 * HOUR), on_progress=progress.append)

        self.assertEqual(fetched, [('EURUSD', '1h', 5000)])
        times = [c.timestamp // 1000 for c in provider.saved]
        self.assertEqual(times, [t * HOUR for t in range(100, 112)])
        # The overlap (108, 109) is the CDN's, the provider adds only what follows
        self.assertEqual([c.open for c in provider.saved][8:10], [1.0, 1.0])
        self.assertEqual(provider.calls, [(naive(109 * HOUR), naive(200 * HOUR))])
        self.assertEqual(progress, [naive(109 * HOUR)])
        self.assertEqual((stats.bars, stats.available, stats.limit), (10, 10, 5000))

    def test_only_bars_inside_the_window_and_after_the_stored_data_are_written(self):
        cdn = [record(t * HOUR) for t in range(100, 110)]
        provider = Provider(own=[], resume_ms=103 * HOUR * 1000)
        stats = install_prefill(provider, 5000,
                                fetch=lambda *_: HistoryTail(records=cdn, total=40))
        provider.download_ohlcv(naive(102 * HOUR), naive(107 * HOUR))

        self.assertEqual([c.timestamp // 1000 for c in provider.saved],
                         [t * HOUR for t in range(104, 108)])
        self.assertEqual((stats.bars, stats.available), (4, 40))

    def test_a_cdn_failure_leaves_the_download_to_the_provider(self):
        provider = Provider(own=[5 * HOUR, 6 * HOUR])

        def fail(*_):
            raise OSError('offline')

        with self.assertLogs('pyneide_bridge.extended_history', level='WARNING'):
            stats = install_prefill(provider, 5000, fetch=fail)
            provider.download_ohlcv(naive(0), naive(10 * HOUR))
        self.assertEqual([c.timestamp // 1000 for c in provider.saved], [5 * HOUR, 6 * HOUR])
        self.assertEqual(provider.calls, [(naive(0), naive(10 * HOUR))])
        self.assertEqual(stats.bars, 0)

    def test_a_pair_missing_from_the_cdn_is_not_an_error(self):
        provider = Provider(own=[5 * HOUR])
        stats = install_prefill(provider, 5000, fetch=lambda *_: None)
        provider.download_ohlcv(naive(0), naive(10 * HOUR))
        self.assertEqual(len(provider.saved), 1)
        self.assertEqual((stats.bars, stats.available), (0, 0))

    def test_an_in_memory_collector_gets_no_duplicate_at_the_seam(self):
        """PyneCore's in-memory download swaps in a collector that ignores resume_timestamp."""
        cdn = [record(t * HOUR) for t in range(100, 110)]
        provider = Provider(own=[109 * HOUR, 110 * HOUR])
        collected = []
        provider.save_ohlcv_data = lambda data: collected.extend(data)
        install_prefill(provider, 5000, fetch=lambda *_: HistoryTail(records=cdn, total=10))
        provider.download_ohlcv(naive(0), naive(200 * HOUR))
        self.assertEqual([c.timestamp // 1000 for c in collected],
                         [t * HOUR for t in range(100, 111)])
        self.assertIn('save_ohlcv_data', vars(provider))

    def test_the_live_modes_patch_the_provider_class_once(self):
        class Biquote(Provider):
            def __init__(self):
                super().__init__(own=[109 * HOUR, 110 * HOUR])

        cdn = HistoryTail(records=[record(t * HOUR) for t in range(100, 110)], total=10)
        with mock.patch('pynecore.core.plugin.load_plugin', return_value=Biquote), \
                mock.patch.object(extended_history, 'fetch_tail', return_value=cdn) as fetch:
            self.assertFalse(extended_history.enable_live_prefill(0))
            self.assertTrue(extended_history.enable_live_prefill(5000))
            self.assertTrue(extended_history.enable_live_prefill(5000))
            provider = Biquote()
            provider.download_ohlcv(naive(0), naive(200 * HOUR))
        fetch.assert_called_once_with('EURUSD', '1h', 5000)
        self.assertEqual([c.timestamp // 1000 for c in provider.saved],
                         [t * HOUR for t in range(100, 111)])
        self.assertNotIn('save_ohlcv_data', vars(provider))


@unittest.skipUnless(find_spec('pynecore_biquote') and find_spec('pynecore_biquote.grid'),
                     'needs the Biquote plugin')
class TradingDayTests(unittest.TestCase):
    """The CDN's UTC bars become the plugin's trading days."""

    @staticmethod
    def fetch_from(records: dict[str, list]):
        def fetch(_symbol, timeframe, bars):
            return HistoryTail(records=records[timeframe][-bars:], total=len(records[timeframe]))
        return fetch

    @staticmethod
    def provider(symbol: str, timeframe: str):
        from pynecore_biquote.config import BiquoteConfig
        from pynecore_biquote.provider import Biquote
        return Biquote(symbol=symbol, timeframe=timeframe, config=BiquoteConfig())

    def stamps(self, tail) -> list[str]:
        return [f'{naive(r[0]):%a %m-%d %H:%M}' for r in tail.records]

    def test_a_forex_day_is_built_from_hours_and_sunday_joins_monday(self):
        at = lambda text: datetime.fromisoformat(text).replace(tzinfo=UTC).timestamp()
        days = [record(at(f'2026-12-{day}')) for day in ('11', '13', '14', '15', '16')]
        hours = [record(t) for t in range(int(at('2026-12-14T22:00')), int(at('2026-12-16T10:00')), HOUR)]
        tail = extended_history.fetch_bars(self.provider('EURUSD', '1D'), 5000,
                                           self.fetch_from({'1d': days, '1h': hours}))
        # Wednesday's day is not over: the provider brings it
        self.assertEqual(self.stamps(tail), ['Thu 12-10 22:00', 'Sun 12-13 22:00', 'Mon 12-14 22:00'])
        self.assertEqual([r[5] for r in tail.records], [10.0, 20.0, 240.0])

    def test_the_limit_counts_the_built_bars(self):
        at = datetime(2026, 12, 14, 22, tzinfo=UTC).timestamp()
        hours = [record(at + n * HOUR) for n in range(72)]
        days = [record(at + 2 * HOUR + n * 24 * HOUR) for n in range(3)]
        tail = extended_history.fetch_bars(self.provider('EURUSD', '1D'), 2,
                                           self.fetch_from({'1d': days, '1h': hours}))
        self.assertEqual(self.stamps(tail), ['Tue 12-15 22:00', 'Wed 12-16 22:00'])

    def test_a_share_day_starts_at_the_exchange_open(self):
        day = datetime(2026, 12, 23, tzinfo=UTC).timestamp()
        tail = extended_history.fetch_bars(self.provider('NVDA', '1D'), 5000, self.fetch_from({'1d': [record(day)]}))
        self.assertEqual(self.stamps(tail), ['Wed 12-23 14:30'])


if __name__ == '__main__':
    unittest.main()
