# Changelog

All notable changes to the **PyneIDE** extension are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.1] - 2027-01-02

### Added

- A double-click on a script's plot in the chart opens the script's settings, on a dashboard too. The
  pointer turns into a hand over the plots.
- The charts of a dashboard are linked, across its windows too. They show the crosshair at the same
  time and move together, and a click on a bar brings it into sight on all of them. Charts of the same
  timeframe also zoom together. The chain button in a chart's toolbar lets that chart move on its own.

### Fixed

- A problem report no longer contains your user name from paths that uv prints without the leading
  slash, or from Windows paths with doubled backslashes.

### Security

- Updated the bundled `minimatch` to 11.0.33, which fixes excessive CPU and memory use with some
  patterns (GHSA-69rp-mmxg-f33g, GHSA-p9q2-3w37-w9wr, GHSA-x3pc-7mcg-p4r2).

## [1.2.0] - 2026-12-29

### Changed

- Biquote's daily and 4-hour bars follow the market's trading day, as on TradingView: a forex day
  runs from 17:00 to 17:00 New York, a week has five daily bars, and Sunday evening is part of
  Monday. They were cut at midnight UTC. Download existing Biquote daily and 4-hour data again.
- The Biquote plugin needs PyneCore 6.18.2 or newer.
- Adding, changing or removing a script of a dashboard chart starts or stops only that script. The
  candles and the other scripts keep running; before, the whole chart loaded again.
- A dashboard's scripts run on the values set in the dashboard and otherwise on the script's own
  defaults. The settings file beside the script (`.toml`) is no longer read or written for them, so
  set the values you kept there in the dashboard. Other runs still use the file.
- Every script of a dashboard chart that does not draw on the candles gets a pane and a scale of its own.
- Plots without a color, or with Pine's default blue, take different colors when several share a pane:
  the first is blue, the next ones follow a list. A blue fill goes with its lines.
- A trade's exit has an arrow and a label like its entry, with the order's comment or ID and its size.
- The panel below the chart shows only for strategies; an indicator's chart takes its room.
- In the settings form a source input is a list of the built-in series, and a time input is a date
  and time in UTC.
- New Pyne scripts start as Pyne Edge (`@pyne edge`). The Pyne library template declares
  `@script.library` and exports its functions with `@export`, and takes the name you enter as its title.
- The Pyne Edge check accepts a dictionary of named values returned from the script's main function.

### Added

- Biquote's US shares.
- A Style tab in the settings form, for a script and for a script of a dashboard: the colors, opacity,
  line width, line style and visibility of every plot, the shapes' glyph and place, the levels of
  horizontal lines, and the precision of the values. The chart redraws without a new run.
- A chart shows a spinner while it starts and loads its history, in a dashboard and in a tab of its own.
- A script added to a dashboard chart is in the chart's legend at once, with a spinner in place of its
  values until it has loaded. A script whose inputs change shows the spinner there too while it
  calculates again.

### Fixed

- The chart's settings, source and re-run commands use the script file that was run. For a `.py`
  run directly beside its `.pine`, they compiled the `.pine` first, or opened the Pine Script plans
  when there was no API key.
- On a dashboard chart, the lines, labels, boxes and tables of a script that draws on the candles are
  on the price pane, not on the pane below.
- A request to PyneSys or the plugin index that gets stuck ends with a timeout error instead of
  waiting forever.
- A color picked in the settings form keeps the opacity of the color it replaces.
- The Pyne Edge check gives the same result on every Python version for names that Python's built-ins
  and `pynecore.lib` share, and no longer fails on a very long `elif` chain.
- Daily values of Biquote symbols that trade overnight, `request.security()` included, no longer
  belong to the previous trading day.
- The date of a daily bar in the chart, the data window, the trade list and the data file lists is
  its trading day, not the evening the session opened.
- A bar without a high or a low no longer leaves the whole chart empty: it is a gap, and the legend
  says n/a for the missing prices.
- A fill stays on the chart when its first plot is hidden with `display.none`.
- The chart's A (auto fit) button lights up as soon as a double-click on the price scale turns auto
  fit back on, not only at the next scroll.

### Security

- Checking a PyneSys API key sends the key in a request header, no longer in the URL.

