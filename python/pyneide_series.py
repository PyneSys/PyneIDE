"""Series-access analyzer for the IDE's pyright diagnostic filter (F7/L5c).

The `Series[T] = T` stub alias makes the scalar side of Pyne perfectly
type-correct at the cost of history indexing: pyright sees `close[1]` as
`float[1]` and reports `reportIndexIssue`. L5b suppressed the whole rule in
`@pyne` files; this module lets the IDE suppress only the accesses pynecomp
actually rewrites into series-buffer reads, so genuine index errors survive.

What counts as a series access mirrors the compiler's own transformers
(`pynecore.transformers.{import_normalizer,lib_series,series}`), NOT Pine
semantics — the goal is "would pynecomp turn this into a buffer read?", and
whether that read is *meaningful* is the Pyne-checker's job (L5d):

- a bare name declared `Series[T]` / `PersistentSeries[T]` in this scope or an
  enclosing one (`SeriesTransformer._lookup`), including such parameters,
- a bare name imported from `pynecore.lib` — the import normalizer rewrites it
  to `lib.<name>`, which `LibrarySeriesTransformer` then anchors as a series,
- an attribute chain rooted at the `lib` module.

Everything else — parenthesized expressions, call results, plain locals,
`Persistent[T]` (no buffer) — is a real error at runtime too.

Two deliberate faithfulness quirks, both matching pynecomp:

- a plain local assignment does NOT shadow a lib import (the normalizer only
  spares function parameters), but a parameter does,
- every lib symbol is treated as indexable except `NON_SERIES_LIB_ATTRS`,
  because `LibrarySeriesTransformer` does not check what it wraps either.

Beyond the filter data, the same pass runs the Pyne-checker (L5d): script-
structure rules mirroring the errors pynecore itself raises at compile/import
time, so they show up while editing instead of on the first run. Every rule is
conservative — when a construct cannot be resolved statically (an unknown
decorator, an aliased call) the rule stays silent, because a missed error
surfaces at run time anyway but a false one poisons the whole panel.

Sources whose head docstring reads ``@pyne edge`` additionally run the Edge
linter (F8): the Pyne Edge profile is a strict Pine-compatible Python subset
(a DSL) defined by the hand-maintained, versioned ``pyneide_edge_rules``
module next to this file. Unlike the rules above, the Edge rules (codes
``E0001``-``E0010`` of the Pyne chain's registry, ``pyne_codes``)
are FAIL-CLOSED — anything the profile does not explicitly allow is an error,
because Edge scripts must stay runnable on constrained runtimes (the web/WASM
executor, a possible future static compiler) with no loopholes.

Protocol: NDJSON on stdin/stdout, one request/response object per line.
Request  ``{"id": N, "source": "..."}``
Response ``{"id": N, "ok": true, "spans": [[line, col, endCol], ...],
            "refs": [[line, col, endCol, "Series[float]"], ...],
            "problems": [[line, col, endCol, "code", "message"], ...],
            "overloads": [[line, col, endCol], ...],
            "exports": [[line, col, endCol], ...],
            "usedParameters": [[line, col, endCol], ...],
            "securityCalls": [{"line", "col", "endCol", "symbol", "timeframe",
                               "isLtf", "dynamic"}, ...]}``
         ``{"id": N, "ok": false, "error": "..."}`` on unparsable source.

Positions are 0-based LSP coordinates: `line` is 0-based and columns are
UTF-16 code units, converted from ast's UTF-8 byte offsets. Spans never
cross a line (an indexed base that wraps lines is reported as unmatchable,
so its diagnostic is simply kept).

Stdlib only, no pynecore import: the analyzer has to work before the managed
environment is bootstrapped, on whatever Python 3 the IDE can find.
"""

from __future__ import annotations

import ast
import json
import re
import sys
import symtable
from functools import partial
from typing import Any, Callable, Iterable

# The Pyne chain's code registry, generated from it and shipped beside this
# file.
import pyne_codes as _codes

try:
    import pyneide_edge_rules as _edge_rules
except ImportError:  # pragma: no cover - partial deployment
    # Without the profile definition the Edge rules silently stay off; the
    # rest of the analyzer must keep working.
    _edge_rules = None  # type: ignore[assignment]

# Ports of PYNE_EDGE_RE / PYNE_LIB_RE in src/pyneDetect.ts — they must match
# verbatim, and all look at the first DETECT_HEAD_BYTES of the file only.
_PYNE_EDGE_RE = re.compile(
    r'^(?:[^\S\r\n]*#[^\r\n]*(?:\r?\n|$))*\s*[rRbBuUfF]*'
    r'("""|\'\'\'|"|\')\s*@pyne[^\S\r\n]+edge(?:\s|\1|$)')

_PYNE_LIB_RE = re.compile(
    r'^(?:[^\S\r\n]*#[^\r\n]*(?:\r?\n|$))*\s*[rRbBuUfF]*'
    r'("""|\'\'\'|"|\')\s*@pyne[^\S\r\n]+lib(?:\s|\1|$)')

_DETECT_HEAD_BYTES = 4096


def _head(source: str) -> str:
    """First DETECT_HEAD_BYTES of the source, sliced as *bytes*.

    The TS side slices bytes; slicing bytes here too keeps the detections
    aligned even when multi-byte text sits on the boundary.
    """
    return source.encode('utf-8')[:_DETECT_HEAD_BYTES].decode('utf-8', 'ignore')


def _is_edge(source: str) -> bool:
    """Whether the module head docstring marks the source ``@pyne edge``."""
    return _PYNE_EDGE_RE.match(_head(source)) is not None


def _is_lib_module(source: str) -> bool:
    """Whether the head docstring marks the source ``@pyne lib``.

    A library module is a transformed Pyne module that is imported by
    scripts, never run directly — so the `main` requirement does not apply.
    """
    return _PYNE_LIB_RE.match(_head(source)) is not None

# Kept in sync with pynecore.transformers.lib_series.NON_SERIES_LIB_ATTRS.
NON_SERIES_LIB_ATTRS = frozenset({'extra_fields'})

SERIES_ANNOTATIONS = frozenset({'Series', 'PersistentSeries'})

# Persistent flavors (pynecore.transformers.persistent.PERSISTENT_TYPES);
# PersistentSeries rewrites into a Series declaration, so it follows the
# Series-scope rule instead.
PERSISTENT_ANNOTATIONS = frozenset({'Persistent', 'IBPersistent', 'IBPersistentSeries'})

SCRIPT_DECORATORS = frozenset({'indicator', 'strategy', 'library'})

# Kept in sync with pynecore.transformers.security._FORBIDDEN_STRATEGY_STATE_ATTRS.
FORBIDDEN_STRATEGY_STATE_ATTRS = frozenset({
    'equity', 'eventrades', 'grossloss', 'grossprofit', 'initial_capital',
    'losstrades', 'max_drawdown', 'max_runup', 'netprofit', 'openprofit',
    'position_avg_price', 'position_size', 'wintrades',
})

# request.<fn> whose expression argument runs in a security child context;
# the value is the expression's positional index in the call.
SECURITY_EXPRESSION_ARG = {'security': 2, 'security_lower_tf': 2}

# request.security(symbol, timeframe, expression, ...) positional argument
# indices for the symbol and timeframe (same for security_lower_tf).
SECURITY_SYMBOL_ARG = 0
SECURITY_TIMEFRAME_ARG = 1

# Sentinel for a security symbol/timeframe argument that is present but not a
# string literal — such a call resolves its feed dynamically at run time.
_NON_LITERAL = object()


class _Utf16Columns:
    """Convert ast's UTF-8 byte column offsets to UTF-16 LSP characters."""

    def __init__(self, source: str):
        self._lines = [line.encode('utf-8') for line in source.splitlines()]

    def convert(self, line: int, byte_col: int) -> int:
        if line < 0 or line >= len(self._lines):
            return byte_col
        raw = self._lines[line]
        if byte_col <= 0:
            return 0
        prefix = raw[:byte_col].decode('utf-8', errors='replace')
        # ASCII is the overwhelmingly common case; skip the per-char scan.
        if prefix.isascii():
            return len(prefix)
        return sum(2 if ord(ch) > 0xFFFF else 1 for ch in prefix)

    def line_end(self, line: int) -> int:
        if line < 0 or line >= len(self._lines):
            return 0
        return self.convert(line, len(self._lines[line]))


