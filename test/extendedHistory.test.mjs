import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundled = await build({
  entryPoints: [new URL('../src/data/extendedHistory.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});

function load() {
  const module = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, require, Date, Promise, Error });
  return module.exports;
}

/** A CDN file of `total` records whose open times are 1000 + index * 60. */
function cdn(total, { status } = {}) {
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push({ url, range: init.headers.Range });
    if (status) return new Response(null, { status });
    const start = Number(/bytes=(\d+)-/.exec(init.headers.Range)[1]);
    const index = start / 48;
    const body = new ArrayBuffer(8);
    new DataView(body).setFloat64(0, 1000 + index * 60, true);
    return new Response(body, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${start + 7}/${total * 48}` },
    });
  };
  return { fetchFn, requests };
}

test('without a key the honor-system limit applies, an unexpired key unlocks the full history', () => {
  const m = load();
  assert.equal(m.extendedHistoryBars(), 5000);
  m.setExtendedHistoryKey(null);
  assert.equal(m.extendedHistoryBars(), 25000);
  m.setExtendedHistoryKey(new Date(Date.now() + 60_000));
  assert.equal(m.hasHistoryKey(), true);
  assert.equal(m.hasHistoryKey(Date.now() + 120_000), false);
  m.setExtendedHistoryKey(undefined);
  assert.equal(m.extendedHistoryBars(), 5000);
});

test('key changes reach the listeners until they unsubscribe', () => {
  const m = load();
  let calls = 0;
  const unsubscribe = m.onHistoryKeyChange(() => calls++);
  m.setExtendedHistoryKey(null);
  unsubscribe();
  m.setExtendedHistoryKey(undefined);
  assert.equal(calls, 1);
});

test('the probe reads the size and the first bar inside each limit', async () => {
  const m = load();
  const { fetchFn, requests } = cdn(25000);
  const info = await m.probeExtendedHistory('EURUSD', '60', fetchFn);
  assert.deepEqual({ ...info }, {
    total: 25000, freeBars: 5000, keyBars: 25000, freeFrom: 1000 + 20000 * 60, keyFrom: 1000,
  });
  assert.equal(requests[0].url, 'https://ohlcv.pynesys.com/v3/bars/EURUSD/1h.bin');
  assert.deepEqual(requests.map((r) => r.range), ['bytes=0-7', `bytes=${20000 * 48}-${20000 * 48 + 7}`]);
});

test('a short history is all free, and a probe is cached per pair', async () => {
  const m = load();
  const { fetchFn, requests } = cdn(1200);
  const info = await m.probeExtendedHistory('XAUUSD', '1D', fetchFn);
  assert.deepEqual({ ...info }, { total: 1200, freeBars: 1200, keyBars: 1200, freeFrom: 1000, keyFrom: 1000 });
  await m.probeExtendedHistory('XAUUSD', 'D', fetchFn);
  assert.equal(requests.length, 1);
});

test('a pair the CDN does not have, or a timeframe it does not keep, has no extended history', async () => {
  const m = load();
  assert.equal(await m.probeExtendedHistory('NOPE', '60', cdn(0, { status: 404 }).fetchFn), null);
  const { fetchFn, requests } = cdn(100);
  assert.equal(await m.probeExtendedHistory('EURUSD', '1W', fetchFn), null);
  assert.equal(await m.probeExtendedHistory('../x', '60', fetchFn), null);
  assert.equal(requests.length, 0);
});