## [1.1.2] - 2026-12-16

### Changed

- For Biquote, the live Symbol Browser's History choices follow the extended history available
  for the selected symbol and timeframe: choices that cannot be filled are disabled, and those a
  PyneSys API key would fill are labeled "(PyneSys subscription)". A remembered choice that is no
  longer available falls back to the largest available one.
- The plans in the "Pine Script in PyneIDE" panel show their icons.

### Fixed

- On Windows, running a script that uses `request.security()` no longer hangs with an empty
  chart: the processes that compute the other symbols and timeframes now start, instead of
  waiting until the run is stopped.
- A live run whose history download returns fewer bars than requested no longer opens the
  PyneIDE Run output panel. The shortfall is still logged there.

### Security

- Updated the bundled `semver` to 7.8.6, which fixes a regular expression denial of service in
  version range parsing (GHSA-rfgr-cjwv-66j6).

## [1.1.0] - 2026-12-07

### Added

- Extended history for Biquote: downloads from the Symbol Browser start with the longer history
  PyneSys caches and serves for Biquote symbols, up to 5,000 bars, or 25,000 bars with a PyneSys
  API key. The Symbol Browser shows how far back it reaches for the selected symbol and
  timeframe, and its From selector offers "Extended history" as the default for a new file.
  Live runs and live charts on Biquote load their history the same way.
- The live Symbol Browser can also start from the last 15,000, 20,000 or 25,000 bars.
- New managed environments include the Biquote plugin (PyneCore 6.16.1 or newer). Existing
  environments get it with their next PyneCore update. The Plugin Manager marks it as included:
  it can be updated but not removed.

### Changed

- Installing, updating or removing a plugin no longer refuses while live charts or a live script
  of the project run: PyneIDE offers to restart them, stops them for the change and starts them
  again on the changed packages.
- Plugins that no longer load after a PyneCore update are offered an update to their newest
  compatible release, instead of a reinstall of the same version. If that does not help either,
  PyneIDE says so once and points to the environment log.

### Fixed

- Installing a plugin right after the environment was checked no longer fails with "environment
  in use" while nothing visible is running: short inspection processes are waited out.
- The Performance view's equity curve runs by bar, like the price chart, so weekends and session
  breaks no longer draw as long flat lines. Its value axis uses round steps.
- On a live chart, the Trades tab count follows trades that arrive after the live transition,
  whichever tab is open.
- The Symbol Browser selects the last chosen symbol again when its list arrives and keeps it in
  view.

## [1.0.0] - 2026-11-28

### Added

- **Run Live** runs Pine and Pyne scripts on provider history and then follows the live feed.
  Charts update during the open candle, and live strategies can show their open trades.
- Open live charts without a script, switch symbols or timeframes, and arrange multiple live
  charts and scripts in dashboards with independent layouts. Dashboards use `*.dashboard.toml` files.
- Switch between paired Pine and Pyne source files from the editor title bar.

- Chart drawing tools: the button at the left end of the chart toolbar opens a tool bar beside
  the chart with trend line, ray, extended, horizontal and vertical lines, price line, parallel
  and price channels, Fibonacci retracement and a brush, plus magnet, lock, hide and remove-all.
  Drawings are kept per symbol across re-runs for as long as the chart is open; Delete removes
  the selected one.
- Drawing styles: a selected drawing gets a bar over the chart to set its color, line width
  (1–4 px) and solid, dashed or dotted line, or to remove it. The Fibonacci retracement's levels
  are editable: each has its own value and color, can be hidden, and levels can be added.
- A live dashboard saves its charts' drawings in the dashboard file, with each point as a bar
  time and a price. A drawing whose bars have left the chart's history on the timeframe it was
  drawn on is removed; a horizontal line never expires.

### Changed

- KLineChart 10.1.1.
- **PyneIDE: Update PyneCore** no longer refuses while live charts of the project run: it offers
  to restart them, stops them for the update and starts them again on the new PyneCore.

### Removed

- The strict compilation setting (`pyneide.strictCompile`) and its toggle: the compiler's default
  output now follows Pine's block scoping exactly.

### Fixed