class _Scope:
    """One function nesting level's name bindings."""

    def __init__(self, parent: '_Scope | None'):
        self.parent = parent
        self.series: dict[str, str] = {}  # name -> rendered annotation
        # Every Pyne-typed declaration (series AND persistent) for hover refs;
        # persistent names are not indexable, so they stay out of `series`.
        self.annotations: dict[str, str] = {}
        self.params: set[str] = set()
        self.locals: set[str] = set()

    def lookup_series(self, name: str) -> str | None:
        """Resolve a name to its series annotation through the scope chain.

        Mirrors ``SeriesTransformer._lookup``: a name bound locally in this
        scope without a series declaration here shadows a parent's series.
        """
        if name in self.series:
            return self.series[name]
        if name in self.locals or name in self.params:
            return None
        return self.parent.lookup_series(name) if self.parent else None

    def lookup_annotation(self, name: str) -> str | None:
        """Like ``lookup_series``, over all Pyne-typed declarations."""
        if name in self.annotations:
            return self.annotations[name]
        if name in self.locals or name in self.params:
            return None
        return self.parent.lookup_annotation(name) if self.parent else None

    def shadows_lib(self, name: str) -> bool:
        """Whether `name` is a parameter here or in an enclosing scope.

        Only parameters shadow a lib import — the import normalizer rewrites
        every other `Load` of an imported name, local assignment or not.
        """
        scope: _Scope | None = self
        while scope is not None:
            if name in scope.params:
                return True
            scope = scope.parent
        return False


def _annotation_name(annotation: ast.expr) -> str | None:
    """The bare name of a (possibly subscripted) annotation, or None."""
    if isinstance(annotation, ast.Subscript):
        annotation = annotation.value
    return annotation.id if isinstance(annotation, ast.Name) else None


def _render_annotation(annotation: ast.expr) -> str:
    try:
        return ast.unparse(annotation)
    except Exception:  # pragma: no cover - unparse is total in practice
        return _annotation_name(annotation) or 'Series'


def _function_defs(body: Iterable[ast.stmt]) -> Iterable[ast.stmt]:
    return (stmt for stmt in body
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)))


class _LibImports:
    """Names the import normalizer would rewrite into `lib.<chain>` accesses."""

    def __init__(self, tree: ast.Module):
        self.names: dict[str, list[str]] = {}
        self.modules: set[str] = {'lib'}
        # Function-level lib imports are lifted to module level by
        # ImportLifterTransformer, so the whole tree is one import namespace.
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                self._from_import(node)
            elif isinstance(node, ast.Import):
                self._import(node)

    def _from_import(self, node: ast.ImportFrom) -> None:
        module = node.module or ''
        if module == 'pynecore':
            for alias in node.names:
                if alias.name == 'lib':
                    self.modules.add(alias.asname or 'lib')
            return
        if module != 'pynecore.lib' and not module.startswith('pynecore.lib.'):
            return
        prefix = module.split('.')[2:]
        for alias in node.names:
            if alias.name == '*':
                # Wildcards need the module's __all__, which is only knowable
                # by importing pynecore. Unresolvable names then fall through
                # to "not a series", so their diagnostics are kept.
                continue
            self.names[alias.asname or alias.name] = prefix + [alias.name]

    def _import(self, node: ast.Import) -> None:
        for alias in node.names:
            if alias.name != 'pynecore.lib' and not alias.name.startswith('pynecore.lib.'):
                continue
            parts = alias.name.split('.')[2:]
            self.modules.add(alias.asname or (parts[-1] if parts else 'lib'))

    def is_series_name(self, name: str) -> bool:
        chain = self.names.get(name)
        return chain is not None and chain[0] not in NON_SERIES_LIB_ATTRS

    def chain(self, root: str, attrs: list[str]) -> list[str] | None:
        """Normalize `root.<attrs>` to its `lib.*` attribute chain, or None.

        The root is either a lib module alias (`lib.syminfo.x`) or a name
        imported from the lib (`from pynecore.lib import syminfo` — the
        normalizer expands it back to the same `lib.syminfo.x` chain).
        """
        if root in self.modules:
            return attrs
        if root in self.names:
            return self.names[root] + attrs
        return None

    def is_series_chain(self, root: str, attrs: list[str]) -> bool:
        """Whether `root.<attrs>` normalizes to a `lib.*` series access."""
        chain = self.chain(root, attrs)
        return bool(chain) and chain[0] not in NON_SERIES_LIB_ATTRS


class _Analyzer(ast.NodeVisitor):
    """Collects legitimate series-subscript bases and series name references."""

    def __init__(self, tree: ast.Module, columns: _Utf16Columns):
        self.columns = columns
        self.lib = _LibImports(tree)
        self.spans: list[tuple[int, int, int]] = []
        self.refs: list[tuple[int, int, int, str]] = []
        self.problems: list[tuple[int, int, int, str, str]] = []
        # request.security()/security_lower_tf() call sites for the IDE's
        # data-requirement diagnostics (line/col span + literal symbol/tf).
        self.security_calls: list[dict[str, Any]] = []
        self.scope = _Scope(None)
        self._collect_bindings(tree.body, self.scope)

    # --- binding pre-pass ------------------------------------------------

    def _collect_bindings(self, body: Iterable[ast.stmt], scope: _Scope) -> None:
        """Record a scope's own bindings before visiting its statements.

        The compiler registers series slots as it walks, so a read placed
        above its declaration would not resolve there. Collecting up front is
        deliberately more permissive: it keeps the filter stable while a
        declaration is still being typed, and "declared below" is a Pyne-checker
        concern (L5d), not something worth a transient false error here.
        """
        for stmt in _walk_scope(body):
            if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                name = _annotation_name(stmt.annotation)
                if name in SERIES_ANNOTATIONS:
                    scope.series[stmt.target.id] = _render_annotation(stmt.annotation)
                    scope.annotations[stmt.target.id] = _render_annotation(stmt.annotation)
                elif name in PERSISTENT_ANNOTATIONS:
                    # Persistent has no history buffer — a hover ref, never an
                    # indexable series base.
                    scope.annotations[stmt.target.id] = _render_annotation(stmt.annotation)
                    scope.locals.add(stmt.target.id)
                else:
                    scope.locals.add(stmt.target.id)
            elif isinstance(stmt, ast.Assign):
                for target in stmt.targets:
                    for name in _bound_names(target):
                        scope.locals.add(name)
            elif isinstance(stmt, (ast.For, ast.AsyncFor)):
                for name in _bound_names(stmt.target):
                    scope.locals.add(name)
            elif isinstance(stmt, ast.AugAssign):
                for name in _bound_names(stmt.target):
                    scope.locals.add(name)

    # --- visitors --------------------------------------------------------

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_function(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._visit_function(node)

    def _visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        for decorator in node.decorator_list:
            self.visit(decorator)
        for default in [*node.args.defaults, *node.args.kw_defaults]:
            if default is not None:
                self.visit(default)

        scope = _Scope(self.scope)
        args = node.args
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs]:
            scope.params.add(arg.arg)
            if arg.annotation is None:
                continue
            name = _annotation_name(arg.annotation)
            if name in SERIES_ANNOTATIONS:
                scope.series[arg.arg] = _render_annotation(arg.annotation)
                scope.annotations[arg.arg] = _render_annotation(arg.annotation)
            elif name in PERSISTENT_ANNOTATIONS:
                scope.annotations[arg.arg] = _render_annotation(arg.annotation)
        if args.vararg:
            scope.params.add(args.vararg.arg)
        if args.kwarg:
            scope.params.add(args.kwarg.arg)
        self._collect_bindings(node.body, scope)

        outer, self.scope = self.scope, scope
        try:
            for stmt in node.body:
                self.visit(stmt)
        finally:
            self.scope = outer

    def visit_Name(self, node: ast.Name) -> None:
        # Store contexts are hover targets too (`p += 1`, re-assignments, the
        # declaration itself), and pyright's literal narrowing makes exactly
        # those hovers the most misleading — so every occurrence is a ref.
        annotation = self.scope.lookup_annotation(node.id)
        if annotation is not None:
            span = self._span(node)
            if span is not None:
                self.refs.append((*span, annotation))

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if self._is_series_base(node.value):
            span = self._span(node.value)
            if span is not None:
                self.spans.append(span)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        """Pyne-checker: strategy state inside a request.security expression.

        Mirrors `SecurityTransformer._find_forbidden_strategy_state`: the
        expression runs in the security child process, where strategy state
        does not exist — pynecomp rejects it with a SyntaxError at compile
        time. Only direct `strategy.<attr>` chains are detected, exactly like
        the compiler; local aliases fail safe at runtime instead.
        """
        chain = self._lib_chain(node.func)
        if (chain is not None and len(chain) == 2 and chain[0] == 'request'
                and chain[1] in SECURITY_EXPRESSION_ARG):
            self._record_security_call(node, chain[1] == 'security_lower_tf')
            expression = self._call_arg(node, SECURITY_EXPRESSION_ARG[chain[1]], 'expression')
            if expression is not None:
                for bad, attr in self._forbidden_strategy_state(expression):
                    self.problems.append((
                        *_node_span(self.columns, bad), 'pyne-security-strategy-state',
                        f"'strategy.{attr}' cannot be used as the expression "
                        f"argument of request.{chain[1]}() — strategy state is "
                        f"only available in the chart context, not in a "
                        f"security context"))
        self.generic_visit(node)

    def _record_security_call(self, node: ast.Call, is_ltf: bool) -> None:
        """Record a request.security() call: its span and literal symbol/tf.

        A symbol or timeframe argument that is present but not a string literal
        marks the call `dynamic` — the feed is only knowable at run time, so the
        IDE cannot resolve or map it statically.
        """
        symbol = self._literal_arg(node, SECURITY_SYMBOL_ARG, 'symbol')
        timeframe = self._literal_arg(node, SECURITY_TIMEFRAME_ARG, 'timeframe')
        line, col, end_col = _node_span(self.columns, node.func)
        self.security_calls.append({
            'line': line, 'col': col, 'endCol': end_col,
            'symbol': None if symbol is _NON_LITERAL else symbol,
            'timeframe': None if timeframe is _NON_LITERAL else timeframe,
            'isLtf': is_ltf,
            'dynamic': symbol is _NON_LITERAL or timeframe is _NON_LITERAL,
        })

    def _literal_arg(self, node: ast.Call, index: int, keyword: str) -> Any:
        """The string value of a positional/keyword arg, `_NON_LITERAL` when it
        is present but not a string constant, or None when it is absent."""
        arg = self._call_arg(node, index, keyword)
        if arg is None:
            return None
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            return arg.value
        return _NON_LITERAL

    def _lib_chain(self, expr: ast.expr) -> list[str] | None:
        """The `lib.*` chain `expr` normalizes to, honoring parameter shadowing."""
        root = _expr_root(expr)
        if root is None or self.scope.shadows_lib(root):
            return None
        return _lib_chain_of(expr, self.lib)

    @staticmethod
    def _call_arg(node: ast.Call, index: int, keyword: str) -> ast.expr | None:
        for kw in node.keywords:
            if kw.arg == keyword:
                return kw.value
        if index < len(node.args):
            arg = node.args[index]
            return None if isinstance(arg, ast.Starred) else arg
        return None

    def _forbidden_strategy_state(self, expr: ast.expr) -> 'Iterable[tuple[ast.expr, str]]':
        for sub in ast.walk(expr):
            if isinstance(sub, ast.Attribute) and sub.attr in FORBIDDEN_STRATEGY_STATE_ATTRS:
                chain = self._lib_chain(sub)
                if chain is not None and chain[:-1] == ['strategy']:
                    yield sub, sub.attr
            elif isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
                chain = self._lib_chain(sub)
                if (chain is not None and len(chain) == 2 and chain[0] == 'strategy'
                        and chain[1] in FORBIDDEN_STRATEGY_STATE_ATTRS):
                    yield sub, chain[1]

    # --- classification --------------------------------------------------

    def _is_series_base(self, base: ast.expr) -> bool:
        if isinstance(base, ast.Name):
            if self.scope.lookup_series(base.id) is not None:
                return True
            return not self.scope.shadows_lib(base.id) and self.lib.is_series_name(base.id)
        if isinstance(base, ast.Attribute):
            chain = _attribute_chain(base)
            if chain is None:
                return False
            root, attrs = chain
            return not self.scope.shadows_lib(root) and self.lib.is_series_chain(root, attrs)
        return False

    def _span(self, node: ast.expr) -> tuple[int, int, int] | None:
        """The node's 0-based LSP span, or None if it spans several lines."""
        if node.end_lineno is None or node.end_lineno != node.lineno:
            return None
        line = node.lineno - 1
        start = self.columns.convert(line, node.col_offset)
        end = self.columns.convert(line, node.end_col_offset or node.col_offset)
        return line, start, end


