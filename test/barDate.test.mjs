import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/data/barDate.ts'], bundle: true, platform: 'node', format: 'esm', write: false,
});
const { barDate } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);

test('a daily bar is named by its trading day, any other by its UTC date', () => {
  const sunday = Date.parse('2026-12-20T22:00Z');
  assert.equal(barDate(sunday, '1D', 'America/New_York'), '2026-12-21');
  assert.equal(barDate(sunday, '240', 'America/New_York'), '2026-12-20');
  assert.equal(barDate(Date.parse('2026-12-23T14:30Z'), '1D', 'America/New_York'), '2026-12-23');
  assert.equal(barDate(Date.parse('2026-12-23T00:00Z'), '1D', 'UTC'), '2026-12-23');
  assert.equal(barDate(sunday), '2026-12-20');
  assert.equal(barDate(sunday, '1D', 'Not/AZone'), '2026-12-20');
});