- Buttons and other controls in PyneIDE's panels (chart, dashboard, data, symbol browser, symbol
  map, inputs, plugins) show their tooltips on hover and keyboard focus.
- A manual compile of an unchanged script recompiles it when the API runs a newer compiler than
  the one that produced the output, so compiler fixes reach existing outputs. Running a script
  still reuses its output offline.

## [0.14.3] - 2026-11-12

### Fixed

- The Trades list shows entry and exit times in the chart's time zone.

## [0.14.2] - 2026-11-12

### Added

- The Symbol Browser offers extra download data when the selected provider
  supports it, such as the **Ask side** option in cTrader.
- Set **Spread** in a strategy's Properties to include bid/ask costs in a
  backtest. Choose which side triggers stop orders. The backtest uses the
  downloaded ask data when available and can fall back to the symbol's average
  spread.

### Changed

- Pyne Edge diagnostics use shared `E0001`–`E0010` codes and updated messages.

### Fixed

- Python environment setup and plugin installs keep Typer compatible with the
  selected PyneCore version. PyneCore 6.13.3 and newer can use Typer 0.29.
- Symbol Browser downloads still work with older PyneCore versions that lack
  the extra-data option. Switching providers or brokers discards stale symbol
  results, and changing the download target clears the **Truncate** checkbox.
- The Pine editor suppresses syntax errors while a library import is still
  being typed.
- Robustness reports render units from report data as text.

## [0.14.1] - 2026-11-08

### Added

- The coin-flip tests that run one backtest per draw (timing, and the exact
  direction test) run several backtests at the same time and stop once their
  verdict is clear. The new `pyneide.robustness.jobs` and
  `pyneide.robustness.earlyStop` settings control them. Needs PyneCore 6.13.1
  or newer.

### Fixed

- The direction coin-flip tile shows "not valid" when too few trades could be
  paired for a verdict, instead of a misleading "beats 100%". Needs PyneCore
  6.13.1 or newer to report it.

## [0.14.0] - 2026-11-08

### Added

- Run **Robustness** on a strategy to test its closed trades with Monte Carlo
  simulations, coin-flip comparisons and extra trading costs. The chart's
  Robustness tab shows the results, and CSV exports are saved alongside the run.
  The report reloads when you reopen the chart. Requires PyneCore 6.13.0 or newer.
- Hover over a chart label to read its tooltip and follow links. Web links open
  in your browser, and file links open in VS Code, at the specified line when
  the link includes one.

### Fixed

- Charts still show candles when reopened from disk after a run that produced
  no plots.

## [0.13.2] - 2026-11-07

### Added

- **Open Chart Source** in the chart tab toolbar switches to the script's
  existing editor tab or opens the source to the left of the chart.

### Changed

- The Pyne Edge profile (2026.11.1) reports Python's built-in `round()` as an
  error. Use `math.round` to round half away from zero, as Pine does.

### Fixed

- Charts stay open when their source tab closes, including during a run.
  A run started from the Pyne Workspace sidebar leaves its chart open when
  it finishes, even if the script was never opened in the editor.

## [0.13.1] - 2026-11-07

### Added

- Compile usage shows a weekly limit for plans that have one. The status bar
  menu, **Show Compile Usage** and the plan comparison list the weekly, daily
  and hourly quotas; a daily limit equal to the weekly one is not repeated.
  The plan cards note that failed compiles don't count toward the limits.

### Fixed

- `barcolor()` colors are drawn by the chart itself instead of being painted
  over the original bars. A semi-transparent color is now shown as such
  rather than blending with the bar's up or down color underneath, and the
  recolored bar always takes the shape of the selected candle style.

## [0.13.0] - 2026-11-05

### Added

- The chart has a **Data Window**, opened from its toolbar. It lists every
  value of one bar: open, high, low, close, change and volume, each plot of
  the script, and the strategy's equity. It includes plots that are not drawn
  on the chart, such as `display=display.data_window`. It follows the
  crosshair and keeps the last hovered bar when the pointer leaves the chart;
  the **Held** chip returns it to the newest bar. While the debugger is
  paused, it shows the paused bar. Clicking a row copies the full-precision
  value.