def _walk_scope(body: Iterable[ast.stmt]) -> Iterable[ast.stmt]:
    """Yield statements of a scope, without descending into nested functions."""
    for stmt in body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        yield stmt
        for field in ('body', 'orelse', 'finalbody'):
            nested = getattr(stmt, field, None)
            if isinstance(nested, list):
                yield from _walk_scope(nested)
        for handler in getattr(stmt, 'handlers', []) or []:
            yield from _walk_scope(handler.body)


def _attribute_chain(node: ast.Attribute) -> tuple[str, list[str]] | None:
    """Split a pure `name.a.b` chain into its root name and attributes.

    Returns None as soon as anything else (a call, a subscript) sits in the
    chain — those never reach `LibrarySeriesTransformer`'s rewrite.
    """
    attrs: list[str] = []
    current: ast.expr = node
    while isinstance(current, ast.Attribute):
        attrs.append(current.attr)
        current = current.value
    if not isinstance(current, ast.Name):
        return None
    attrs.reverse()
    return current.id, attrs


def _expr_root(expr: ast.expr) -> str | None:
    """The root name of a bare name or pure attribute chain, or None."""
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        split = _attribute_chain(expr)
        return split[0] if split is not None else None
    return None


def _lib_chain_of(expr: ast.expr, lib: _LibImports) -> list[str] | None:
    """Normalize a name/attribute expression to its `lib.*` chain, or None."""
    if isinstance(expr, ast.Name):
        return lib.chain(expr.id, [])
    if isinstance(expr, ast.Attribute):
        split = _attribute_chain(expr)
        if split is None:
            return None
        return lib.chain(*split)
    return None


def _node_span(columns: _Utf16Columns, node: ast.AST) -> tuple[int, int, int]:
    """A node's 0-based LSP span; a multi-line node covers its first line."""
    line = getattr(node, 'lineno', 1) - 1
    col = getattr(node, 'col_offset', 0)
    start = columns.convert(line, col)
    if getattr(node, 'end_lineno', None) == line + 1:
        end_col = getattr(node, 'end_col_offset', None)
        if end_col is not None:
            return line, start, columns.convert(line, end_col)
    return line, start, columns.line_end(line)


