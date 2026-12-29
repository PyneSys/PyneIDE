import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents: [
      "export * from './src/chart/scriptStyles';",
      "export { sameValues } from './src/workspace/inputsMessages';",
      "export { InputsViewManager } from './src/workspace/inputsView';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false,
});

class EventEmitter {
  listeners = new Set();
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}

const RED = { plots: { Plot: { colors: { '#2962FFFF': '#FF0000FF' } } } };
const PLOTS = [{ id: 'Plot', title: 'Plot', kind: 'line', visible: true, colors: [] }];
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The modules on a VS Code stub with an empty workspace, with the messages the form panel got. */
function load(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pyneide-style-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const posted = [];
  const panel = {
    webview: {
      asWebviewUri: (uri) => uri.fsPath,
      postMessage: async (message) => { posted.push(plain(message)); },
      onDidReceiveMessage: (listener) => { panel.receive = listener; },
    },
    onDidDispose: (listener) => { panel.close = listener; },
    reveal() {},
  };
  const uri = (fsPath) => ({ fsPath, toString: () => fsPath });
  const vscode = {
    EventEmitter,
    ViewColumn: { Beside: -2 },
    Uri: { joinPath: (base, ...parts) => uri([base.fsPath, ...parts].join('/')), file: uri },
    workspace: {
      getWorkspaceFolder: () => ({ uri: uri(root) }),
      getConfiguration: () => ({ get: () => '.' }),
    },
    window: { createWebviewPanel: () => panel, showInformationMessage: async () => undefined },
  };
  const module = { exports: {} };
  vm.runInNewContext(bundled.outputFiles[0].text, {
    module, exports: module.exports, process, Buffer, console, setTimeout, clearTimeout, URL,
    require: (name) => (name === 'vscode' ? vscode : require(name)),
  });
  const stored = new Map();
  const state = { get: (key, fallback) => stored.get(key) ?? fallback, update: async (key, value) => { stored.set(key, value); } };
  return { ...module.exports, state, stored, panel, posted, uri, script: path.join(root, 'a.py') };
}

test('a script style is kept by chart key until it is the script\'s own again', async (t) => {
  const { ScriptStyles, state, stored } = load(t);
  const styles = new ScriptStyles(state);
  const changed = [];
  styles.onDidChangeStyle((key) => changed.push(key));
  await styles.setStyle('/a.pine', RED);
  await styles.setStyle('/b.pine', RED);
  assert.deepEqual(plain(new ScriptStyles(state).style('/a.pine')), RED);
  await styles.setStyle('/a.pine', {});
  assert.deepEqual(plain(styles.style('/a.pine')), {});
  assert.deepEqual([...stored.values()].map(plain), [{ '/b.pine': RED }]);
  assert.deepEqual(changed, ['/a.pine', '/b.pine', '/a.pine']);
});

test('a save of the values the form was filled with changes only the style', (t) => {
  const { sameValues } = load(t);
  const payload = {
    script: 'x',
    inputs: [{ name: 'length', defval: 9 }, { name: 'source', defval: 'close' }],
    values: { length: 5 },
    properties: { pyramiding: { default: 0, value: 2 } },
  };
  assert.equal(sameValues(payload, { length: 5, source: 'close' }, { pyramiding: 2 }), true);
  assert.equal(sameValues(payload, { length: 9, source: 'close' }, { pyramiding: 2 }), false);
  assert.equal(sameValues(payload, { length: 5, source: 'close' }, { pyramiding: 0 }), false);
});

/** The form manager, with the bridge's writes and the runs counted instead of made. */
function forms(env) {
  const styles = new env.ScriptStyles(env.state);
  const reruns = [];
  const writes = [];
  const view = new env.InputsViewManager(
    { extensionUri: env.uri('/ext') }, { ensureReady: async () => 'python' }, { appendLine() {} }, styles,
    async (key) => { reruns.push(key); }
  );
  view.inspect = async () => ({
    inputs: [{ name: 'length', defval: 9 }], values: { length: 9 }, properties: null, scriptType: 'indicator',
  });
  view.writeInputs = async (...args) => { writes.push(plain(args[4])); };
  return { styles, view, reruns, writes };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a style-only save writes no settings and starts no run', async (t) => {
  const env = load(t);
  const { styles, view, reruns, writes } = forms(env);
  await view.open(env.uri(env.script));
  env.panel.receive({ type: 'ready' });
  assert.equal(env.posted.at(-1).payload.style, null);
  styles.setPlots(env.script, PLOTS);
  assert.deepEqual(env.posted.at(-1).payload.style, { plots: PLOTS, value: {} });

  env.panel.receive({ type: 'save', values: { length: 9 }, style: RED });
  await settle();
  assert.deepEqual([plain(styles.style(env.script)), writes, reruns], [RED, [], []]);
  assert.equal(env.posted.at(-1).type, 'saved');

  env.panel.receive({ type: 'save', values: { length: 5 }, style: RED });
  await settle();
  assert.deepEqual([writes, reruns], [[{ length: 5 }], [env.script]]);
});

test('a dashboard entry form edits the style of the entry and hands it back', async (t) => {
  const env = load(t);
  const { styles, view } = forms(env);
  const plotsChanged = new EventEmitter();
  const saves = [];
  let plots;
  await view.openDashboardEntry({
    scriptUri: env.uri(env.script), key: 'd#c#s', title: 'S', inputs: {}, settings: {}, style: {},
    plots: () => plots, onDidChangePlots: plotsChanged.event,
    save: async (...args) => { saves.push(plain(args)); },
  });
  env.panel.receive({ type: 'ready' });
  assert.equal(env.posted.at(-1).payload.style, null);
  plots = PLOTS;
  plotsChanged.fire();
  assert.deepEqual(env.posted.at(-1).payload.style, { plots: PLOTS, value: {} });

  env.panel.receive({ type: 'save', values: { length: 9 }, style: RED });
  await settle();
  assert.deepEqual(saves, [[{}, {}, RED]]);
  assert.deepEqual(plain(styles.style(env.script)), {});
  plotsChanged.fire();
  assert.deepEqual(env.posted.at(-1).payload.style.value, RED);
  env.panel.close();
  assert.equal(plotsChanged.listeners.size, 0);
});