- A plot shown only in the status line, such as
  `display=display.status_line`, shows its value in the chart legend without
  being drawn or changing the price scale.
- Labels, boxes and table cells render bold and italic text from
  `text_formatting`.
- **PyneIDE: Update Agent Files** rewrites the agent files of an initialized
  project for its current Python environment and PyneCore, for example after
  a Core update, without touching the workdir. Files you edited are kept.
- The Pyne skill gets a name index of the PyneCore reference: every
  documented function, variable, constant and type, with the page and line
  that describes it, such as `ta.crossover()` in `reference/lib/ta.md`. It is
  written next to the skills, where the agent's own search tools work, so
  the agent finds a function by name instead of guessing its page.

### Changed

- **Breaking:** the minimum supported PyneCore release is now 6.12.1. A
  project environment on an older Core is updated automatically when the
  project follows the latest release. A project whose
  `pyneide.pynecore.version` selects an older release, and an external
  environment with an older Core, have to be moved to 6.12.1 or later.
- The agent skills read the documentation that ships inside the project's
  PyneCore package, so it always matches the Core the project runs. The
  extension no longer carries its own copy. The generated contents list of
  that documentation, and the skills, tell the agent that the docs lie in the
  git-ignored environment, where search tools that honor `.gitignore` find
  nothing, and how to open and search them instead.
- A plot is drawn on the chart when its `display` includes the pane, so
  combined values such as `display.all - display.pane` or
  `display.data_window + display.pane` are placed correctly. The legend shows
  a plot's value only when its `display` includes the status line.
- The extension is listed as **PyneIDE: Pine Script Debugger and
  Backtester**, and its description leads with the Pine debugger and the
  backtest chart.

### Fixed

- With PyneCore 6.12.1, the Performance view of a strategy got no
  statistics. They are computed again, with the Sharpe and Sortino ratios
  using the script's `risk_free_rate`.

## [0.11.1] - 2026-11-01

### Added

- **Initialize Pyne Project** adds two precompiled Pine Script demos to
  `scripts/` (`demo_sma_cross.pine` and `demo_rsi_strategy.pine`), with their
  generated Pyne code. They run and debug on their Pine lines without an
  account or API key; only editing one needs a compile.
- A **Pine Script in PyneIDE** panel opens wherever a Pine compile needs an
  account: no API key, no active plan, or a reached compile limit. It shows the
  current PyneSys plans in the same groups as pynesys.io, a plan comparison
  table, and the steps to get a key. **Choose** opens the web app with that
  plan selected; the key is connected in the panel, and the blocked script can
  be run again from there. It is also available as **PyneIDE: Pine Script Plans
  and API Key**, from the walkthrough and from the status bar while signed out.
- The web app's **Copy and open in PyneIDE** button connects PyneIDE with the
  copied API key. VS Code installs PyneIDE first if it is missing. A copied key
  is also filled into the panel's key field when you switch back to it.
- The chart's trade list has a details button for each trade, showing all of
  its entry and exit data.
- The data picker offers **Download new data…**, which opens the Symbol
  Browser.

### Changed

- An unchanged Pine script that was already compiled runs and debugs without
  signing in. The compile check is stored in the `.py.map` file next to the
  generated code, so it moves with the project and leaves nothing behind when
  the files are deleted.
- A runtime error now also marks the failing line of a Pyne script in the
  Problems panel and opens it in the editor, as it already did for Pine. An
  error raised inside a library or runtime call points to the script line that
  made the call.
- After a failed run, the next run of that script asks for its data again
  instead of reusing the same choice.
- Run, Debug and the chart of the same script share one open data picker
  instead of each opening their own.
- The Debug Console no longer opens automatically for Pyne debug sessions.
- Pylance and Pyright no longer analyze the packages in the project's
  `.pyneide` environment as project files.

## [0.11.0] - 2026-10-29

### Added

- `pyneide.pynecore.version` selects the PyneCore release per project. Left
  empty, the project follows the latest stable release: updates install
  automatically after the initial setup, checked at most once a day and
  deferred while the environment is in use. An exact version, such as `6.11.1`,
  keeps the project on that release, also when the environment is rebuilt.
  The minimum supported release is 6.11.1.

### Changed