class _StructureChecker:
    """Script-structure rules mirroring pynecore's own import-time errors (L5d).

    Each rule reproduces a check pynecore/pynecomp performs when the script is
    first imported — the messages match, only the timing moves into the editor:

    - a runnable script must define `main()` (`script_runner`),
    - `main` must be decorated with a *called* `@script.indicator/strategy/
      library(...)` (the runtime checks `hasattr(main, 'script')`),
    - `Series`/`Persistent` declarations only work inside a function
      (`transformers.series` / `transformers.persistent`),
    - `lib` cannot be imported under an alias (`transformers.import_normalizer`).

    A module-level `main` bound any other way (imported, assigned) satisfies
    the runtime `hasattr(module, 'main')` check, so only its absence is
    flagged and the decorator rule stays silent for those bindings. Unknown
    decorators (anything not resolvable to a lib chain) silence the decorator
    rule too — a wrapper could legitimately set `.script`.
    """

    def __init__(self, tree: ast.Module, lib: _LibImports, columns: _Utf16Columns,
                 require_main: bool = True):
        self.tree = tree
        self.lib = lib
        self.columns = columns
        self.require_main = require_main
        self.problems: list[tuple[int, int, int, str, str]] = []

    def check(self) -> None:
        self._check_lib_alias()
        self._check_module_scope_declarations()
        # `@pyne lib` modules are imported, never run: `main` (and with it the
        # script decorator) has no meaning there, so the whole rule is off.
        if self.require_main:
            self._check_main()

    def _check_lib_alias(self) -> None:
        for node in ast.walk(self.tree):
            if not isinstance(node, ast.ImportFrom) or node.module != 'pynecore':
                continue
            for alias in node.names:
                if alias.name == 'lib' and alias.asname:
                    self.problems.append((
                        *_node_span(self.columns, node), 'pyne-lib-alias',
                        "'lib' must be imported as itself, not as an alias"))

    def _check_module_scope_declarations(self) -> None:
        for stmt in _walk_scope(self.tree.body):
            if not (isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name)):
                continue
            name = _annotation_name(stmt.annotation)
            if name in SERIES_ANNOTATIONS:
                self.problems.append((
                    *_node_span(self.columns, stmt), 'pyne-series-scope',
                    'Series variables must be declared inside a function'))
            elif name in PERSISTENT_ANNOTATIONS:
                self.problems.append((
                    *_node_span(self.columns, stmt), 'pyne-persistent-scope',
                    'Persistent variables must be declared inside a function'))

    def _check_main(self) -> None:
        main_def: ast.FunctionDef | ast.AsyncFunctionDef | None = None
        main_bound = False
        for stmt in _walk_scope(self.tree.body):
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # _walk_scope never yields function defs, but keep the intent
                # explicit if that ever changes.
                continue
            if isinstance(stmt, ast.Assign):
                main_bound |= any('main' in _bound_names(t) for t in stmt.targets)
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                main_bound |= stmt.target.id == 'main'
            elif isinstance(stmt, (ast.Import, ast.ImportFrom)):
                main_bound |= any(
                    (alias.asname or alias.name) == 'main' for alias in stmt.names)
        for stmt in self._scope_function_defs(self.tree.body):
            if stmt.name == 'main':
                main_def = stmt
                break
        if main_def is not None:
            self._check_main_decorators(main_def)
        elif not main_bound:
            line_end = self.columns.line_end(0)
            self.problems.append((
                0, 0, line_end, 'pyne-main-missing',
                "Pyne script must have a 'main' function to run"))

    def _scope_function_defs(
        self, body: list[ast.stmt]
    ) -> Iterable[ast.FunctionDef | ast.AsyncFunctionDef]:
        """Module-scope function defs, including conditionally defined ones."""
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                yield stmt
                continue
            if isinstance(stmt, (ast.ClassDef, ast.Lambda)):
                continue
            for field in ('body', 'orelse', 'finalbody'):
                nested = getattr(stmt, field, None)
                if isinstance(nested, list):
                    yield from self._scope_function_defs(nested)
            for handler in getattr(stmt, 'handlers', []) or []:
                yield from self._scope_function_defs(handler.body)

    def _check_main_decorators(self, fn: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        resolved: list[tuple[list[str], bool, ast.expr]] = []
        for decorator in fn.decorator_list:
            called = isinstance(decorator, ast.Call)
            target = decorator.func if isinstance(decorator, ast.Call) else decorator
            chain = _lib_chain_of(target, self.lib)
            if chain is None:
                return
            resolved.append((chain, called, decorator))
        for chain, called, decorator in resolved:
            if len(chain) == 2 and chain[0] == 'script' and chain[1] in SCRIPT_DECORATORS:
                if called:
                    return
                # Bare `@script.indicator` calls the factory with `main` as its
                # title and never sets `.script` — a subtle runtime breakage.
                self.problems.append((
                    *_node_span(self.columns, decorator), 'pyne-main-undecorated',
                    f"'@script.{chain[1]}' must be applied as a call: "
                    f"'@script.{chain[1]}(...)'"))
                return
        prefix = 'async def ' if isinstance(fn, ast.AsyncFunctionDef) else 'def '
        line = fn.lineno - 1
        start = self.columns.convert(line, fn.col_offset)
        end = self.columns.convert(line, fn.col_offset + len(prefix) + len(fn.name))
        self.problems.append((
            line, start, end, 'pyne-main-undecorated',
            "The 'main' function must be decorated with @script.indicator(...), "
            "@script.strategy(...) or @script.library(...)"))



_EDGE_NODE_LABELS = {
    'AsyncFunctionDef': '`async def`', 'AsyncFor': '`async for`',
    'AsyncWith': '`async with`', 'Await': '`await`',
    'Try': '`try`', 'TryStar': '`try`', 'Raise': '`raise`',
    'With': '`with`', 'Delete': '`del`',
    'Global': '`global`', 'Nonlocal': '`nonlocal`', 'Match': '`match`',
    'Yield': '`yield`', 'YieldFrom': '`yield from`',
    'List': 'A list literal', 'Dict': 'A dict literal',
    'Set': 'A set literal', 'ListComp': 'A list comprehension',
    'SetComp': 'A set comprehension', 'DictComp': 'A dict comprehension',
    'GeneratorExp': 'A generator expression', 'JoinedStr': 'An f-string',
    'NamedExpr': 'A `:=` assignment', 'Starred': 'A starred expression',
    'Slice': 'A slice',
}

_EDGE_OP_SYMBOLS = {
    'BitOr': '|', 'BitAnd': '&', 'BitXor': '^', 'LShift': '<<',
    'RShift': '>>', 'MatMult': '@', 'Invert': '~', 'Is': 'is',
    'IsNot': 'is not', 'In': 'in', 'NotIn': 'not in',
}

def _own_returns(body: Iterable[ast.stmt]) -> Iterable[ast.expr]:
    """Yield the values a function body returns, nested definitions left out.

    An ``elif`` chain nests as deep as it is long: the walk keeps its own stack.
    """
    pending = list(reversed(list(body)))
    while pending:
        stmt = pending.pop()
        if isinstance(stmt, ast.Return):
            if stmt.value is not None:
                yield stmt.value
        elif not isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            pending.extend(reversed([*getattr(stmt, 'body', ()), *getattr(stmt, 'orelse', ())]))


class _EdgeChecker:
    """Fail-closed linter for the Pyne Edge profile (F8).

    Edge (`@pyne edge`) is a strict Pine-compatible Python subset — a DSL
    bounded by ``pyneide_edge_rules``. In deliberate CONTRAST to the
    structure rules above, every construct the profile does not explicitly
    allow is an error: Edge scripts are a portability promise (web/WASM
    runtime, a possible future static compiler), so an unresolvable
    construct cannot be given the benefit of the doubt.

    The check is a single walk, on a stack of its own so a source nested as
    deep as the parser allows is answered, that stops descending into a
    disallowed node (one error per construct, not one per child), plus
    structural rules for nodes that are allowed but constrained:
    imports (PyneCore API + `lib.*` user libraries + `dataclasses` only,
    no star imports),
    decorators (`@script.*(...)`, `@method`, `@udt`/`@dataclass` only),
    classes (bases-less field lists with undecorated methods, and Pine enums:
    a string enum base over `member = 'title'` assignments), bare-name
    calls (defined functions, imported names and a small builtin whitelist),
    function signatures
    (plain positional parameters), subscript stores, attribute stores on
    functions/modules, a slice anywhere but the prefix unpack
    `a, b = f(...)[:2]`, `lambda` anywhere outside a
    `field(default_factory=lambda: ...)` UDT field default, reads of a lib
    name that resolve to the Python builtin of the same name, and escape
    sequences a string literal is written with (read from the source text).
    """

    def __init__(self, tree: ast.Module, source: str, lib: _LibImports,
                 columns: _Utf16Columns):
        self.tree = tree
        # The source lines as bytes, split where ast counts lines: ast's
        # columns are UTF-8 byte offsets.
        self.source_lines = source.encode('utf-8').splitlines()
        self.lib = lib
        self.columns = columns
        # The root lib's star import binds every lib name. It is reported
        # once, its uses must not cascade.
        wildcard = any(isinstance(node, ast.ImportFrom) and node.module == 'pynecore.lib'
                       and any(alias.name == '*' for alias in node.names)
                       for node in ast.walk(tree))
        names = _edge_rules.LIB_BUILTIN_NAMES if _edge_rules is not None else {}
        module_lib = _module_wide_lib_names(tree)
        # Lib name -> what it stands for, for every lib name that Python's
        # builtins would answer in this module.
        self.lib_builtins: dict[str, str] = {} if wildcard else {
            name: hint for name, hint in names.items() if name not in module_lib}
        # The names the module's statements leave in its namespace, each with
        # the source position from which it is bound: what an annotation
        # without a value declares is not among them.
        self.module_bound_from: dict[str, tuple[int, int]] = _binding_points(tree.body)
        # Class node id -> the names its body statements visited so far left
        # in the class namespace.
        self.class_bound: dict[int, set[str]] = {}
        # Scope node id -> its locals and the names it declares `global`.
        self.scope_names: dict[int, tuple[frozenset[str], frozenset[str]]] = {}
        # What the walk does next, last first.
        self.todo: list[Callable[[], None]] = []
        self.problems: list[tuple[int, int, int, str, str]] = []
        # name -> (module, original name) for every `from X import y [as z]`
        self.from_imports: dict[str, tuple[str, str]] = {}
        # Every name any import binds (allowed or not — a disallowed import
        # is already reported once; its uses should not cascade).
        self.import_bound: set[str] = set()
        self.def_names: set[str] = set()
        self.allowed_lambdas: set[int] = set()
        self.allowed_lists: set[int] = set()
        self.allowed_slices: set[int] = set()
        self.allowed_dicts: set[int] = set()

    def check(self) -> None:
        if _edge_rules is None:  # pragma: no cover - partial deployment
            return
        self._collect()
        self.todo.append(partial(self._visit, self.tree, ()))
        while self.todo:
            self.todo.pop()()

    # --- collection pre-pass ---------------------------------------------

    def _collect(self) -> None:
        for node in ast.walk(self.tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                self.def_names.add(node.name)
            elif isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    self.from_imports[alias.asname or alias.name] = (
                        node.module or '', alias.name)
                    self.import_bound.add(alias.asname or alias.name)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    self.import_bound.add(alias.asname or alias.name.split('.')[0])
        # `field(default_factory=lambda: ...)` is the one legitimate lambda:
        # a UDT field's default, which the emitter produces too — and only
        # there, as the value of a field in a decorated class body.
        factory = _FactoryFields(self.tree)
        for node in ast.walk(self.tree):
            if (not isinstance(node, ast.ClassDef) or len(node.decorator_list) != 1
                    or not self._decorator_ok(node.decorator_list[0],
                                              _edge_rules.ALLOWED_CLASS_DECORATORS)):
                continue
            for call in factory.of(node):
                self.allowed_lambdas.add(id(call.keywords[0].value))
        # `__all__ = ['name', ...]` at module level is the one legitimate
        # list literal (the library emitter produces it).
        for stmt in self.tree.body:
            if (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1
                    and isinstance(stmt.targets[0], ast.Name)
                    and stmt.targets[0].id == '__all__'
                    and isinstance(stmt.value, ast.List)
                    and all(isinstance(e, ast.Constant)
                            and isinstance(e.value, str)
                            for e in stmt.value.elts)):
                self.allowed_lists.add(id(stmt.value))
        # `a, b = f(...)[:2]` is the one legitimate slice: the prefix unpack
        # of a call's tuple (the emitter produces it).
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Assign):
                prefix = _prefix_unpack_slice(node)
                if prefix is not None:
                    self.allowed_slices.add(id(prefix))
        # `return {'name': value, ...}` in the script function's own body is
        # the one legitimate dict literal: the values the script outputs, by name.
        for stmt in self.tree.body:
            if not isinstance(stmt, ast.FunctionDef) or not any(
                    self._decorator_ok(decorator, frozenset(), allow_script=True)
                    for decorator in stmt.decorator_list):
                continue
            for result in _own_returns(stmt.body):
                if isinstance(result, ast.Dict) and all(
                        isinstance(key, ast.Constant) and isinstance(key.value, str)
                        for key in result.keys):
                    self.allowed_dicts.add(id(result))

    # --- the walk ---------------------------------------------------------

    def _visit(self, node: ast.AST, scopes: tuple[ast.AST, ...]) -> None:
        """Check one node and schedule its children.

        ``scopes`` are the functions, classes and lambdas whose body the node
        stands in, innermost last.
        """
        kind = type(node).__name__
        if isinstance(node, (ast.expr_context, ast.boolop, ast.operator,
                             ast.unaryop, ast.cmpop)):
            return
        if kind == 'List' and id(node) in self.allowed_lists:
            # `__all__ = [...]`: the children are validated string constants,
            # only their escapes are left to check.
            for element in node.elts:
                self._check_string(element)
            return
        if kind == 'Slice' and id(node) in self.allowed_slices:
            return  # its one child is the validated integer bound
        if kind == 'Dict' and id(node) in self.allowed_dicts:
            # Its keys are string constants; the values are ordinary expressions.
            steps: list[Callable[[], None]] = []
            for key, value in zip(node.keys, node.values):
                steps += [partial(self._check_string, key), partial(self._visit, value, scopes)]
            self.todo.extend(reversed(steps))
            return
        if kind not in _edge_rules.ALLOWED_NODES and hasattr(node, 'lineno'):
            label = _EDGE_NODE_LABELS.get(kind, f'`{kind}`')
            self._problem(node, _codes.EDGE_SYNTAX, label)
            return  # children are implied by the construct itself
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            self._check_import(node)
        elif isinstance(node, ast.FunctionDef):
            self._check_function(node)
        elif isinstance(node, ast.ClassDef):
            self._check_class(node)
        elif isinstance(node, ast.Call):
            if self._builtin_read(node.func, scopes) is None:
                self._check_call(node)
        elif isinstance(node, ast.Name):
            name = self._builtin_read(node, scopes)
            if name is not None:
                self._problem(node, _codes.EDGE_PYTHON_BUILTIN, name,
                              self.lib_builtins[name])
        elif isinstance(node, ast.Lambda):
            if id(node) not in self.allowed_lambdas:
                self._problem(node, _codes.EDGE_LAMBDA)
                return
        elif isinstance(node, ast.Assert):
            msg = node.msg
            if msg is not None and not (isinstance(msg, ast.Constant)
                                        and isinstance(msg.value, str)):
                self._problem(msg, _codes.EDGE_ASSERT_MESSAGE)
                # The rejected message is one problem; the condition is still read.
                self.todo.append(partial(self._visit, node.test, scopes))
                return
        elif isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Store):
            self._problem(node, _codes.EDGE_SUBSCRIPT_ASSIGNMENT)
        elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Store):
            self._check_attribute_store(node)
        elif isinstance(node, (ast.BinOp, ast.AugAssign)):
            self._check_op(node, node.op, _edge_rules.ALLOWED_BIN_OPS)
        elif isinstance(node, ast.UnaryOp):
            self._check_op(node, node.op, _edge_rules.ALLOWED_UNARY_OPS)
        elif isinstance(node, ast.BoolOp):
            self._check_op(node, node.op, _edge_rules.ALLOWED_BOOL_OPS)
        elif isinstance(node, ast.Compare):
            for op in node.ops:
                self._check_op(node, op, _edge_rules.ALLOWED_CMP_OPS)
        elif isinstance(node, ast.Constant):
            self._check_string(node)
        # Decorators, defaults and annotations belong to the enclosing scope;
        # only the body enters the function's, class's or lambda's own.
        body_scopes = (*scopes, node) if isinstance(
            node, (ast.FunctionDef, ast.ClassDef, ast.Lambda)) else scopes
        # A class body runs statement by statement: its bindings are recorded
        # after each one, so a read knows whether its class binding exists yet.
        class_bound = (self.class_bound.setdefault(id(node), set())
                       if isinstance(node, ast.ClassDef) else None)
        steps = []
        for field, value in ast.iter_fields(node):
            child_scopes = body_scopes if field == 'body' else scopes
            if isinstance(value, ast.AST):
                steps.append(partial(self._visit, value, child_scopes))
            elif isinstance(value, list):
                for child in value:
                    if isinstance(child, ast.AST):
                        steps.append(partial(self._visit, child, child_scopes))
                        if (class_bound is not None and field == 'body'
                                and isinstance(child, ast.stmt)):
                            steps.append(partial(class_bound.update,
                                                 _binding_points([child]).keys()))
        self.todo.extend(reversed(steps))

    def _builtin_read(self, node: ast.expr, scopes: tuple[ast.AST, ...]) -> str | None:
        """The lib name a read resolves to Python's builtin for, or None.

        The checker's own scope rule decides. It reads the tree alone, so
        every interpreter gets the same answer, and where interpreters differ
        it takes the reading that reaches the builtin:

        - A function, a lambda, a class body and a comprehension are scopes. A
          comprehension's bindings, a ``:=`` target among them, stay inside
          it. Decorators, parameter defaults and annotations, the return
          annotation, base classes and class keywords stand in the enclosing
          scope.
        - An annotation is a read where it stands, whether or not the
          interpreter evaluates it.
        - A scope's locals are its parameters, its type parameters and every
          name it binds itself: a store or ``del`` target, a definition's
          name, an import, an ``except ... as`` name, a ``match`` capture. A
          name the scope declares ``global`` or ``nonlocal`` is no local of
          it, wherever the declaration stands.
        - A read in a function or lambda body is a binding when the name is a
          local of that body or of an enclosing function or lambda; a scope on
          the way that declares it ``global`` sends the read to the module. A
          class scope is seen by its own body only: there a local of the
          class is the binding once a body statement binding it ran, and
          ahead of that the read goes to the module.
        - At the module, a read is the builtin unless a module statement
          binds the name (an annotation without a value binds nothing). The
          module is initialized top to bottom: a read that runs meanwhile (at
          module level, in a class body there, in a default or a decorator)
          sees only a binding made ahead of it. A function or lambda body is
          taken to run once the module is initialized, and sees every binding.

        A source Python's compiler rejects (``def f(a, a)``, a ``nonlocal``
        without a binding, a declaration after a use) is read by the same
        rule: compiling reports the error itself.
        """
        if not (isinstance(node, ast.Name) and node.id in self.lib_builtins
                and isinstance(node.ctx, ast.Load)):
            return None
        name = node.id
        for depth, owner in enumerate(reversed(scopes)):
            names = self.scope_names.get(id(owner))
            if names is None:
                names = self.scope_names[id(owner)] = _scope_locals(owner)
            local, declared_global = names
            if isinstance(owner, ast.ClassDef):
                if depth:
                    continue
                if name in declared_global:
                    break
                if name in local:
                    if name in self.class_bound.get(id(owner), ()):
                        return None
                    break
                continue
            if name in declared_global:
                break
            if name in local:
                return None
        bound_from = self.module_bound_from.get(name)
        if bound_from is None:
            return name
        if any(isinstance(owner, (ast.FunctionDef, ast.Lambda)) for owner in scopes) \
                or bound_from <= (node.lineno, node.col_offset):
            return None
        return name

    # --- structural rules -------------------------------------------------

    def _check_import(self, node: ast.Import | ast.ImportFrom) -> None:
        if isinstance(node, ast.ImportFrom):
            if node.level:
                self._problem(node, _codes.EDGE_IMPORT, 'A relative import')
                return
            if any(alias.name == '*' for alias in node.names):
                self._problem(node, _codes.EDGE_IMPORT,
                              'A star import (import the names one by one)')
                return
            module = node.module or ''
            if _has_allowed_prefix(module):
                return
            allowed = _edge_rules.ALLOWED_FROM_MODULES.get(module)
            if allowed is None:
                self._problem(node, _codes.EDGE_IMPORT, f'The module `{module}`')
                return
            for alias in node.names:
                if alias.name not in allowed:
                    self._problem(node, _codes.EDGE_IMPORT,
                                  f'`{module}.{alias.name}`')
            return
        for alias in node.names:
            if not _has_allowed_prefix(alias.name):
                self._problem(node, _codes.EDGE_IMPORT, f'The module `{alias.name}`')

    def _check_function(self, node: ast.FunctionDef) -> None:
        if _has_special_parameters(node.args):
            self._problem(node, _codes.EDGE_SYNTAX,
                          'A `*args`, `**kwargs` or keyword-only parameter')
        for decorator in node.decorator_list:
            if not self._decorator_ok(decorator,
                                      _edge_rules.ALLOWED_FUNC_DECORATORS,
                                      allow_script=True):
                self._problem(decorator, _codes.EDGE_DECORATOR)

    def _check_class(self, node: ast.ClassDef) -> None:
        if self._is_protocol_shim(node):
            return
        if self._is_enum(node):
            self._check_enum(node)
            return
        if node.bases or node.keywords:
            self._problem(node, _codes.EDGE_CLASS,
                          'A class cannot have base classes or keywords.')
        decorators = node.decorator_list
        if len(decorators) != 1 or not self._decorator_ok(
                decorators[0], _edge_rules.ALLOWED_CLASS_DECORATORS):
            self._problem(node, _codes.EDGE_CLASS,
                          'A class needs exactly one `@udt` or `@dataclass` decorator.')
        body = node.body
        if body and _is_docstring(body[0]):
            body = body[1:]
        for stmt in body:
            if isinstance(stmt, ast.FunctionDef):
                self._check_member(stmt)
            elif not isinstance(stmt, (ast.AnnAssign, ast.Pass)):
                self._problem(stmt, _codes.EDGE_CLASS,
                              'A class body can hold only annotated fields and methods.')

    def _check_member(self, node: ast.FunctionDef) -> None:
        """A method in a class body: Pine's `method m(Type this)`, spelled
        in the class, so it is undecorated and takes its receiver first."""
        if node.decorator_list:
            self._problem(node, _codes.EDGE_CLASS,
                          'A method in a class body takes no decorator.')
        elif not (node.args.posonlyargs or node.args.args):
            self._problem(node, _codes.EDGE_CLASS,
                          'A method takes its receiver as its first parameter.')

    def _is_enum(self, node: ast.ClassDef) -> bool:
        """A Pine `enum`: a class whose single base is a string enum base of
        the profile, under whatever name it was imported."""
        return (len(node.bases) == 1 and isinstance(node.bases[0], ast.Name)
                and self.from_imports.get(node.bases[0].id) in _edge_rules.ENUM_BASES)

    def _check_enum(self, node: ast.ClassDef) -> None:
        """An enum declares its members and nothing else: each one is its
        title, a string literal assigned to the member's name."""
        if node.keywords or node.decorator_list:
            self._problem(node, _codes.EDGE_CLASS,
                          'An enum takes no decorator and no class keywords.')
        body = node.body
        if body and _is_docstring(body[0]):
            body = body[1:]
        for stmt in body:
            if isinstance(stmt, ast.Pass):
                continue
            if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1
                    and isinstance(stmt.targets[0], ast.Name)
                    and isinstance(stmt.value, ast.Constant)
                    and isinstance(stmt.value.value, str)):
                self._problem(stmt, _codes.EDGE_CLASS,
                              'An enum body can hold only `member = \'title\'` assignments.')

    def _is_protocol_shim(self, node: ast.ClassDef) -> bool:
        """A library-export signature shim: `class _ProtocolX(Protocol)` with
        only ellipsis-body method declarations (the emitter's export typing
        scaffolding) — the one class form allowed besides @udt/@dataclass."""
        if (len(node.bases) != 1 or node.keywords or node.decorator_list
                or not isinstance(node.bases[0], ast.Name)
                or self.from_imports.get(node.bases[0].id)
                != ('typing', 'Protocol')):
            return False
        body = node.body
        if body and _is_docstring(body[0]):
            body = body[1:]
        return bool(body) and all(
            isinstance(stmt, ast.FunctionDef)
            and len(stmt.body) == 1
            and isinstance(stmt.body[0], ast.Expr)
            and isinstance(stmt.body[0].value, ast.Constant)
            and stmt.body[0].value.value is Ellipsis
            for stmt in body)

    def _check_call(self, node: ast.Call) -> None:
        func = node.func
        if not isinstance(func, ast.Name):
            return
        name = func.id
        if (name in self.def_names or name in self.import_bound
                or name in _edge_rules.ALLOWED_BUILTIN_CALLS):
            return
        self._problem(func, _codes.EDGE_CALL, name, _builtin_list())

    def _check_attribute_store(self, node: ast.Attribute) -> None:
        chain = _attribute_chain(node)
        if chain is None:
            return
        root = chain[0]
        if (root in self.def_names or root in self.import_bound
                or root in self.lib.modules):
            self._problem(node, _codes.EDGE_ATTRIBUTE_ASSIGNMENT, root)

    def _decorator_ok(self, decorator: ast.expr,
                      allowed: 'frozenset[tuple[str, str]]',
                      allow_script: bool = False) -> bool:
        if allow_script:
            target = decorator.func if isinstance(decorator, ast.Call) else decorator
            chain = _lib_chain_of(target, self.lib)
            if (chain is not None and len(chain) == 2 and chain[0] == 'script'
                    and chain[1] in SCRIPT_DECORATORS):
                # The un-called form is a script-structure error already
                # (pyne-main-undecorated) — no second report here.
                return True
        if isinstance(decorator, ast.Name):
            return self.from_imports.get(decorator.id) in allowed
        return False

    def _check_op(self, node: ast.AST, op: ast.AST, allowed: 'frozenset[str]') -> None:
        kind = type(op).__name__
        if kind not in allowed:
            symbol = _EDGE_OP_SYMBOLS.get(kind, kind)
            self._problem(node, _codes.EDGE_SYNTAX, f'The `{symbol}` operator')

    def _check_string(self, node: ast.AST) -> None:
        """Report every disallowed escape a string literal is written with, at
        the escape itself."""
        if not (isinstance(node, ast.Constant) and isinstance(node.value, str)):
            return
        for line, start, end, text in _string_escapes(
                self.source_lines, node, _edge_rules.DISALLOWED_STRING_ESCAPES):
            code = _codes.EDGE_SYNTAX
            self.problems.append((line, self.columns.convert(line, start),
                                  self.columns.convert(line, end), code.code,
                                  code.render(_escape_label(text))))

    def _problem(self, node: ast.AST, code: '_codes.Code', *args: str) -> None:
        self.problems.append((*_node_span(self.columns, node), code.code, code.render(*args)))


