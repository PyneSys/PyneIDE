import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build } from 'esbuild';

const bundled = await build({
  entryPoints: ['src/api/accessPanel.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['vscode'],
});
const module = { exports: {} };
const require = createRequire(import.meta.url);
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(
  (name) => name === 'vscode' ? { env: { uiKind: 2 }, UIKind: { Desktop: 1 } } : require(name),
  module, module.exports
);
const panel = Object.create(module.exports.PineAccessPanel.prototype);
const plan = {
  name: 'Seed', priceDisplay: '$8', hourlyLimit: 1, dailyLimit: 5,
  maxScriptSizeKB: 25, apiKeys: 1, description: '', primary: false,
};

test('pricing SVG is displayed as a theme-colored image, not inline markup', () => {
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="currentColor"><path d="M2 2L20 20"/></svg>';
  panel.plans = [{ ...plan, icon }];
  const html = panel.html(panel.plansHtml(), 1);
  const match = html.match(/mask-image: url\('data:image\/svg\+xml;base64,([^']+)'\)/);
  assert.ok(match);
  assert.equal(Buffer.from(match[1], 'base64').toString('utf8'), icon);
  assert.ok(!html.includes(icon));
  assert.match(html, /img-src data:/);
  assert.match(html, /background: currentColor/);
});

test('missing icons and older text icons do not break pricing cards', () => {
  panel.plans = [plan, { ...plan, name: 'Sprout', icon: '🌱' }];
  const html = panel.plansHtml();
  assert.match(html, /class="plan-name">Seed</);
  assert.match(html, /aria-hidden="true">🌱<\/span> Sprout/);
});