- Each project now has its own Python environment in `.pyneide/venv` instead of
  one shared environment in extension storage. Different projects, including
  folders opened in the same window, can use different PyneCore versions and
  plugins. uv and the Python installations stay shared, so later projects reuse
  the cached downloads. The `.pyneide` folder is hidden in the Explorer and
  excluded from Git.
- Environments from earlier PyneIDE releases are left untouched. For an
  initialized project, PyneIDE offers to reinstall its previously recorded
  plugins into the new environment.
- Plugins install into the project's environment and keep its PyneCore
  version: a plugin with an incompatible dependency fails to install instead of
  upgrading the project's PyneCore.
- **PyneIDE: Remove Environment** deletes the current project's environment
  without removing the shared Python installations or another project's
  packages. **PyneIDE: Reveal Environment Folder** opens the project's
  environment folder.
- `pyneide.venvPath` and `pyneide.pythonPath` can now be set per workspace, and
  relative paths resolve against the workspace folder.
- Update the bundled PyneCore documentation to 6.11.1.

### Fixed

- The Performance tab's **Max drawdown** and **Max run-up** now show the
  strategy engine's values, the same ones as `strategy.max_drawdown` /
  `strategy.max_runup` and the **Stats** tab. They were computed from the
  bar-close equity curve before, so they could differ from **Stats** on the
  same run.

## [0.10.0] - 2026-10-25

### Added

- **Profile**: a flame button next to Run and Debug (also in the CodeLens row,
  the editor context menu and the Workspace view) runs the script under
  PyneCore's line profiler. Each measured line shows its share of the script's
  time in a column left of the code, the cell colored by how hot the line is;
  the three costliest lines get a flame and the overview ruler marks the hot
  spots. The hover gives the line's time, executions and average, the whole
  block's time on a compound statement's header, and the time per
  `request.security` context. A lens above line one sums up the run and hides
  the annotations. On a `.pine` file the numbers land on the Pine lines through
  the sourcemap. The profile is written to `output/<script>_profile.json`;
  reopening an unchanged script offers it again with a **Show profile** lens.
- Publishing a GitHub release now also uploads its verified VSIX to Open VSX,
  so PyneIDE can be installed from Open VSX-based editors.

### Changed

- Pin PyneCore to 6.11.0 and update the bundled documentation to match.
- **Pyne Edge profile 2026.10.2**: a `@udt` class body may now declare methods
  next to its fields. An undecorated `def` whose first parameter is the
  receiver is Pine's `method m(Type this)` written inside the class; a
  decorated method or one without a receiver is still reported as
  `pyne-edge-class`.

### Fixed

- Changing `pyneide.venvPath` or `pyneide.pythonPath` now takes effect at once:
  the environment is checked again instead of the previous interpreter being
  used until the window was reloaded.

## [0.9.2] - 2026-10-22

### Changed

- **Pyne Edge profile 2026.10.1**: reading `open` or `input` without importing
  it from `pynecore.lib` is now an error (`pyne-edge-builtin`). Both names are
  Python builtins too, so without the import a script silently got Python's
  `open()` or `input()` instead of the bar's opening price or the script
  inputs, and uses such as `plot(open)` or `input.int(14)` showed no
  diagnostic. The message names the import to add. A module-level lib import
  counts, and so does a `from pynecore.lib import` placed directly in a
  function body, which PyneCore moves to module level. The script's own binding
  of the name counts too, such as a parameter, a local variable, or a
  module-level variable or class field assigned above the read, but an
  annotation without a value (`open: float`) binds nothing, and `open = open`
  reads the builtin before it binds the name.
- **Pyne Edge profile 2026.10.1**: a star import such as
  `from pynecore.lib import *` is now an error (`pyne-edge-import`), as it
  already was for PyneCore's Edge gate. Before, the IDE accepted it, and one
  placed anywhere in the script, even in a branch that never runs, also hid
  every missing `open` or `input` import. The star import is reported once,
  and the names it would import are not reported again.
- Publishing a GitHub release now uploads its verified VSIX to Visual Studio
  Marketplace automatically using Microsoft Entra workload identity federation.

## [0.9.1] - 2026-10-21

### Changed