def _string_escapes(lines: 'list[bytes]', node: ast.Constant,
                    letters: 'frozenset[str]') -> 'list[tuple[int, int, int, str]]':
    """The escapes a string constant's source writes with one of ``letters``.

    The parsed value no longer shows how a character was written, so the
    source text the node spans is lexed again: one or more literals (implicit
    concatenation), with whitespace, line continuations and comments between
    them. A raw literal has no escapes, and an escaped backslash is skipped
    whole, so ``\\\\N`` is no escape.

    :param lines: The source lines as bytes, split where ast counts lines
    :param node: A constant parsed from string literals
    :param letters: The letters after the backslash to report
    :return: ``(line, start, end, text)`` per escape: the 0-based line, the
             UTF-8 byte columns and the escape as written
    """
    first = node.lineno - 1
    last = (node.end_lineno or node.lineno) - 1
    text = b'\n'.join(lines[first:last + 1])
    stop = len(text) - len(lines[last]) + (node.end_col_offset or 0) if last < len(lines) \
        else len(text)
    wanted = {letter.encode('ascii') for letter in letters}
    found: list[tuple[int, int, int, str]] = []
    i = node.col_offset
    while i < stop:
        char = text[i:i + 1]
        if char == b'#':
            newline = text.find(b'\n', i)
            i = stop if newline < 0 else newline
            continue
        if not char.isalpha() and char not in (b'"', b"'"):
            i += 1  # whitespace, a newline or a line continuation
            continue
        quote = i
        while text[quote:quote + 1].isalpha():
            quote += 1
        raw = b'r' in text[i:quote].lower()
        delimiter = text[quote:quote + 1] * (3 if text[quote:quote + 3] in (b'"""', b"'''") else 1)
        if not delimiter:
            break
        i = quote + len(delimiter)
        while i < stop and not text.startswith(delimiter, i):
            if text[i:i + 1] != b'\\':
                i += 1
                continue
            letter = text[i + 1:i + 2]
            if not raw and letter in wanted:
                end = i + 2
                if letter == b'N' and text[end:end + 1] == b'{':
                    end = text.find(b'}', end) + 1 or end
                line_start = text.rfind(b'\n', 0, i) + 1
                found.append((first + text.count(b'\n', 0, i), i - line_start,
                              end - line_start, text[i:end].decode('utf-8', 'replace')))
            i += 2
        i += len(delimiter)
    return found


