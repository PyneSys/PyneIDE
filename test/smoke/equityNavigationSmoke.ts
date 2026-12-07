import assert from 'node:assert/strict';
import type { TradeRecord } from '../../src/run/bridgeClient';
import {
  axisTicks,
  calculateEquitySummary,
  equityPointAtX,
  formatAxis,
} from '../../src/chart/webview/equityCurve';
import { tradeAtTimestamp } from '../../src/chart/webview/tradeNavigation';

// The x axis runs by bar: the 800-unit gap before the last point (a weekend)
// takes no more width than the 100-unit step before it.
const points = calculateEquitySummary([
  { timestamp: 100, equity: 1000 },
  { timestamp: 120, equity: null },
  { timestamp: 200, equity: 980 },
  { timestamp: 1000, equity: 1040 },
], 1000)!.points;
assert.deepEqual(points.map((p) => p.index), [0, 1, 2]);
assert.equal(equityPointAtX([], 10, 900), undefined);
assert.equal(equityPointAtX(points, -10, 900), points[0]);
assert.equal(equityPointAtX(points, 200, 900), points[0]);
assert.equal(equityPointAtX(points, 250, 900), points[1]);
assert.equal(equityPointAtX(points, 640, 900), points[1]);
assert.equal(equityPointAtX(points, 700, 900), points[2]);
assert.equal(equityPointAtX(points, 10000, 900), points[2]);
assert.equal(equityPointAtX([points[1]], 300, 900), points[1]);

const dense = Array.from({ length: 100000 }, (_, i) => ({ index: i, timestamp: i, equity: i, pnl: i }));
assert.equal(equityPointAtX(dense, 510, 1000), dense[50000]);
assert.equal(equityPointAtX(dense, 500, 1000), dense[49000]);

// Round grid values, labelled with the precision their step needs
assert.deepEqual(axisTicks(-28.2, 44.1), { values: [-20, 0, 20, 40], step: 20 });
assert.deepEqual(axisTicks(-0.37, 0.12).values, [-0.3, -0.2, -0.1, 0, 0.1]);
assert.deepEqual(axisTicks(-4.8, 0.4), { values: [-4, -3, -2, -1, 0], step: 1 });
assert.deepEqual(axisTicks(0, 9), { values: [0, 2.5, 5, 7.5], step: 2.5 });
assert.deepEqual(axisTicks(5, 5), { values: [5], step: 0 });
assert.ok(axisTicks(-0.37, 0.12).values.every((v) => !Object.is(v, -0)));
assert.equal(formatAxis(20, 20), '+20');
assert.equal(formatAxis(-20, 20), '−20');
assert.equal(formatAxis(0, 20), '0');
assert.equal(formatAxis(7.5, 2.5), '+7.5');
assert.equal(formatAxis(-0.25, 0.25), '−0.25');
assert.equal(formatAxis(12_500, 2_500), '+12.5K');
assert.equal(formatAxis(2_000_000, 500_000), '+2.0M');
assert.equal(formatAxis(2_000, 500), '+2000');

function trade(entryTime: number, exitTime: number): TradeRecord {
  return {
    entryId: 'entry', entryBar: 0, entryTime, entryPrice: 10, entryComment: null,
    exitId: 'exit', exitBar: 0, exitTime, exitPrice: 11, exitComment: null,
    size: 1, commission: 0, profit: 1, profitPct: 10, cumProfit: 1, cumProfitPct: 10,
  };
}

const trades = [trade(100, 200), trade(400, 500), trade(700, 0)];
assert.equal(tradeAtTimestamp([], 150), undefined);
assert.equal(tradeAtTimestamp(trades, 50), 0);
assert.equal(tradeAtTimestamp(trades, 180), 0);
assert.equal(tradeAtTimestamp(trades, 200), 0);
assert.equal(tradeAtTimestamp(trades, 260), 0);
assert.equal(tradeAtTimestamp(trades, 350), 1);
assert.equal(tradeAtTimestamp(trades, 450), 1);
assert.equal(tradeAtTimestamp(trades, 900), 2);
assert.equal(tradeAtTimestamp([trades[2], trades[1], trades[0]], 450), 1);
assert.equal(tradeAtTimestamp([trade(200, 300), trade(100, 200)], 200), 1);
assert.equal(tradeAtTimestamp([trade(100, 800), trade(300, 500)], 450), 1);
assert.equal(tradeAtTimestamp([trade(0, 0), trade(NaN, 0)], 100), undefined);

console.log('equity cursor and trade navigation smoke passed');
