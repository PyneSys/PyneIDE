---
name: pyne-development
description: Write, debug or review Pyne code, indicators, strategies and libraries using the project's PyneCore runtime. Provides Pyne programming basics and an offline topic index into the documentation of the project's PyneCore version.
---

# Pyne development

Read `references/project.json` first. `pynecoreDocs` is the absolute filesystem directory
of the Markdown documentation that ships inside the project's PyneCore package, so it
describes the installed runtime. Use ordinary file reads; no network or additional
documentation server is needed. `runtimeVersion` records the Core selected when the agent
files were written.

The directory is inside the project's git-ignored Python environment. Search and
file-listing tools that honor .gitignore (ripgrep, and Grep or Glob tools built on it)
return nothing there, which does not mean a page is missing. Open pages by path from the
contents below or from `references/documentation.md`, the complete file list; to search
their text, use `rg --no-ignore` or `grep -rn` on `pynecoreDocs`.

If the recorded directory is missing, for example after a Core update or a project move,
run the recorded `pythonBin` with `-c "import pynecore; print(pynecore.docs_path())"` to
find the current one, and ask the user to run **PyneIDE: Update Agent Files**. Do not
fetch an online copy as a substitute for missing local documentation without the user's
request.

To look up a function, variable, constant or type, search `references/symbols.md` first.
It lists every name the PyneCore reference documents with its page and line, for example
`ta.crossover()` in `reference/lib/ta.md`, and it is not git-ignored, so the ordinary
search tools work on it. Read the page from the listed line.

Paths in the contents below are relative to `pynecoreDocs`. Read only the pages relevant
to the task.

## Pyne basics

- Pyne is Python syntax with bar execution and state transformations. Put `@pyne edge` in the
  initial module docstring so the runtime recognizes it; drop `edge` only when the code needs
  Python beyond the Pine-compatible subset.
- A runnable indicator or strategy has a decorated `main()` using `@script.indicator`
  or `@script.strategy`. Configure inputs as `input.*` defaults on its parameters. A library has
  `@script.library` decorator.
- Import runtime namespaces from `pynecore.lib` and annotations from `pynecore.types`.
- `Series[T]` stores bar history. The current value participates in ordinary expressions;
  `[1]` selects the previous bar. Explicitly annotate user variables whose history is needed.
- `Persistent[T]` initializes when first reached and preserves state across bars;
  `IBPersistent[T]` also preserves changes across repeated executions of the same bar.
- Plain Python initializers and assignments do not automatically acquire persistent state.
  Keep state owned by a transformed function rather than changing module-level objects from it.
- Function call sites can own separate history and state. Keep stateful calculations on a
  consistent execution schedule; read function isolation before moving them into conditions.
- Use `na(value)` to test missing values and `nz(value, replacement)` deliberately.
- Draw with `plot()` and the drawing namespaces; `main()` can also return named plotted values.
  Preserve inputs in the sibling `.toml` settings file when changing configuration.
- `@pyne edge` restricts the source to a Pine-compatible Python subset; retain that profile
  for compiled Pine code and check the IDE diagnostics before adding Python-only constructs.
- Libraries declare `@script.library("Name")` on `main()` and define each exported function inside
  it with `@export` (`pynecore.core.pine_export`), listed in `__all__` and stood in for by a
  module-level `name = Exported()`. They live in the project's versioned
  `scripts/lib/<publisher>/<library>/v<N>.py` layout. `@pyne lib` is PyneCore's internal mode for
  its own builtin modules; never use it in a script. Read the local library reference for imports.

## Original indicator skeleton

```python
"""@pyne edge"""
from pynecore.lib import close, color, input, plot, script, ta
from pynecore.types import Series


@script.indicator("Price relative to EMA", overlay=True)
def main(length=input.int(18, "EMA length", minval=1)):
    average: Series[float] = ta.ema(close, length)
    plot(average, "EMA", color=color.teal if close > average else color.orange)
```

## Offline documentation contents

| Task or topic                      | Local document                                     |
| ---------------------------------- | -------------------------------------------------- |
| First script                       | `getting-started/first-script.md`                  |
| Script structure and decorators    | `reference/script-format.md`                       |
| Bar state, Series, persistence     | `overview/core-concepts.md`                        |
| Types and `na`                     | `reference/types.md`                               |
| Inputs                             | `reference/inputs.md`                              |
| Programming patterns and scope     | `scripting.md`                                     |
| Per-call-site history and state    | `advanced/function-isolation.md`                   |
| Technical analysis API             | `reference/lib/ta.md`                              |
| Plots and drawings                 | `reference/lib/plot.md`, `line.md`, `box.md`       |
| Strategy execution and settings    | `strategy.md`                                      |
| Strategy API and trades            | `reference/lib/strategy.md`                        |
| Other symbols and timeframes       | `lib/request-security.md`                          |
| Requested fields                   | `lib/request-data.md`                              |
| Compatibility and differences      | `overview/compatibility.md`, `differences.md`      |
| Local run and data formats         | `cli/run.md`, `data.md`                            |
| Debugging                          | `debugging.md`                                     |
| Live bars and order fills          | `advanced/live-mode.md`, `bar-magnifier.md`        |
| Python host integration            | `programmatic/script-runner.md`                    |

Abbreviated filenames in a row share the first filename's directory.

## Validate the change

Use `pyneBin` and `workdir` from `references/project.json`; do not assume the agent's terminal
has the IDE environment activated. For CLI details, read `cli/run.md` and inspect that CLI's
`run --help`.

Identify the target script by its directory and filename stem. If `name.pine` exists, either
alone or beside `name.py`, use the Pine workflow and edit only `name.pine`. If only `name.py`
exists without a matching `name.pine`, use the Pyne workflow and edit that Python source
normally. Other Pine files with different names do not affect this choice.

**For the Pine workflow, do not edit the generated `.py` or `.py.map` beside the `.pine` file.**
Fix only the Pine source and let PyneIDE regenerate its outputs through Compile, Run or Debug.
Do not manually synchronize the Python companion: its changed output hash makes the next Pine
compilation warn about manual edits and ask whether to overwrite it. Reading it for diagnosis
is fine. This restriction does not apply to Pyne source without a matching Pine file, or to an explicit user
request to change a generated output separately.

Run on representative local data, inspect runtime errors and requested outputs, and use
the IDE's chart/debug workflow when the task requires visual or bar-by-bar evidence.
Compare outputs or individual trades where appropriate. Distinguish runtime compatibility
from a current TradingView API description and report the validation actually performed.