def _escape_label(text: str) -> str:
    """How an escape is named as the subject of the profile's message."""
    if text.startswith('\\N'):
        return f'The named Unicode escape `{text}`'
    return f'The escape `{text}`'


def _has_allowed_prefix(module: str) -> bool:
    return any(module == prefix or module.startswith(prefix + '.')
               for prefix in _edge_rules.ALLOWED_IMPORT_PREFIXES)


def _has_parameters(args: ast.arguments) -> bool:
    return bool(args.posonlyargs or args.args or args.kwonlyargs
                or args.vararg or args.kwarg)


def _dotted_name(node: ast.expr) -> str | None:
    """Render a dotted name expression, or None when it is not one."""
    parts: list[str] = []
    current: ast.expr = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if not isinstance(current, ast.Name):
        return None
    parts.append(current.id)
    return '.'.join(reversed(parts))


class _FactoryFields:
    """The `field(default_factory=...)` defaults of a module's UDT classes.

    Mirrors PyneCore's `transformers.factory_fields.FactoryFields`: only a
    direct annotated field of a `@udt` / `@dataclass` class whose default
    calls the name bound to `dataclasses.field` AT THAT STATEMENT (a later
    import, definition or assignment of the name counterfeits it), with a
    zero-argument lambda as its only keyword and no positional arguments,
    is dataclass plumbing. Any other call carrying a `default_factory`
    keyword is an ordinary call.
    """

    __slots__ = ('body', 'top_index')

    def __init__(self, tree: ast.Module):
        self.body = tree.body
        # Every class's top-level statement index
        self.top_index: dict[int, int] = {}
        for index, stmt in enumerate(tree.body):
            for node in ast.walk(stmt):
                if isinstance(node, ast.ClassDef):
                    self.top_index[id(node)] = index

    def _binding(self, name: str, before: int) -> str | None:
        """What `name` denotes at statement `before`: 'field', 'dataclasses' or other."""
        binding: str | None = None
        for stmt in self.body[:before]:
            if isinstance(stmt, ast.ImportFrom):
                for alias in stmt.names:
                    if (alias.asname or alias.name) == name:
                        binding = 'field' if (stmt.module == 'dataclasses' and not stmt.level
                                              and alias.name == 'field') else 'other'
            elif isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    if (alias.asname or alias.name.split('.')[0]) == name:
                        binding = 'dataclasses' if alias.name == 'dataclasses' else 'other'
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                if stmt.name == name:
                    binding = 'other'
            else:
                for node in ast.walk(stmt):
                    if isinstance(node, ast.Name) and node.id == name \
                            and isinstance(node.ctx, ast.Store):
                        binding = 'other'
        return binding

    def of(self, cls: ast.ClassDef) -> list[ast.Call]:
        """The factory-default calls of a class, empty for a class that is no UDT."""
        if not any((_dotted_name(decorator) or '').rsplit('.', 1)[-1] in ('udt', 'dataclass')
                   for decorator in cls.decorator_list):
            return []
        before = self.top_index.get(id(cls), len(self.body))
        out: list[ast.Call] = []
        for stmt in cls.body:
            value = stmt.value if isinstance(stmt, ast.AnnAssign) else None
            if not isinstance(value, ast.Call) or len(value.keywords) != 1 or value.args:
                continue
            keyword = value.keywords[0]
            factory = keyword.value
            if (keyword.arg != 'default_factory' or not isinstance(factory, ast.Lambda)
                    or _has_parameters(factory.args)):
                continue
            func = value.func
            if (isinstance(func, ast.Name) and self._binding(func.id, before) == 'field') or (
                    isinstance(func, ast.Attribute) and func.attr == 'field'
                    and isinstance(func.value, ast.Name)
                    and self._binding(func.value.id, before) == 'dataclasses'):
                out.append(value)
        return out


