import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { verifyPineDemos } from './scripts/pine-demos.mjs';

verifyPineDemos();

const watch = process.argv.includes('--watch');
const smoke = process.argv.includes('--smoke');
const smokePinels = process.argv.includes('--smoke-pinels');
const smokePyright = process.argv.includes('--smoke-pyright');
const smokeChecker = process.argv.includes('--smoke-checker');
const smokeEdgeCorpus = process.argv.includes('--smoke-edge-corpus');
const smokeBridgeViz = process.argv.includes('--smoke-bridge-viz');
const smokeBridgeProfile = process.argv.includes('--smoke-bridge-profile');
const smokeBridgeRobustness = process.argv.includes('--smoke-bridge-robustness');
const smokeChartBreakpoints = process.argv.includes('--smoke-chart-breakpoints');
const smokeEquityNavigation = process.argv.includes('--smoke-equity-navigation');
const smokeLibraryImports = process.argv.includes('--smoke-library-imports');
const smokeBridgeSecurity = process.argv.includes('--smoke-bridge-security');
const smokeSymbolMap = process.argv.includes('--smoke-symbol-map');
const smokeReport = process.argv.includes('--smoke-report');
const smokePlugins = process.argv.includes('--smoke-plugins');
const smokeAgentSkills = process.argv.includes('--smoke-agent-skills');

const common = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
};

/** typeshed subtrees dropped from the bundled pyright (see `copyPyright`). */
const PYRIGHT_DROPPED = [path.join('typeshed-fallback', 'stubs')];

/**
 * Ship the pyright language server inside the VSIX: node_modules is
 * .vscodeignore'd, so the needed runtime files are copied under dist/pyright
 * (the CLI bundle and source maps are left out). Skipped when dist already
 * holds the same pyright version, trimmed the same way.
 *
 * `typeshed-fallback/stubs` — third-party stubs for packages that ship no
 * types of their own (requests, PyYAML, six, …) — is left out: it is 4654 of
 * the copy's 5416 files, and in the VSIX it costs ~2.5MB compressed plus
 * ~1.2MB of pure zip-entry overhead, over half the package. A Pyne script
 * imports pynecore (typed inline) and the stdlib, whose `typeshed-fallback/
 * stdlib` branch MUST stay. For anything else pyright falls back to the
 * installed package's own code (`useLibraryCodeForTypes`), and an
 * uninstalled import is a missing import with or without the stubs.
 */
function copyPyright() {
  const require = createRequire(import.meta.url);
  const srcRoot = path.dirname(require.resolve('pyright/package.json'));
  const outRoot = path.resolve('dist/pyright');
  const version = JSON.parse(fs.readFileSync(path.join(srcRoot, 'package.json'), 'utf8')).version;
  const dropped = PYRIGHT_DROPPED.map((rel) => path.join(srcRoot, 'dist', rel));
  try {
    const existing = JSON.parse(fs.readFileSync(path.join(outRoot, 'package.json'), 'utf8'));
    const trimmed = PYRIGHT_DROPPED.every((rel) => !fs.existsSync(path.join(outRoot, 'dist', rel)));
    if (existing.version === version && trimmed) return;
  } catch {
    // Missing or unreadable — copy below.
  }
  fs.rmSync(outRoot, { recursive: true, force: true });
  for (const entry of ['package.json', 'LICENSE.txt', 'langserver.index.js']) {
    fs.cpSync(path.join(srcRoot, entry), path.join(outRoot, entry));
  }
  fs.cpSync(path.join(srcRoot, 'dist'), path.join(outRoot, 'dist'), {
    recursive: true,
    filter: (src) =>
      !src.endsWith('.map') &&
      !src.endsWith(`${path.sep}pyright.js`) &&
      !dropped.some((dir) => src === dir || src.startsWith(dir + path.sep)),
  });
  console.log(`esbuild: bundled pyright ${version} into dist/pyright`);
}

/**
 * The chart page comes built from PyneUI (klinecharts inlined); the chart panel
 * and the dashboard load it from dist like the bundles built here.
 */
const chartPage = {
  source: () => createRequire(import.meta.url).resolve('@pynesys/pyne-ui/chart/chart.js'),
  target: path.resolve('dist/chart-webview.js'),
};

function copyChartPage() {
  fs.mkdirSync(path.dirname(chartPage.target), { recursive: true });
  fs.copyFileSync(chartPage.source(), chartPage.target);
}

/**
 * Copies the chart page again whenever PyneUI is updated. Polls the path, since
 * npm replaces the whole package directory, which a watcher of the file loses.
 */
function watchChartPage() {
  const source = chartPage.source();
  fs.watchFile(source, { interval: 1000 }, (now, before) => {
    // Missing while npm installs; the next poll after that reports it again
    if (!now.mtimeMs || (now.mtimeMs === before.mtimeMs && now.size === before.size)) return;
    fs.copyFile(source, chartPage.target, (error) => {
      if (error) console.error(`[ERROR] The chart page was not copied: ${error.message}`);
      else console.log('[watch] chart page copied');
    });
  });
}

const watchMarkerPlugin = {
  name: 'watch-marker',
  setup(build) {
    build.onStart(() => console.log('[watch] build started'));
    build.onEnd((result) => {
      for (const { text, location } of result.errors) {
        console.error(`[ERROR] ${text}`);
        if (location) console.error(`    ${location.file}:${location.line}:${location.column}:`);
      }
      console.log('[watch] build finished');
    });
  },
};

