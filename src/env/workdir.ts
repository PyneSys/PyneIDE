import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { Logger } from './constants';
import { execChecked } from './exec';

/**
 * Mirror of pynecore's AppState._find_workdir: walk upwards from `startDir`
 * (max 10 levels) looking for a directory named `workdir`; when none is
 * found, fall back to `<startDir>/workdir` (which may not exist yet).
 */
export function findWorkdir(startDir: string): { path: string; exists: boolean } {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 10; depth++) {
    const candidate = path.join(current, 'workdir');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return { path: candidate, exists: true };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { path: path.join(path.resolve(startDir), 'workdir'), exists: false };
}

export interface WorkdirResolution {
  path: string;
  exists: boolean;
  source: 'setting' | 'search' | 'fallback';
}

/**
 * Resolution chain: explicit `pyneide.workdir` setting (relative to the
 * workspace folder, "." allowed) > upward search from the script's directory >
 * upward search from the workspace folder > fallback `<wsFolder>/workdir`
 * (which may not exist). Returns undefined when there is nothing to go on.
 */
export function resolveWorkdir(opts: {
  setting?: string;
  wsFolder?: string;
  scriptDir?: string;
}): WorkdirResolution | undefined {
  const setting = opts.setting?.trim();
  if (setting) {
    const base = opts.wsFolder ?? opts.scriptDir ?? '.';
    const resolved = path.resolve(base, setting);
    const exists = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
    return { path: resolved, exists, source: 'setting' };
  }
  for (const start of [opts.scriptDir, opts.wsFolder]) {
    if (!start) continue;
    const found = findWorkdir(start);
    if (found.exists) return { path: found.path, exists: true, source: 'search' };
  }
  if (opts.wsFolder) {
    return { path: path.join(path.resolve(opts.wsFolder), 'workdir'), exists: false, source: 'fallback' };
  }
  return undefined;
}

export interface CreatedWorkspace {
  workdir: string;
  demoScript: string;
  created: boolean;
}

/**
 * Scaffold the workdir with the pynecore CLI itself (single source of truth:
 * its app-callback creates the directory layout, config/api.toml, a
 * config/plugins/<name>.toml per installed provider plugin, and the demo
 * script + data). The workdir directory is
 * pre-created so the CLI's interactive "create it?" confirmation is skipped;
 * `run --help` is the cheapest invocation that triggers the callback without
 * doing anything else. `--recreate-demo` is only passed when the demo script
 * is missing, so existing files are never overwritten.
 */
export async function scaffoldWorkdirWithCli(
  pyneBin: string,
  workdir: string,
  log: Logger
): Promise<CreatedWorkspace> {
  if (!fs.existsSync(pyneBin)) {
    throw new Error(
      `pyne CLI not found at ${pyneBin} — the selected Python environment does not have pynecore installed`
    );
  }
  const created = !fs.existsSync(path.join(workdir, 'scripts'));
  fs.mkdirSync(workdir, { recursive: true });
  const demoScript = path.join(workdir, 'scripts', 'demo.py');
  const args = ['--workdir', workdir];
  if (!fs.existsSync(demoScript)) {
    args.push('--recreate-demo');
  }
  args.push('run', '--help');
  await execChecked(pyneBin, args, log, { timeoutMs: 120000, use: 'query' });
  ensurePyrightConfig(workdir);
  return { workdir, demoScript, created };
}

/**
 * Fallback `pythonVersion` for a config written before any interpreter is
 * known. Matches pynecore's own `requires-python`, so its stubs always parse;
 * the real interpreter's version replaces it once the environment is ready.
 */
const PYTHON_VERSION_FLOOR = '3.11';