def _has_special_parameters(args: ast.arguments) -> bool:
    return bool(args.posonlyargs or args.kwonlyargs or args.vararg or args.kwarg)


def _prefix_unpack_slice(stmt: ast.Assign) -> ast.Slice | None:
    """The slice of a prefix unpack `a, b = f(...)[:2]`, or None.

    The value is a call sliced by a constant, non-negative upper bound with no
    lower bound and no step, and the single tuple target has exactly as many
    elements as that bound, none of them starred."""
    if len(stmt.targets) != 1 or not isinstance(stmt.targets[0], ast.Tuple):
        return None
    targets, value = stmt.targets[0].elts, stmt.value
    if not (isinstance(value, ast.Subscript) and isinstance(value.value, ast.Call)
            and isinstance(value.slice, ast.Slice)):
        return None
    bounds = value.slice
    upper = bounds.upper
    if (bounds.lower is not None or bounds.step is not None
            or not isinstance(upper, ast.Constant) or type(upper.value) is not int
            or upper.value != len(targets)
            or any(isinstance(target, ast.Starred) for target in targets)):
        return None
    return bounds


def _is_docstring(stmt: ast.stmt) -> bool:
    return (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant)
            and isinstance(stmt.value.value, str))


def _builtin_list() -> str:
    return ', '.join(sorted(_edge_rules.ALLOWED_BUILTIN_CALLS))


def _bound_names(target: ast.expr) -> Iterable[str]:
    if isinstance(target, ast.Name):
        yield target.id
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            yield from _bound_names(elt)
    elif isinstance(target, ast.Starred):
        yield from _bound_names(target.value)


def _is_lib_path(module: str) -> bool:
    return module == 'pynecore.lib' or module.startswith('pynecore.lib.')


def _module_wide_lib_names(tree: ast.Module) -> set[str]:
    """The names PyneCore's lowering binds to the lib module-wide.

    The import normalizer reads the module-level lib imports, and the import
    lifter moves a `from pynecore.lib... import` standing directly in a
    function body to module level. Any other lib import binds in its own
    scope, where the symbol table answers for it.
    """
    stmts: list[ast.stmt] = list(tree.body)
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef):
            stmts.extend(stmt for stmt in node.body
                         if isinstance(stmt, ast.ImportFrom) and _is_lib_path(stmt.module or ''))
    names: set[str] = set()
    for stmt in stmts:
        if isinstance(stmt, ast.ImportFrom):
            module = stmt.module or ''
            if module == 'pynecore':
                names.update(alias.asname or 'lib' for alias in stmt.names if alias.name == 'lib')
            elif _is_lib_path(module):
                names.update(alias.asname or alias.name for alias in stmt.names)
        elif isinstance(stmt, ast.Import):
            # The normalizer reads a lib module by its last part
            names.update(alias.asname or alias.name.rpartition('.')[2]
                         for alias in stmt.names if _is_lib_path(alias.name))
    return names


def _scope_locals(owner: ast.AST) -> tuple[frozenset[str], frozenset[str]]:
    """A scope's locals and the names it declares ``global``, by the checker's scope rule.

    ``owner`` is a function, a class or a lambda. The locals are its
    parameters, its type parameters and every name its own body binds, less
    what it declares ``global`` or ``nonlocal``.
    """
    bound: set[str] = set()
    declared_global: set[str] = set()
    declared_nonlocal: set[str] = set()
    pending: list[ast.AST]
    if isinstance(owner, ast.ClassDef):
        pending = list(owner.body)
    elif isinstance(owner, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        args = owner.args
        bound.update(arg.arg for arg in (*args.posonlyargs, *args.args, *args.kwonlyargs,
                                         args.vararg, args.kwarg) if arg is not None)
        pending = [owner.body] if isinstance(owner, ast.Lambda) else list(owner.body)
    else:
        pending = []
    bound.update(param.name for param in getattr(owner, 'type_params', ()))
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            # Its name binds here, and what runs at its definition runs here:
            # decorators, defaults, annotations, base classes.
            bound.add(node.name)
            pending.extend(node.decorator_list)
            if isinstance(node, ast.ClassDef):
                pending.extend(node.bases)
                pending.extend(node.keywords)
            else:
                pending.append(node.args)
                if node.returns is not None:
                    pending.append(node.returns)
            continue
        if isinstance(node, ast.Lambda):
            pending.extend(node.args.defaults)
            pending.extend(default for default in node.args.kw_defaults if default is not None)
            continue
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            continue
        if type(node).__name__ == 'TypeAlias':
            # Its type parameters and its value are a scope of their own; the
            # class exists from Python 3.12 on, so it is matched by name.
            pending.append(getattr(node, 'name'))
            continue
        if isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Load):
                bound.add(node.id)
        elif isinstance(node, ast.Import):
            bound.update(alias.asname or alias.name.split('.')[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            bound.update(alias.asname or alias.name for alias in node.names if alias.name != '*')
        elif isinstance(node, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)):
            if node.name is not None:
                bound.add(node.name)
        elif isinstance(node, ast.MatchMapping):
            if node.rest is not None:
                bound.add(node.rest)
        elif isinstance(node, ast.Global):
            declared_global.update(node.names)
        elif isinstance(node, ast.Nonlocal):
            declared_nonlocal.update(node.names)
        pending.extend(ast.iter_child_nodes(node))
    return frozenset(bound - declared_global - declared_nonlocal), frozenset(declared_global)


def _binding_points(body: Iterable[ast.stmt]) -> dict[str, tuple[int, int]]:
    """The names module- or class-body statements leave in that namespace,
    each with the source position from which the first of them binds it.

    A name is bound once its statement ran (a loop target once the iterable
    is evaluated, ahead of the loop body). A definition or an import binds its
    name, an annotation without a value binds nothing, and a nested scope (a
    definition's body, a lambda, a comprehension) binds inside itself.
    """
    points: dict[str, tuple[int, int]] = {}
    pending: list[tuple[ast.AST, tuple[int, int]]] = [(stmt, _end(stmt)) for stmt in body]
    while pending:
        node, at = pending.pop()
        if isinstance(node, ast.stmt):
            at = _end(node)
        names: Iterable[str] = ()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names = (node.name,)
        elif isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp,
                               ast.GeneratorExp)) or (
                isinstance(node, ast.AnnAssign) and node.value is None):
            continue
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names = (node.id,)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            names = [alias.asname or alias.name.split('.')[0] for alias in node.names]
        for name in names:
            if name not in points or at < points[name]:
                points[name] = at
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        loop = node if isinstance(node, (ast.For, ast.AsyncFor)) else None
        for child in ast.iter_child_nodes(node):
            pending.append((child, _end(loop.iter) if loop is not None and child is loop.target
                            else at))
    return points