if (smoke) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/envSmoke.ts'],
    outfile: 'dist/env-smoke.js',
    minify: false,
  });
} else if (smokePinels) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/pineLsSmoke.ts'],
    outfile: 'dist/pinels-smoke.js',
    minify: false,
  });
} else if (smokePyright) {
  copyPyright();
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/pyrightSmoke.ts'],
    outfile: 'dist/pyright-smoke.js',
    minify: false,
  });
} else if (smokeChecker) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/checkerSmoke.ts'],
    outfile: 'dist/checker-smoke.js',
    minify: false,
  });
} else if (smokeEdgeCorpus) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/edgeCorpusSmoke.ts'],
    outfile: 'dist/edge-corpus-smoke.js',
    minify: false,
  });
} else if (smokeBridgeViz) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/bridgeVizSmoke.ts'],
    outfile: 'dist/bridge-viz-smoke.js',
    minify: false,
  });
} else if (smokeBridgeProfile) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/bridgeProfileSmoke.ts'],
    outfile: 'dist/bridge-profile-smoke.js',
    minify: false,
  });
} else if (smokeBridgeRobustness) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/bridgeRobustnessSmoke.ts'],
    outfile: 'dist/bridge-robustness-smoke.js',
    minify: false,
  });
} else if (smokeChartBreakpoints) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/chartBreakpointConditionSmoke.ts'],
    outfile: 'dist/chart-breakpoint-condition-smoke.js',
    minify: false,
  });
} else if (smokeEquityNavigation) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/equityNavigationSmoke.ts'],
    outfile: 'dist/equity-navigation-smoke.js',
    minify: false,
  });
} else if (smokeLibraryImports) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/libraryImportsSmoke.ts'],
    outfile: 'dist/library-imports-smoke.js',
    minify: false,
  });
} else if (smokeBridgeSecurity) {
  await esbuild.build({
    ...common,
    alias: { vscode: './test/smoke/securityVscodeStub.ts' },
    entryPoints: ['test/smoke/securitySmoke.ts'],
    outfile: 'dist/bridge-security-smoke.js',
    minify: false,
  });
} else if (smokeReport) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/reportSmoke.ts'],
    outfile: 'dist/report-smoke.js',
    minify: false,
  });
} else if (smokeSymbolMap) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/symbolMapSmoke.ts'],
    outfile: 'dist/symbol-map-smoke.js',
    minify: false,
  });
} else if (smokeAgentSkills) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/agentSkillsSmoke.ts'],
    outfile: 'dist/agent-skills-smoke.js',
    minify: false,
  });
} else if (smokePlugins) {
  await esbuild.build({
    ...common,
    entryPoints: ['test/smoke/pluginsSmoke.ts'],
    outfile: 'dist/plugins-smoke.js',
    minify: false,
  });
} else {
  copyPyright();

  const ctx = await esbuild.context({
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    external: ['vscode'],
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  copyChartPage();

  // OHLCV table webview bundle: browser code, no vscode API.
  const tableCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/data/webview/table.ts'],
    outfile: 'dist/ohlcv-table.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  // Input-form webview bundle: browser code, no vscode API.
  const inputsCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/workspace/webview/inputsForm.ts'],
    outfile: 'dist/inputs-form.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  // Symbol-browser webview bundle: browser code, no vscode API.
  const symbolBrowserCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/data/webview/symbolBrowser.ts'],
    outfile: 'dist/symbol-browser.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  // Symbol-map webview bundle: browser code, no vscode API.
  const symbolMapCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/data/webview/symbolMap.ts'],
    outfile: 'dist/symbol-map.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  // Plugins webview bundle: browser code, no vscode API.
  const pluginsCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/plugins/webview/plugins.ts'],
    outfile: 'dist/plugins.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  // Dashboard webview bundles: the dashboard page, and the shim each chart
  // iframe in it loads before the chart bundle. Browser code, no vscode API.
  const dashboardCtx = await esbuild.context({
    ...common,
    entryPoints: {
      'dashboard-webview': 'src/dashboard/webview/main.ts',
      'dashboard-frame': 'src/dashboard/webview/frame.ts',
    },
    outdir: 'dist',
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: !watch,
    plugins: watch ? [watchMarkerPlugin] : [],
  });

  if (watch) {
    await ctx.watch();
    await dashboardCtx.watch();
    await tableCtx.watch();
    await inputsCtx.watch();
    await symbolBrowserCtx.watch();
    await symbolMapCtx.watch();
    await pluginsCtx.watch();
    watchChartPage();
    console.log('esbuild: watching...');
  } else {
    await ctx.rebuild();
    await dashboardCtx.rebuild();
    await dashboardCtx.dispose();
    await tableCtx.rebuild();
    await inputsCtx.rebuild();
    await symbolBrowserCtx.rebuild();
    await symbolMapCtx.rebuild();
    await pluginsCtx.rebuild();
    await ctx.dispose();
    await tableCtx.dispose();
    await inputsCtx.dispose();
    await symbolBrowserCtx.dispose();
    await symbolMapCtx.dispose();
    await pluginsCtx.dispose();
  }
}