/** `3.14.0` -> `3.14`; undefined for anything that is not a dotted version. */
export function majorMinor(version: string | undefined): string | undefined {
  const match = /^(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  return match ? `${match[1]}.${match[2]}` : undefined;
}

/**
 * Split an interpreter path into pyright's `venvPath` + `venv` pair, or
 * undefined when it is not a virtual environment.
 *
 * The two together are what let a checker resolve imports out of PyneIDE's
 * environment without the editor having that interpreter selected. A bare
 * system interpreter (`/usr/bin/python3`) has no venv to name, and guessing
 * one from its path would point pyright at `/usr` — hence the `pyvenv.cfg`
 * check, which is the definitive marker.
 */
export function venvLocation(
  pythonBin: string | undefined
): { venvPath: string; venv: string } | undefined {
  if (!pythonBin) return undefined;
  // <venv>/bin/python, or <venv>/Scripts/python.exe on Windows.
  const venvDir = path.dirname(path.dirname(pythonBin));
  if (!fs.existsSync(path.join(venvDir, 'pyvenv.cfg'))) return undefined;
  const venv = path.basename(venvDir);
  if (!venv) return undefined;
  return { venvPath: path.dirname(venvDir), venv };
}

/**
 * Marker naming a config as ours. It rides in `defineConstant`, which takes
 * arbitrary user-defined constants, so the file stays a valid pyright config
 * with no "unknown option" warning — while nothing else can plausibly collide
 * with it. The settings themselves are not a fingerprint: a hand-written config
 * for Pyne/PyneCore development carries the very same `typeCheckingMode` +
 * `TYPECHECKER` + `reportIndexIssue` trio, and reconciling one of those (or
 * treating its project as PyneIDE's) would corrupt someone's own setup.
 */
const PYNEIDE_MARKER = 'PYNEIDE';

/** The project-owned environment directory, relative to the workspace folder. */
const PROJECT_ENV_DIR = '.pyneide';

/**
 * The generated pyright/Pylance config for Pyne projects. The pieces are the
 * outcome of the L5 typing spike (work/SPIKE-L5.md in this repo):
 * - `defineConstant TYPECHECKER` selects the pyright branch of pynecore's
 *   `types/type_checker.pyi`; without it the PyCharm branch leaks in and
 *   produces ~140 false "not assignable to type_checker.float" errors.
 * - `reportIndexIssue: none` hides the false positives from history-indexing
 *   scalars (`close[1]`) under the transparent `Series[T] = T` alias — the
 *   only noise category the stubs cannot fix. This is the checker-agnostic
 *   fallback; when PyneIDE's own bundled pyright is the analyzer it turns the
 *   rule back on (see `preciseIndexFilter`) and filters per access instead.
 * - `reportRedeclaration: none` follows the same scheme: pynecore's own
 *   `@overload` (`pynecore.core.overload`) redefines one name per
 *   implementation by design, which only the bundled pyright can filter per
 *   def (the analyzer reports the decorated names). Other checkers get the
 *   blanket suppression.
 * - `basic` mode: Pylance's default is "off"; the cleaned-up pynecore stubs
 *   make basic-level checking actually usable on @pyne scripts.
 * - Type-based reachability hints are disabled: Python narrows a
 *   `Persistent[int] = 0` to zero, but Pyne restores its previous bar's value.
 *   Structural dead code and statically false conditions keep their hints.
 * - `pythonVersion` is pinned because a type checker infers it from the
 *   interpreter the EDITOR selected, and PyneIDE's managed venv lives in
 *   globalStorage where Pylance never sees it. Left unpinned on a machine
 *   whose default interpreter is old, `typing.TypeAlias` (3.10+) resolves to
 *   Unknown, which collapses pynecore's `Series: TypeAlias = T` into a plain
 *   variable and turns every `Series[...]` annotation into
 *   "Variable not allowed in type expression".
 * - The project-owned environment in `.pyneide/` is listed twice. `exclude`
 *   keeps its site-packages out of the project's file set: an explicit
 *   `exclude` switches off pyright's own auto-excludes (hidden directories and
 *   virtualenvs), so without the entry the whole environment counts as project
 *   source.
 *   `exclude` does not cover a file the editor opens, though, and Go to
 *   Definition opens installed library sources from there; `ignore` keeps a
 *   checker from reporting on them as if they were project files (e.g.
 *   pynecore's `lib/ta.py` gets `reportWildcardImportFromLibrary`). Both still
 *   let imports and definitions resolve into the environment.
 */
const PYRIGHT_CONFIG = {
  typeCheckingMode: 'basic',
  enableReachabilityAnalysis: false,
  defineConstant: { TYPECHECKER: 'pyright', [PYNEIDE_MARKER]: true },
  reportIndexIssue: 'none',
  reportRedeclaration: 'none',
  pythonVersion: PYTHON_VERSION_FLOOR,
  exclude: ['data', 'output', '**/__pycache__', PROJECT_ENV_DIR],
  ignore: [PROJECT_ENV_DIR],
};

/**
 * Add the project environment to a generated config's `exclude` and `ignore`
 * lists, keeping every entry already there; true when the config changed.
 * A config without `exclude` stays without it: pyright then applies its own
 * auto-excludes, which already cover `.pyneide`, and adding a list would
 * switch those off.
 */
function applyEnvEntries(config: Record<string, unknown>): boolean {
  const normalize = (entry: unknown): unknown =>
    typeof entry === 'string' ? entry.replace(/^\.\//, '').replace(/\/+$/, '') : entry;
  let changed = false;
  for (const key of ['exclude', 'ignore']) {
    if (key === 'exclude' && !Array.isArray(config.exclude)) continue;
    const current = Array.isArray(config[key]) ? (config[key] as unknown[]) : [];
    if (current.some((entry) => normalize(entry) === PROJECT_ENV_DIR)) continue;
    config[key] = [...current, PROJECT_ENV_DIR];
    changed = true;
  }
  return changed;
}

/**
 * Whether a parsed config carries our generator's marker. Only configs we wrote
 * get their `extraPaths` and rule severities reconciled; anything a user
 * authored is left untouched.
 */
function isGeneratedConfig(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false;
  const define = (config as Record<string, unknown>).defineConstant as
    | Record<string, unknown>
    | undefined;
  return define?.[PYNEIDE_MARKER] === true;
}

/**
 * Whether `dir` holds a `pyrightconfig.json` this extension generated — proof
 * that "Initialize Pyne Project" ran here, as opposed to a workdir search
 * merely landing on the directory. Written by the init command only, and
 * tracked in the repository (it is just hidden from the Explorer), so a clone
 * is still recognized as a Pyne project.
 */
export function hasGeneratedPyrightConfig(dir: string): boolean {
  const configPath = path.join(dir, 'pyrightconfig.json');
  try {
    return isGeneratedConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  } catch {
    return false;
  }
}

/**
 * Severity the index rule is restored to for the precise filter. `error`
 * matches what the rule carries in pyright's basic rule set, so a genuine
 * index error looks the same whichever checker surfaced it.
 */
const INDEX_RULE_ON = 'error';

export interface PyrightConfigOptions {
  /**
   * Import roots to place on `extraPaths` so type checkers resolve `pynecore`
   * even from an editable/dev install (whose setuptools import-hook finder is
   * invisible to static analysis). Omit when no interpreter is known yet; an
   * existing generated config keeps whatever extraPaths it already has.
   */
  extraPaths?: string[];
  /**
   * Whether PyneIDE's own pyright is the analyzer here and filters series
   * history indexing per access (L5c) and `@overload` redeclarations per def.
   * True restores `reportIndexIssue`/`reportRedeclaration` so genuine errors
   * reach that filter; false puts the blanket suppression back for whichever
   * checker takes over. Omit to leave the rules as they are.
   *
   * The rule has to live in the file rather than in a client setting:
   * `pyrightconfig.json` outranks `python.analysis.diagnosticSeverityOverrides`,
   * so a config saying `none` cannot be reopened from the LSP side.
   */
  preciseIndexFilter?: boolean;
  /**
   * `major.minor` of the interpreter PyneIDE actually runs scripts with, so
   * checkers analyze against it instead of whatever the editor happens to have
   * selected. Omit while no interpreter is known; the existing value stays.
   */
  pythonVersion?: string;
  /**
   * Interpreter PyneIDE runs scripts with. When it is a virtual environment,
   * its `venvPath`/`venv` go into the config so checkers resolve imports from
   * there — `pythonVersion` fixes the stdlib level, but package resolution
   * still follows the interpreter, and the managed venv is one the editor has
   * never heard of. A non-venv interpreter clears the pair instead.
   */
  pythonBin?: string;
}

/** Write or clear the `venvPath`/`venv` pair; true when the config changed. */
function applyVenv(
  config: Record<string, unknown>,
  venv: { venvPath: string; venv: string } | undefined
): boolean {
  if (!venv) {
    if (config.venvPath === undefined && config.venv === undefined) return false;
    delete config.venvPath;
    delete config.venv;
    return true;
  }
  if (config.venvPath === venv.venvPath && config.venv === venv.venv) return false;
  config.venvPath = venv.venvPath;
  config.venv = venv.venv;
  return true;
}

/**
 * Ensure the generated `pyrightconfig.json` in `dir` is present and current.
 *
 * A missing config is written from the template. An existing config we
 * generated has its reachability setting updated, `.pyneide` merged into its
 * `exclude` and `ignore` lists, and its `extraPaths` and
 * index-rule severity reconciled to the provided options. A user-authored
 * config — anything without our fingerprint — is never touched. Returns true
 * when the file was written or changed.
 *
 * Note: Pylance only reads the config at the workspace root, so callers pass
 * the workspace folder as well when the workdir is a subfolder.
 */
export function ensurePyrightConfig(dir: string, opts: PyrightConfigOptions = {}): boolean {
  const configPath = path.join(dir, 'pyrightconfig.json');
  const extraPaths = opts.extraPaths?.filter((p) => p.length > 0);
  const indexRule =
    opts.preciseIndexFilter === undefined
      ? undefined
      : opts.preciseIndexFilter
        ? INDEX_RULE_ON
        : 'none';

  const pythonVersion = majorMinor(opts.pythonVersion);
  const venv = venvLocation(opts.pythonBin);

  if (fs.existsSync(configPath)) {
    const wantsExtraPaths = extraPaths !== undefined && extraPaths.length > 0;
    let existing: unknown;
    try {
      existing = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return false;
    }
    if (!isGeneratedConfig(existing)) return false;
    const config = existing as Record<string, unknown>;
    let changed = false;
    if (config.enableReachabilityAnalysis !== false) {
      config.enableReachabilityAnalysis = false;
      changed = true;
    }
    if (applyEnvEntries(config)) changed = true;
    if (wantsExtraPaths) {
      const current = Array.isArray(config.extraPaths) ? config.extraPaths : undefined;
      if (!current || JSON.stringify(current) !== JSON.stringify(extraPaths)) {
        config.extraPaths = extraPaths;
        changed = true;
      }
    }
    if (indexRule !== undefined && config.reportIndexIssue !== indexRule) {
      config.reportIndexIssue = indexRule;
      changed = true;
    }
    if (indexRule !== undefined && config.reportRedeclaration !== indexRule) {
      config.reportRedeclaration = indexRule;
      changed = true;
    }
    if (pythonVersion !== undefined && config.pythonVersion !== pythonVersion) {
      config.pythonVersion = pythonVersion;
      changed = true;
    }
    if (opts.pythonBin !== undefined && applyVenv(config, venv)) changed = true;
    if (!changed) return false;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    return true;
  }

  fs.mkdirSync(dir, { recursive: true });
  const config: Record<string, unknown> = { ...PYRIGHT_CONFIG };
  if (extraPaths && extraPaths.length > 0) config.extraPaths = extraPaths;
  if (indexRule !== undefined) {
    config.reportIndexIssue = indexRule;
    config.reportRedeclaration = indexRule;
  }
  if (pythonVersion !== undefined) config.pythonVersion = pythonVersion;
  applyVenv(config, venv);
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
  return true;
}

/**
 * The `[python]` block that keeps Pylance's "Switch to Default" prompt away
 * from a workspace whose `python.languageServer` is "None" — see
 * `writePylancePromptGuard` in typing/pyrightService.ts for why it works.
 */
export const PYTHON_LANGUAGE_BLOCK = '[python]';
export const LANGUAGE_SERVER_SETTING = 'python.languageServer';
export const PROMPT_GUARD_VALUE = 'Default';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `<projectDir>/.vscode/settings.json` as an object (empty when missing), or
 * undefined when it exists but cannot be parsed (e.g. JSONC comments).
 */
function readProjectSettings(projectDir: string): Record<string, unknown> | undefined {
  const settingsPath = path.join(projectDir, '.vscode', 'settings.json');
  if (!fs.existsSync(settingsPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Merge `values` into `<projectDir>/.vscode/settings.json`. Used on the init
 * path that has no folder open yet, where the VSCode configuration API cannot
 * reach the project. Only keys the caller did not already set are added, so a
 * value the user chose is never overwritten. Returns false when an existing
 * settings.json could not be parsed (e.g. JSONC comments) — the file is then
 * left untouched.
 */
function addProjectSettings(projectDir: string, values: Record<string, unknown>): boolean {
  const vscodeDir = path.join(projectDir, '.vscode');
  const settingsPath = path.join(vscodeDir, 'settings.json');
  const settings = readProjectSettings(projectDir);
  if (!settings) return false;
  for (const [key, value] of Object.entries(values)) {
    const current = settings[key];
    if (!(key in settings)) settings[key] = value;
    else if (isPlainObject(current) && isPlainObject(value)) {
      // A `[python]`-style block the user already has: add only missing keys.
      settings[key] = { ...value, ...current };
    }
  }
  fs.mkdirSync(vscodeDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

/**
 * Mark the project folder itself as the workdir, and — when Pylance would
 * otherwise supersede the bundled pyright — hand Python analysis to PyneIDE
 * (see `takeOverPythonAnalysis` for why). The workspace-API equivalents cannot
 * run here: this folder is not open yet, and by the time it is, the extension
 * no longer knows that an init was what created it.
 */
export function markProjectAsWorkdir(projectDir: string, takeOverAnalysis: boolean): boolean {
  const values: Record<string, unknown> = { 'pyneide.workdir': '.' };
  // A language server the user already chose stays, and needs no guard.
  if (takeOverAnalysis && !(LANGUAGE_SERVER_SETTING in (readProjectSettings(projectDir) ?? {}))) {
    values[LANGUAGE_SERVER_SETTING] = 'None';
    values[PYTHON_LANGUAGE_BLOCK] = { [LANGUAGE_SERVER_SETTING]: PROMPT_GUARD_VALUE };
  }
  return addProjectSettings(projectDir, values);
}

/**
 * Explorer/search patterns for the generated scaffolding the user should not
 * edit by hand (pyrightconfig.json feeds the type checker, __pycache__ is
 * bytecode noise, .vscode holds machine-written settings, .pyne marks the
 * directory as a PyneCore workdir). Hidden via
 * `files.exclude`, so the files stay in place and keep working — they are just
 * not shown. The settings UI still opens .vscode/settings.json as JSON.
 */
const HIDDEN_FILE_PATTERNS = [
  '**/__pycache__', '**/pyrightconfig.json', '.vscode', '.pyne',
];

export const AGENT_FILE_PATTERNS = [
  '.agents', '.claude', '.cursor', 'AGENTS.md', 'CLAUDE.md', 'AGENT_RULES.md',
] as const;

export function agentFileExcludes(
  current: Record<string, unknown>,
  effective: Record<string, unknown>,
  visible: boolean,
  explicit: boolean
): Record<string, unknown> {
  const next = { ...current };
  for (const pattern of AGENT_FILE_PATTERNS) {
    if (explicit || effective[pattern] === undefined) next[pattern] = !visible;
  }
  return next;
}

/**
 * Merge the scaffolding-hiding patterns into `files.exclude` of
 * `<projectDir>/.vscode/settings.json`. Existing scaffolding exclusions are
 * respected. An explicit Show Agent Files choice controls agent exclusions;
 * otherwise individually unhidden agent files stay visible. Returns false
 * when an existing settings.json could not be parsed (left untouched).
 */
export function hideGeneratedFiles(projectDir: string, showAgentFiles?: boolean): boolean {
  const vscodeDir = path.join(projectDir, '.vscode');
  const settingsPath = path.join(vscodeDir, 'settings.json');
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    } catch {
      return false;
    }
  }
  const current = settings['files.exclude'];
  const baseExclude: Record<string, unknown> =
    current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
  const show = showAgentFiles ?? settings['pyneide.showAgentFiles'];
  const exclude = agentFileExcludes(baseExclude, baseExclude, show === true, typeof show === 'boolean');
  let changed = false;
  for (const pattern of HIDDEN_FILE_PATTERNS) {
    if (!(pattern in exclude)) {
      exclude[pattern] = true;
      changed = true;
    }
  }
  changed ||= JSON.stringify(exclude) !== JSON.stringify(baseExclude);
  if (!changed) return false;
  settings['files.exclude'] = exclude;
  fs.mkdirSync(vscodeDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

/** Generated workspace snippet file, relative to a project's `.vscode`. */
const SNIPPETS_FILE = 'pyne.code-snippets';

/**
 * Marker identifying a snippet file we generated. It carries a hash of the
 * source snippets, so a shipped snippet change regenerates the file without a
 * version constant anyone has to remember to bump.
 */
const SNIPPETS_MARKER = /pyneide-snippets:\s*([0-9a-f]+)/;

/**
 * Install the Pyne snippets as *workspace* snippets in
 * `<projectDir>/.vscode/pyne.code-snippets`.
 *
 * Scope the snippets to initialized projects, in both Python and Pyne modes.
 * Unlike a `CompletionItemProvider` they stay a first-class snippet source, so the
 * "Insert Snippet" palette keeps listing them.
 *
 * A file without our marker is user-authored and never touched. Returns true
 * when the file was written or refreshed.
 */
export function ensurePyneSnippets(projectDir: string, extensionPath: string): boolean {
  const sourcePath = path.join(extensionPath, 'snippets', 'pyne.json');
  let source: string;
  let snippets: Record<string, Record<string, unknown>>;
  try {
    source = fs.readFileSync(sourcePath, 'utf8');
    snippets = JSON.parse(source) as Record<string, Record<string, unknown>>;
  } catch {
    return false;
  }

  const scope = 'python,pyne';
  const fingerprint = crypto.createHash('sha256').update(scope).update(source).digest('hex').slice(0, 12);
  const vscodeDir = path.join(projectDir, '.vscode');
  const targetPath = path.join(vscodeDir, SNIPPETS_FILE);
  if (fs.existsSync(targetPath)) {
    let existing: string;
    try {
      existing = fs.readFileSync(targetPath, 'utf8');
    } catch {
      return false;
    }
    const marker = SNIPPETS_MARKER.exec(existing);
    if (!marker || marker[1] === fingerprint) return false;
  }

  // `scope` confines each snippet to Python/Pyne inside this workspace;
  // without it a .code-snippets entry applies to every language.
  const scoped: Record<string, unknown> = {};
  for (const [name, snippet] of Object.entries(snippets)) {
    scoped[name] = { ...snippet, scope };
  }
  const header =
    '// PyneIDE generated — Pyne snippets, scoped to this workspace.\n' +
    '// Delete the marker line below to take ownership; it is then never rewritten.\n' +
    `// pyneide-snippets: ${fingerprint}\n`;
  fs.mkdirSync(vscodeDir, { recursive: true });
  fs.writeFileSync(targetPath, header + JSON.stringify(scoped, null, 2) + '\n');
  return true;
}