- Pin PyneCore to 6.10.11 and update the bundled documentation to match.

### Added

- Charts show the indicator or strategy name, preferring its short title when
  available. The legend toggle also controls this name.

### Fixed

- Allow a script name to be reused after deleting the previous script, while
  protecting existing files and unsaved edits.
- Allow another Symbol Browser download while the previous download's success
  notification remains open.
- Wait for a cancelled download's file stream to close before deleting its
  partial archive, preventing leftover files during environment setup.
- Pyne files use their own language mode, keeping Python's Run/Debug menu out
  of the editor. Separate Run and Debug buttons use PyneIDE's runner while
  retaining Python syntax highlighting and Pyne code intelligence.

## [0.9.0] - 2026-10-15

Preview release for testing ahead of 1.0.0.

### Added

- **Strategy Properties tab** for editing backtest settings alongside script inputs.
- **Bundled PyneCore documentation**, available through the Documentation menu.
- **GitHub release workflow** with version checks, cross-platform environment
  tests and a downloadable VSIX attached to a draft release.
- **Remove Environment.** The status bar menu (and the `PyneIDE: Remove
  Environment` command) now deletes what PyneIDE downloaded — the Python
  environment with its installed plugins, and optionally the Pine language
  server — after showing how much each one takes. Until now the only way out
  was a clean reinstall, and uninstalling the extension left the whole
  environment on disk. **Reveal Environment Folder** opens that location in the
  file manager.

### Changed

- **PyneCore pin 6.7.0 → 6.10.10.** The managed environment installs the newer
  release, and an own install older than it is no longer accepted: 6.7.x wrote
  the v2 OHLCV format through POSIX-only `os.pread`/`os.pwrite`, so every data
  download and the demo data generator failed on Windows. The debugger follows
  two runtime changes of the releases in between: a state vector now carries its
  own slot layout (Locals and Watch read it from there), and a Pine `int` is a
  double at runtime, so the Pyne scope converts `bar_index` and `time` back to
  integers instead of showing `0.0` and losing the derived `datetime` row.
- **Pyne Edge profile 2026.09.2**: `in` / `not in` are now allowed. Membership
  in a tuple or list of same-typed constants is a chain of exact equalities;
  the compiler enforces the element-type homogeneity.
- **Pyne Edge profile 2026.09.1**: `assert` is now allowed in Edge scripts. A
  failed assertion ends the run on every runtime, so it costs one comparison
  and nothing to port; the message, when given, must be a string literal
  (`pyne-edge-assert` otherwise).

### Fixed

- **Debugger inspection and paused charts.** Clearer series-history errors,
  filtered internal variables, Pine call stacks, value formatting and Locals
  ordering, plus a marker showing the paused bar on the chart.
- **Run preparation and chart state.** Fixes for settings saves, persisted plot
  rendering, chart legends, layer controls and initial data selection.
- **No type errors for a float in an int slot.** A Pine `int` is a double at
  runtime, and Pine types `int / int` as an int while Python types it as a
  float, so valid Pyne code such as `ta.wma(src, length / 2)`, `count: int =
  total / 2` or `for i in range(n / 2)` was flagged by the bundled pyright. In
  `@pyne` documents these reports are now dropped when the only failure is a
  `float` where an `int` (or an optional int) is expected; a container mismatch
  (`list[float]` into `list[int]`), a non-number and a subscript index still
  report.

## [0.1.0] - 2026-07-24

First public preview. This is everything the initial preview ships with.

### Added

#### Getting started

- A seven-step **Get Started** walkthrough — from the Welcome page,
  `Help > Get Started`, or the `PyneIDE: Get Started` command — mapping the whole
  chain: Python environment → PyneSys sign-in → project → market data → run and
  debug. Steps tick themselves off as you complete them, including ones you had
  already done before opening it.
- Empty sections of the **Pyne** view offer a clickable next step —
  "New Script…" and "Download market data…" — instead of standing empty.

#### Language support

- Pine Script **v6 syntax highlighting** for `.pine` (and `.psc`) files, with the
  builtin namespaces and keywords kept in sync with the PyneComp compiler.
- Pine doc-comment highlighting (`//@function`, `//@param`, `//@returns`, …) and
  `#region`/`#endregion` folding markers.
