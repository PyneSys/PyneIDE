<p align="center">
  <img src="media/logo.png" alt="PyneIDE" width="128" height="128" />
</p>

<h1 align="center">PyneIDE</h1>

<p align="center">
  <strong>The IDE for Pine Script and Pyne, inside Visual Studio Code.</strong><br/>
  Write it, catch your errors as you type, run it on an interactive chart —
  and debug it bar by bar.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-GPL--3.0-blue.svg" alt="License: GPL-3.0" />
  <img src="https://img.shields.io/badge/VS%20Code-%5E1.90-007ACC.svg" alt="VS Code ^1.90" />
  <img src="https://img.shields.io/badge/runtime-PyneCore%20(Apache--2.0)-2ea043.svg" alt="Runs on PyneCore, Apache-2.0" />
  <img src="https://img.shields.io/badge/telemetry-none-2ea043.svg" alt="No telemetry" />
</p>

![Stepping bar by bar in a paused Pine script: the Pyne scope updates, the chart grows one candle at a time, and a series unfolds into its own history](media/debug.gif)

*A Pine script paused in the debugger: Next bar, one candle at a time — the live **Pyne** scope, and `fastMa` unfolded into its series history.*

---

PyneIDE is a full development environment for **Pine Script** and **Pyne** in Visual
Studio Code. Bring your Pine into a real editor — your own files, your own tooling —
check it as you type, run it on a streaming candlestick chart, and **step through it
in a debugger**, which the TradingView platform doesn't offer. Every script runs
locally on [PyneCore](https://pynecore.org), the open-source (Apache-2.0) Pine
runtime, so your work runs anywhere Python does, with no lock-in — and you can skip
Pine entirely and write the same indicators and strategies as plain Python.

<table>
<tr>
<td width="50%" valign="top">

### Coming from Pine Script?

You don't need to know any Python. Open a `.pine` file and PyneIDE checks it as you
type, compiles and runs it on a real chart, and lets you **debug it** — set
breakpoints, step bar by bar, inspect every value. Everything happens in Pine
terms; the Python underneath stays out of your way.

New projects come with two Pine demos you can run and debug right away, with no
account. Compiling your own Pine needs a PyneSys plan.

</td>
<td width="50%" valign="top">

### Prefer Python?

Write the same indicators and strategies as **Pyne code** — ordinary `@pyne` Python
files that run on the open-source PyneCore runtime — with tooling that actually
understands them. No fighting a Python type checker that doesn't get Pine's `Series`
model; PyneIDE ships analysis built for it.

</td>
</tr>
</table>

**In one extension:**

- ✓ Live Pine Script diagnostics, completion, hover and signature help — its own language server.
- ✓ One-click compile and run on an interactive, streaming candlestick chart.
- ✓ Live charts: run a script on a provider's live feed and watch it update tick by tick.
- ✓ A script's `input.*()` calls as an editable form — save and the chart re-runs, your source untouched.
- ✓ A real step-through debugger: go **bar by bar** and set breakpoints on a chart bar — which the TradingView platform doesn't offer.
- ✓ A line-by-line profiler that shows where a script spends its time, on Pine and Pyne code alike.
- ✓ First-class **Pyne code** support with analysis that understands `Series` history, `na`, and persistent state.
- ✓ Set up for **AI coding agents**: new projects get `AGENTS.md` and skills that point the agent at the docs of the project's PyneCore version and a Pine documentation index.
- ✓ Runs on the open-source **PyneCore** runtime — no lock-in — with a self-configuring Python environment and **no automatic telemetry**.

## Full Pine Script language support

Open a `.pine` file and you get Pine v6 syntax highlighting, plus completion, hover
documentation and signature help right away — these are built into the extension, so
they work with no setup. A dedicated **Pine Language Server** then checks your code
as you type and reports errors inline — the kind of immediate feedback you'd get in
TradingView's own editor, now in VS Code with your own files and tooling. Your
workspace libraries resolve too — import completion, go-to-definition, hover, and
call-argument checks across both Pine and Pyne.

![Pine signature help with parameter documentation, and diagnostics in the Problems panel](media/pine-ls.png)

## A step-through debugger for Pine

This is the feature nothing else gives you: TradingView offers no step-through
debugger for Pine, and PyneIDE adds a real one. Set a breakpoint in your `.pine`
file and **step through it in Pine terms** — not the generated Python — over a
bidirectional Pine ↔ Python sourcemap, with variable names demangled back to what
you wrote. Inspect the current bar's OHLCV and time in a dedicated **Pyne** scope,
and watch series history such as `close[1]` right in the Watch panel.

- **Step bar by bar** — *Next bar* and *Run to bar*, on top of the usual
  line-level stepping.
- **Chart-bar breakpoints** — pause on an exact bar or date by picking it directly
  on the chart.

It works the same whether you wrote Pine or Pyne code.

![Choose Bar on Chart: pick a bar directly on the candlestick chart and the debugger pauses on exactly that bar](media/chart-breakpoint.gif)

*Chart-bar breakpoint: pick the bar on the chart, and the run stops there.*

## One-click compile and run

Press **Run** on a `.pine` file and PyneIDE compiles it to Pyne through the **PyneSys**
cloud compiler, caches the result so unchanged scripts never re-compile, and offers
a free v4/v5 → v6 conversion for older sources. You never see or touch the generated
Python unless you want to. Compiling Pine needs a PyneSys account and API key
([create one at app.pynesys.io](https://app.pynesys.io)); running **Pyne code** needs
no account and runs entirely on your machine.

Files marked with `@pyne` automatically use the **Pyne** language mode. The
editor toolbar shows separate **Run Pyne code** and **Debug Pyne code** buttons,
using the same runner as the PyneIDE Workspace view. Python's Run/Debug menu
does not apply to these files. Ordinary Python files keep their Python mode.

![One click above line one compiles the Pine script and streams it onto a candlestick chart beside the code](media/run.gif)

*One click above line one: compile, run, and the chart builds beside your code.*

## Inputs without touching the code

Every `input.*()` call in your script becomes a form field. Open **Edit Inputs…** from
the editor toolbar and PyneIDE reads the declarations themselves — type, title,
options, min/max/step, group and tooltip — then builds the matching control for each:
a number box that respects the declared step and bounds, a dropdown wherever you gave
`options`, a checkbox for a `bool`, a colour picker for `input.color`.

Values live in a sibling `<script>.toml` file, never in your source, so the code stays
byte-for-byte as you wrote it while the settings stay diffable and committable. Hit
**Save** and the chart re-runs with the new values; **Reset to defaults** puts every
field back. A `.pine` file and its compiled Python share one form, so it makes no
difference which of the two you have open.

The **Style** tab sets how the chart draws the script's plots: colors and opacity, line width
and style, visibility, precision. Saving it redraws the chart without a run. The style is
remembered per script in the workspace; a dashboard keeps its own in the dashboard file.

![The inputs form opens beside the script, the MA type is switched in a dropdown, and Save re-runs the chart](media/inputs.gif)

*Switch a declared option, hit Save — the chart re-runs, the source stays byte-for-byte.*

## Interactive chart and backtests

Every run streams onto a real candlestick chart with faithful Pine plot rendering —
lines, histograms, steplines, areas, `plotcandle`/`plotbar`, `bgcolor`, `barcolor`,
fills, shapes and `hline` — plus script-driven drawings (`line` / `label` / `box` /
`table`). Run a strategy and you also get trade markers on the chart, a full-run
equity/performance curve, and Trades / Stats tables. A per-plot layers popup, a
measure tool, go-to-date, fullscreen, and CSV export of plot and trade data are all
built in.

![The Layers popup toggling individual plots off and back on, with the chart updating instantly](media/chart.gif)

*Toggle a plot off in the Layers popup and it's gone instantly — nothing re-runs.*

## Live charts

![PyneIDE live dashboard with Kraken BTC/USD, ETH/USD and SOL/USD charts. A Pyne script overlays two EMAs on the BTC/USD chart.](media/live-dashboard.png)

**Run Live** (the **Live** CodeLens on a script) runs the script on a provider's
recent history, then keeps it running on the provider's live feed: the forming
candle, the plots, the drawings and a strategy's trades update with every tick.
The first Run Live of a script opens the Symbol Browser to pick the symbol, the
timeframe and how much history to start from; later runs reuse that choice, and
**Select Live Symbol and Run…** changes it. A strategy can trade on the history
too and carry that position into the live feed (**Trade on history**, on by
default), or start flat.

A live chart needs no script: **Open Live Chart** (or **Live chart** in the Symbol
Browser) opens a provider's candles in a tab of its own, and several can stay open
beside a running script. The timeframe button on a live chart's toolbar switches it
to another timeframe. A `request.security()` call of a live script reads its symbol
from the same provider.

The chart follows the newest bar while you stay at its right edge, shows a
countdown to the bar's close, and the status bar and the chart toolbar show the
state of the feed (live, reconnecting, market closed). A live chart keeps the
last 20,000 bars.

Live charts are for watching a script, not for trading: PyneIDE never places an
order. The connection goes straight from your machine to the provider (see
[Privacy and data handling](#privacy-and-data-handling)). The run's plot CSV and
visualization file stop growing at 256 MB by default (`pyneide.live.outputLimitMB`);
the chart keeps updating past that.

## Find the slow lines

Press **Profile** (the flame button next to Run and Debug) and the script runs as
usual, measured line by line. When the run ends, a column left of the code shows each
line's share of the script's time. The cell gets darker as the share grows, the three
costliest lines get a flame, and the scrollbar marks the hot spots in a long file.
Hover a line for its time, executions and average per execution. On an `if`, a loop
or a function header the hover adds the whole block's time; on a line a
`request.security` context ran, the time in each context.

A line's time includes everything it calls, your own functions too. TradingView's
Pine Profiler counts the same way. The same time therefore shows on every level of a
call chain, and the shares can add up to more than 100%.

On a `.pine` file the numbers sit on the Pine lines, mapped through the compiler's
sourcemap. A lens above line one sums up the run: bars, total time, and how it split
between your code, the data feed, plot output and the strategy engine. **Hide** clears
the annotations, and so does editing the file. The profile stays in
`output/<script>_profile.json`; when you open the script again and it has not changed,
a **Show profile** lens brings the numbers back. Profiling needs Python 3.13 or newer,
and the same measurement runs from the command line as `pyne run --profile`.

![The flame button runs the Pine strategy, each measured line gets its share of the script's time in a column left of the code, and hovering the costliest line shows its time and executions](media/profile.gif)

*One click on the flame: the WMA line inside the helper costs 39% of the script, and both calls to the helper carry it.*

## Test whether a backtest is luck

A good backtest can still be luck: a few lucky trades, a friendly order of wins and
losses, costs it never paid, or rules that do no better than random decisions on the
same trades. Press **Robustness** (a lens on strategies, next to Run, Debug and Profile)
and the strategy runs as usual; after the last bar PyneCore's robustness tests run on
its closed trades, and the chart switches to a **Robustness** tab:

- the trades in R (profit divided by the risk to the initial stop), with the hit rate's
  confidence interval and a bootstrap interval of the mean trade;
- a Monte Carlo of the trade sequence, as a running total and as a compounding account,
  with the share of ruined paths;
- the extra trading cost per side that brings the result to zero, and the result by year;
- coin-flip tests: the real result against the same entries with a coin choosing long or
  short, and against the same trades entered at random moments. Both run the strategy
  again in the same engine, so the random trades fill by the same rules.

Every number is seeded, so a run repeats exactly. The settings are under
`pyneide.robustness.*`: draws, seed, which coin-flip test runs, the extra cost
scenarios, the risk per trade, a leverage limit, and the ruin and target levels of the
account. The results also go to CSV files next to the run's other outputs, and the tab
comes back when the chart is reopened. The tests need PyneCore 6.13.0 or newer; the
same tests run from the command line as `pyne robustness`.

## Pyne code, done right

**Pyne** is Pine written as ordinary Python — `@pyne` `.py` files that run on
[PyneCore](https://pynecore.org). They *are* real Python, but a stock Python type
checker can't model Pine's `Series` type — a value that is both a scalar and
history-indexable (`close[1]`) — because Python has no intersection type and pyright
has no plugin API. Point plain Pylance at Pyne code and it buries you in false
positives.

PyneIDE solves this properly. It ships its **own bundled analysis** that understands
`Series` history, `na`, and persistent state, adds a **Pyne checker** that flags the
real mistakes PyneCore would reject at import time, and includes a strict **Pyne
Edge** linter for the Pine-compatible Python subset. In a Pyne project it takes over
from Pylance so your diagnostics are *correct* instead of noisy — and defers politely
if you already run pyright or basedpyright. Everything else in your Python workflow
keeps working. Snippets and workspace-library intelligence round it out.

![Hover documentation for the Pine types, and a typo caught as you type](media/pyne.png)

## AI agents that know the project

When you initialize a project, PyneIDE also sets it up for coding agents. It writes an
`AGENTS.md`, which Claude Code reads through `CLAUDE.md`, and three skills into
`.agents/skills/`, `.claude/skills/` and `.cursor/skills/`: one for Pine Script, one for
Pyne code, and one for running and debugging in PyneIDE.

The skills tell the agent where things live in your project: the workdir, the Python
environment and the `pyne` CLI. The PyneCore documentation ships inside the PyneCore
package, so the agent reads the docs of the exact Core version the project runs, from
disk and without a network request. After a Core update or an environment change,
**PyneIDE: Update Agent Files** points the agent files at the current Core and its docs
without touching the rest of the project. For Pine,
the agent gets the v6 basics and a topic index into the Pine documentation, so it
opens the page for the API it needs. The skills also tell the agent
to edit only the `.pine` source, leave the compiled Python to PyneIDE, and report which
checks it actually ran.

Your own preferences go in `AGENT_RULES.md`, which **PyneIDE: Edit Agent Rules…** opens.
Re-initializing the project never overwrites that file. The agent files are hidden in the
Explorer by default; set `pyneide.showAgentFiles` to see them.

## Zero-setup Python environment

PyneIDE creates a Python environment for each project with `uv`, including
PyneCore and the debugger. It works without the Microsoft Python extension.
The environment lives in `.pyneide/venv` inside the workspace folder. The `.pyneide`
directory is hidden in the Explorer by default and excluded from Git by its
`.gitignore`. Python installations and uv remain in extension storage and are
shared between projects. The first setup downloads
about 80 MB; later projects reuse cached downloads.

Leave `pyneide.pynecore.version` empty to follow the latest stable PyneCore
release. After the initial setup, updates install automatically without asking,
with checks at most once a day. Updates are deferred while the environment is
in use. To keep a tested system on one release, set an exact version in the
project's `.vscode/settings.json`:

```json
{
  "pyneide.pynecore.version": "6.12.1"
}
```

The minimum supported release is 6.12.1. A selected version stays in place until
you change or clear the setting, including when the environment is rebuilt.
You can switch back to an older supported Core by setting its exact version.
Different projects can use different Core versions and plugins, including
folders opened in the same VS Code window.
Existing global environments from earlier PyneIDE releases are left untouched.
For an initialized project, PyneIDE offers to reinstall previously recorded
plugins into its new environment.

**PyneIDE: Reveal Environment Folder** opens the current project's environment
folder. **PyneIDE: Remove Environment** can delete that project's environment
without deleting shared Python installations or another project's packages.
The shared Pine language server is a separate removal option.

The managed environment uses Python 3.14.x. Core updates keep the existing
interpreter. Rebuilding can reuse an installed Python 3.14.x, so it does not
necessarily download the newest patch release. The Python patch version is
not fixed for the project.

To use your own environment, set `pyneide.venvPath` to its directory or
`pyneide.pythonPath` to its Python executable (`venvPath` takes precedence).
Use this option if you need a specific Python version. Paths can be relative
to the workspace folder. Install PyneCore and `debugpy` there yourself. PyneIDE
checks this environment, including an explicitly selected Core version, but
never installs into it.

In a project initialized with PyneIDE, new integrated terminals use the project's
interpreter and workdir. The `pyne`, `python` and `pip` commands are available
without activating the environment by hand. Terminals in other projects keep
their own environment.

PyneCore plugins install into the project's environment from **PyneIDE: Manage
Plugins**, also available in the status bar menu. Installing a plugin preserves
the installed Core version; an incompatible dependency causes the installation
to fail rather than upgrading the project's Core. With a user-provided Python
environment, the manager gives you a `pip install` command to run yourself.

The Pine language server is shared between projects and also updates automatically
by default. Set `pyneide.pineLs.autoUpdate` to `false` to turn off its automatic
updates. The status bar menu offers a manual update check and rollback to the
previous LS version when one is available.

![PyneIDE managed environment setup](media/env.png)

## Data and symbols

Browse and download OHLCV market data from multiple providers with the built-in
**Symbol Browser**, inspect it in a read-only OHLCV table, and map
`request.security()` sources with the Symbol Map. A dedicated **Pyne** activity-bar
view keeps your Scripts, Data, and Output in one place.

![Symbol Browser and the dedicated Pyne workspace tree](media/data.png)

## Getting started

1. **Install** PyneIDE from the Marketplace.
2. Open a folder and run **PyneIDE: Initialize Pyne Project** — it scaffolds a
   runnable Pyne demo, two precompiled Pine demos (`demo_sma_cross.pine` and
   `demo_rsi_strategy.pine`), sample data, and the agent files described above.
3. When prompted, let PyneIDE **set up the Python environment** (a one-time ~80 MB
   download of `uv` + Python + PyneCore, with a separate environment for the project).
   It stays there when the extension is uninstalled, so **PyneIDE: Remove
   Environment** is there to delete it again and give the disk space back;
   **PyneIDE: Reveal Environment Folder** shows where it lives.
4. Press **Run** on a demo and watch the chart appear. The Pine demos are already
   compiled: set a breakpoint in one and press **Debug** to step through it, no
   account needed.
5. To run your own **Pine**: open a `.pine` file and press Run. The first compile
   opens the **Pine Script in PyneIDE** panel with the plans and the steps to
   connect your PyneSys API key; after that it compiles in the cloud and runs like
   any other script.

## Requirements

- **Visual Studio Code** 1.90 or newer.
- An internet connection for initial setup, downloading updates or plugins, and
  Pine compilation. Every Run and Debug of a `.pine` file goes through the cloud
  compiler unless the file is unchanged since the last compile.
- For **Pine** compilation: a **PyneSys plan and API key**
  ([app.pynesys.io](https://app.pynesys.io)). The bundled Pine demos run without
  one, and so does a Pine script that is unchanged since its last compile. Writing,
  running and debugging **Pyne code** needs no account — it runs entirely on your
  machine on the open-source PyneCore runtime.

## What is Pyne?

**Pyne** is Pine written as plain Python. It runs on
[PyneCore](https://pynecore.org) — the open-source (Apache-2.0) runtime that mirrors
Pine's bar-by-bar execution model, with zero external dependencies — so Pine-style
indicators and strategies run anywhere Python runs, independently of TradingView.
You can write Pyne code directly, or convert existing **Pine Script** to Pyne with
the PyneSys cloud compiler. PyneIDE is the editor for both paths.

## Privacy and data handling

PyneIDE has **no telemetry of its own**: it never reports on you in the
background, and it collects nothing about how you use the editor. It does talk
to the network in a handful of well-defined places, and it is worth knowing
exactly which ones.

**Pine compilation — PyneSys cloud.** Every Pine path goes through the PyneSys
cloud compiler: the explicit **Compile Pine** and **Convert to v6** commands,
and — this is the one that is easy to miss — **Run and Debug as well**. Running
a `.pine` file compiles it first, automatically and without a separate
confirmation: if you are signed in, your Pine source is uploaded at that moment.
(If you are not signed in, PyneIDE asks you to sign in first, and nothing is
sent until you do; if the file has not changed since the last compile, a local
content-hash cache answers it and there is no upload at all.)

Per the PyneSys [Terms of Use](https://pynesys.io/terms) and
[Privacy Policy](https://pynesys.io/privacy), the service **caches both the
submitted Pine source and the generated Python** — for performance and for
quality assurance. That cached code is tied to your account, is **not shared
with third parties**, and is retained only while your account exists. You keep
all rights to your code. Your account also carries the usual account and usage
records. The linked documents are the authoritative wording — the summary here
only tells you *when* PyneIDE triggers any of it.

**Market data — third-party APIs.** Symbol lookup, OHLCV downloads and the live
feed of a live chart go straight from your machine to the data provider you
picked — an exchange or broker, through its own API, with the credentials you
configured. These requests
do **not** pass through PyneSys (except the extended history below), and what the
provider logs is governed by that provider's own terms. Your API keys stay in the
local workdir configuration.

**Extended history — PyneSys.** For Biquote symbols, downloads and live charts also
fetch older bars from the PyneSys history server (`ohlcv.pynesys.io`). These
requests carry only the symbol and timeframe, no account details or API key.

**Report a Problem.** Fully opt-in: nothing leaves your machine until you click
it, it asks separately whether your script may be attached, and it never reads
your API key or broker credentials.

**Downloads.** Environment setup fetches `uv` from GitHub releases, then installs
Python and PyneCore through it. Core updates and plugin packages download from
PyPI. The optional Pine language server and the plugin catalogue come from
PyneSys; the catalogue is public and needs no account or API key.

Everything else — running, charting and debugging Pyne code, and Pine editing
support once the language server is installed — happens **entirely on your
machine**.

## Contributing

Bug reports and pull requests are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) for the development setup, the tests to run
before a pull request, and the [CLA](CLA.md). Found a security issue? Please
follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

Copyright (C) 2026 PYNESYS LLC

PyneIDE is licensed under the **GNU General Public License v3.0 only**
([GPL-3.0-only](https://www.gnu.org/licenses/gpl-3.0.html)). It runs on the PyneCore
runtime, which is open source under Apache-2.0.

---

> **Trademark notice.** Pine Script is a trademark of TradingView, Inc. PyneIDE, PyneCore
> and PyneComp are trademarks of PYNESYS LLC. PyneIDE is not affiliated with or endorsed
> by TradingView.