def _end(node: ast.stmt | ast.expr) -> tuple[int, int]:
    """Where a node's source ends."""
    return node.end_lineno or node.lineno, node.end_col_offset or 0


def _is_internal_test_module(tree: ast.Module) -> bool:
    """Whether the module is pynecore-internal rather than a user script.

    pynecore's own test suite keeps `@pyne` modules that deliberately break
    the script rules: pytest-plugin test modules (module-level `__test_*__`
    functions) hold undecorated/duplicated `main` bodies as test data, and
    already-transformed AST fixtures bind `__pyne*__` dunders. The checker
    stays entirely silent on those — every finding there would be noise.
    """
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.startswith('__test_') and stmt.name.endswith('__'):
                return True
        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                for name in _bound_names(target):
                    if name.startswith('__pyne'):
                        return True
    return False


def _overload_def_spans(tree: ast.Module, columns: _Utf16Columns) -> list[tuple[int, int, int]]:
    """Name spans of functions decorated with pynecore's own ``@overload``.

    pynecore's ``@overload`` (`pynecore.core.overload`) is a runtime
    dispatcher: every implementation legitimately redefines the same name.
    pyright only special-cases `typing.overload`, so it anchors a
    `reportRedeclaration` on each obscured definition's name — these spans
    let the IDE drop exactly those diagnostics. Only names imported directly
    from `pynecore.core.overload` count; an unresolvable decorator reports
    nothing, so the fallback stays noisier, never wrong.
    """
    overload_names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module == 'pynecore.core.overload':
            for alias in node.names:
                if alias.name == 'overload':
                    overload_names.add(alias.asname or alias.name)
    if not overload_names:
        return []
    spans: list[tuple[int, int, int]] = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if not any(isinstance(d, ast.Name) and d.id in overload_names
                   for d in node.decorator_list):
            continue
        spans.append(_function_name_span(node, columns))
    return spans


def _function_name_span(
        node: ast.FunctionDef | ast.AsyncFunctionDef,
        columns: _Utf16Columns) -> tuple[int, int, int]:
    """Return the LSP span of a function's name."""
    prefix = 'async def ' if isinstance(node, ast.AsyncFunctionDef) else 'def '
    line = node.lineno - 1
    start_byte = node.col_offset + len(prefix)
    return (
        line,
        columns.convert(line, start_byte),
        columns.convert(line, start_byte + len(node.name.encode('utf-8'))),
    )


def _exported_def_spans(tree: ast.Module,
                        columns: _Utf16Columns) -> list[tuple[int, int, int]]:
    """Name spans of functions that form a library's public API.

    Native ``@pyne lib`` modules declare their exports through a static
    module-level ``__all__``. Compiler-shaped modules instead decorate nested
    implementations with ``pynecore.core.pine_export.export``. Pyright cannot
    infer either runtime linkage and reports the definitions as unused, so the
    IDE needs their exact spans to remove only those false positives while
    preserving warnings for genuinely dead helpers.
    """
    exported_names: set[str] = set()
    for stmt in tree.body:
        if not isinstance(stmt, ast.Assign):
            continue
        if not any(isinstance(target, ast.Name) and target.id == '__all__'
                   for target in stmt.targets):
            continue
        if not isinstance(stmt.value, (ast.List, ast.Tuple)):
            continue
        if not all(isinstance(elt, ast.Constant) and isinstance(elt.value, str)
                   for elt in stmt.value.elts):
            continue
        exported_names.update(elt.value for elt in stmt.value.elts)

    export_decorators: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module == 'pynecore.core.pine_export':
            for alias in node.names:
                if alias.name == 'export':
                    export_decorators.add(alias.asname or alias.name)

    spans: list[tuple[int, int, int]] = []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in exported_names:
                spans.append(_function_name_span(node, columns))
    if export_decorators:
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if any(isinstance(d, ast.Name) and d.id in export_decorators
                   for d in node.decorator_list):
                spans.append(_function_name_span(node, columns))
    return sorted(set(spans))


def _used_parameter_spans(tree: ast.Module, symbols: symtable.SymbolTable | None,
                          columns: _Utf16Columns) -> list[tuple[int, int, int]]:
    """Parameter reads in any branch, resolved with Python's lexical scopes.

    Pyright ignores reads in branches it considers unreachable. Pyne's
    persistent state makes that inference unsound; the symbol table retains
    those reads and distinguishes them from same-named inner bindings.
    """
    tables: dict[tuple[str, int], Any] = {}

    def collect(table: Any) -> None:
        if table.get_type() == 'function':
            tables[(table.get_name(), table.get_lineno())] = table
        for child in table.get_children():
            collect(child)

    def referenced(table: Any, name: str) -> bool:
        if table.lookup(name).is_referenced():
            return True
        for child in table.get_children():
            try:
                symbol = child.lookup(name)
            except KeyError:
                continue
            if symbol.is_free() and referenced(child, name):
                return True
        return False

    if symbols is None:
        return []
    collect(symbols)
    spans = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        table = tables.get((node.name, node.lineno))
        if table is None:
            continue
        args = node.args
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs,
                    *([args.vararg] if args.vararg else []),
                    *([args.kwarg] if args.kwarg else [])]:
            if referenced(table, arg.arg):
                line = arg.lineno - 1
                start = columns.convert(line, arg.col_offset)
                end = start + len(arg.arg.encode('utf-16-le')) // 2
                spans.append((line, start, end))
    return sorted(spans)


def analyze(source: str) -> dict[str, Any]:
    """Analyze Pyne source: series spans/references plus checker problems."""
    tree = ast.parse(source)
    columns = _Utf16Columns(source)
    symbols: symtable.SymbolTable | None
    try:
        symbols = symtable.symtable(source, '<pyne>', 'exec')
    except SyntaxError:
        # Only the symbol table rejects a few parsed sources (`def f(a, a)`,
        # a module-level `nonlocal`); the used-parameter spans then fall
        # silent, the rest of the analysis still answers.
        symbols = None
    analyzer = _Analyzer(tree, columns)
    for stmt in tree.body:
        analyzer.visit(stmt)
    if _is_internal_test_module(tree):
        problems: list[tuple[int, int, int, str, str]] = []
    else:
        checker = _StructureChecker(tree, analyzer.lib, columns,
                                    require_main=not _is_lib_module(source))
        checker.check()
        problems = checker.problems + analyzer.problems
        if _edge_rules is not None and _is_edge(source):
            edge = _EdgeChecker(tree, source, analyzer.lib, columns)
            edge.check()
            problems += edge.problems
        problems = sorted(problems)
    return {
        'spans': [list(span) for span in analyzer.spans],
        'refs': [list(ref) for ref in analyzer.refs],
        'problems': [list(problem) for problem in problems],
        'overloads': [list(span) for span in _overload_def_spans(tree, columns)],
        'exports': [list(span) for span in _exported_def_spans(tree, columns)],
        'usedParameters': [list(span) for span in _used_parameter_spans(tree, symbols, columns)],
        'securityCalls': analyzer.security_calls,
    }


def main() -> int:
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        request_id = request.get('id')
        try:
            response: dict[str, Any] = {'id': request_id, 'ok': True}
            response.update(analyze(request.get('source') or ''))
        except SyntaxError as exc:
            # Half-typed source: the IDE keeps the previous result or falls
            # back to suppressing the whole rule.
            response = {'id': request_id, 'ok': False, 'error': f'syntax: {exc}'}
        except Exception as exc:
            response = {'id': request_id, 'ok': False, 'error': f'{type(exc).__name__}: {exc}'}
        out.write(json.dumps(response, ensure_ascii=False, separators=(',', ':')) + '\n')
        out.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