- **Pyne** (`@pyne` Python) detection: `.py` files whose module docstring starts
  with `@pyne` are recognized, badged in the Explorer, and stay regular Python so
  Pylance and the rest of your Python tooling keep working.
- Pyne type support: `Series[T]` handling, a bundled type-check pipeline, and
  a strict **Pyne Edge** linter for the Pine-compatible Python subset.
- Pine and Pyne code snippets, and workspace-library import completion,
  go-to-definition, hover, signature help, and call-argument diagnostics.
- **Python-analysis takeover**: initializing a Pyne project routes `.py`
  analysis to the bundled, Pyne-aware pyright setup instead of Pylance — in
  workspace settings only, noted in the "project initialized" message. Never a
  guess: an existing workspace choice of yours is left alone, and "Use PyneIDE
  for Python Analysis" is there to ask for it later.

#### Pine → Pyne compilation

- **One-click Pine compilation** through the PyneSys cloud compiler, with a
  local content-hash cache, overwrite protection, and a free v4/v5 → v6
  conversion path. Compiling Pine requires a PyneSys account and API key.
- Sign in / sign out with an API key stored in the OS secret store; import of an
  existing key from the `pyne` CLI configuration. The key prompt has a
  **"Create API Key"** button that opens the signup page, and signing out asks
  for confirmation first, since a stored key can never be read back.
- Compile errors are reported in the Problems panel — except while the Pine
  language server is running, which already reports them as you type, so the
  same error is never listed twice. They are cleared as soon as you edit.
- `.pine` files get their own **Run Pine Script** / **Debug Pine Script** labels
  everywhere, and "Convert Pine to v6" is hidden on files that already are v6.

#### Managed Python environment

- Managed, reproducible **Python environment** bootstrapped with `uv`
  (Python + PyneCore), with no dependency on the Microsoft Python extension.
- The first-run prompt states the download size up front (~80 MB), and a stalled
  connection fails with an error instead of hanging on the spinner forever.
- Setup shows **real progress**: a filling bar and a step label that names what
  it is fetching (uv, Python, packages — with a package counter), and it can be
  **cancelled** at any point. What was already downloaded is kept, so starting
  setup again continues from there.
- Network failures are explained in plain language wherever they happen — setup,
  Pine compilation and conversion, sign-in, plugin installs, market-data
  downloads, and problem reports. Offline, refused, timed out, or an intercepted
  HTTPS certificate: the message names the host that failed and what that
  operation must be able to reach, and offers **Retry** (plus Repair for setup).
- The **integrated terminal** opens with that environment activated in a project
  you initialized with PyneIDE: `pyne`, `python` and `pip` are the managed ones,
  and the CLI already points at the same workdir the extension uses — so
  `pyne run …`, `pyne data download …` and the rest work without activating
  anything by hand. Other windows are left alone; your own Python projects keep
  their own interpreter.
- **PyneCore plugin manager** (`PyneIDE: Manage Plugins`): browse the plugin
  catalogue, filter to what is installed, read each plugin's own documentation,
  and install or uninstall into the managed environment. A plugin that needs a
  newer PyneCore than the one bundled cannot be installed by accident.

#### Running scripts

- Run your Pyne code or compiled Pine scripts against downloaded OHLCV data,
  streaming into the chart bar by bar.
- **Stop takes the Run button's place** on the running script's tab (and sits at
  the end of the CodeLens row), so stopping a run needs no menu hunting.
  Running a script that is already running restarts it instead of refusing, and
  a stuck run is escalated from a graceful cancel to a kill.
- The **PyneIDE Run** output channel reveals itself once per run at the first log
  line — so `log.info()` output is not buried under other channels — while the
  focus stays in the editor (`pyneide.run.revealOutputOnLog`).

#### Interactive chart

- A streaming, **interactive candlestick chart** (KLineChart) with faithful Pine
  plot rendering (lines, histograms, steplines, areas, `plotcandle`/`plotbar`,
  `bgcolor`, `barcolor`, fills, shapes, `hline`), script-driven drawings
  (`line`/`label`/`box`/`table`), a per-plot layers popup, a legend toggle, a
  measure tool, go-to-date, and fullscreen.
- Strategy support: trade markers, a full-run equity/performance curve, and
  Trades / Stats tables, with CSV export of plot and trade data.
- **Chart style** picker in the toolbar: candles, hollow candles, OHLC bars,
  monochrome, line, or area. The pick is remembered
  (`pyneide.chart.candleStyle`) and applies to every open chart.
- **Price-axis controls** in the bottom-right corner, where TradingView puts
  them: `A` toggles auto-fit, `L` switches to a logarithmic axis and `%` to
  percent change from the first visible bar (`pyneide.chart.priceScale`).
- **Color scheme** picker under the same Chart style button
  (`pyneide.chart.colorScheme`): *Classic* teal/red, *Theme* to follow your
  color theme's own chart colors, or *Colorblind-safe* blue/orange. It covers
  the candles, the volume bars, the strategy trade markers, the equity curve,
  the Stats numbers and the measure tool — colors a script sets itself are
  never overridden.
- Switching your VS Code **color theme re-colors the chart live** — grid, axis,
  crosshair, monochrome candles and the hand-painted layers included — without
  waiting for the next run.
- Re-running keeps your place: the visible bar range and zoom survive the
  rebuild, the previous frame stays on screen while the new run fills in, and a
  busy spinner appears only if the run is slow enough to notice.

#### Debugging (Pyne & Pine)

- A Pine-aware **debugger** with a custom `pyne` debug adapter (no Microsoft
  Python extension dependency): a bidirectional Pine ↔ Python sourcemap so you
  debug in Pine terms, demangled variable names, a synthetic **Pyne** scope with
  the current bar's OHLCV/time, and series-history watch expressions
  (e.g. `close[1]`).
- **Bar-level controls** — Next bar, Run to bar — and **chart-bar breakpoints**:
  set a breakpoint on a specific bar/date by choosing it on the chart.

#### Data & workspace

- A dedicated **Pyne** activity-bar view grouping Scripts, Data, and Output.
- New-script wizard (Pine/Pyne × indicator/strategy/library) using the canonical
  TradingView-compatible library layout.
- **Symbol browser** and a data-download wizard over multiple providers, plus a
  read-only OHLCV table viewer and a symbol map for `request.security()` sources.
  The browser's download bar mirrors the `pyne` CLI wizard field for field:
  timeframe presets or a custom one, a From that defaults to continuing an
  existing file, To `now` or a date, and a Truncate switch offered only when the
  target file already exists.
- Every downloaded feed has its own actions — **Update (continue)**,
  **Truncate & Re-download…**, **Download Other Timeframe…**, **Preview Chart**
  and **Delete Data…**. Downloads report real percentages in a notification you
  can cancel, instead of an opaque spinner.
- The OHLCV table viewer reads PyneCore's self-describing binary format: it
  builds its columns from the file's own schema (so extra series such as
  bid/ask, open interest or VWAP show up when present), reverses the
  chronological order from the `#`/time header, and refreshes itself when the
  file is re-downloaded underneath it.
- On-demand input form editor for a script's inputs, canonicalized through
  PyneCore's own TOML I/O.

#### Help

- **Documentation** — the `PyneIDE: Documentation` command (also in the status
  bar menu, the Pyne view title menu and the empty-workspace view) collects the
  PyneIDE and PyneCore documentation, the walkthrough, the issue tracker and
  problem reporting behind one entry point, titled with the running version.
- **Report a Problem** — from a failed compile or run, or from the status bar
  menu. It gathers versions, environment state and the recent logs, replaces
  every path with a placeholder and strips credential-shaped strings. The
  script itself is only attached when you pick "Send with my code"; choosing
  otherwise also removes the source lines Python quotes inside tracebacks.
  Nothing is ever sent without an explicit confirmation, and the full payload
  can be previewed first.

### Notes

- **No automatic telemetry.** The extension collects and sends no usage data.
- Settings are grouped into **General**, **Code Intelligence** and
  **Environment** sections in the Settings UI.
- Licensed under **GPL-3.0-only**, Copyright (C) 2026 PYNESYS LLC — see the
  bundled `COPYRIGHT` and `LICENSE` files.
