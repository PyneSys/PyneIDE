"""Pyne Edge profile definition (F8) — hand-maintained, versioned.

The Pyne Edge profile is a strict, Pine-compatible subset of Python: a DSL
whose scripts are guaranteed to run on constrained runtimes (the web/WASM
executor, a possible future static compiler) in addition to normal
CPython/pynecore. The linter is FAIL-CLOSED: anything this module does not
explicitly allow is an error. Loosening or tightening anything here is a
profile revision — bump ``EDGE_RULES_VERSION``.

Ground truth for the allowed set is what the pynecomp emitter can produce.
An AST census over the 140 compiled corpus scripts (2026-07) showed the
emitter uses: imports of ``pynecore.*`` + ``from dataclasses import field`` +
``import lib.*`` only; zero Python builtin calls; no list/dict/set literals,
comprehensions, f-strings, try/with/raise, slices, walrus, yield, async,
global/nonlocal or starred expressions (``assert`` is admitted on top, see
``ALLOWED_NODES``); decorators only
``@script.indicator/strategy/library(...)``, ``@method`` and ``@udt``;
classes only as bases-less ``@udt`` field lists (methods in the class body
are admitted on top, see ``ALLOWED_CLASS_DECORATORS``) and as Pine enums
(``ENUM_BASES``); ``lambda`` only as a
``field(default_factory=lambda: ...)`` UDT field default; plain positional
parameters (with defaults) only; subscripts in Load context only; a slice
only as the prefix unpack ``a, b = f(...)[:2]``. A few
trivially portable extras are allowed on top and marked below.


Library emission (pynecomp v6.0.46+, ``@script.library``) additionally
produces: ``from typing import Protocol, Any``, a module-level
``__all__ = [...]`` string list, per-export ``class _Protocol...(Protocol)``
signature shims (ellipsis-body ``__call__`` only), ``name: _Protocol... =
Exported()`` assignments, and ``@export`` on nested defs. All static-typing
scaffolding, erased or trivial at runtime — allowed as narrow special cases
(see the worker's ``_EdgeChecker``), not as general syntax.

Additional source material (provenance only, no dependency):
``PyneSys/work/edge-python-pynecore-requirements.md`` and
``PyneSys/work/pynecore-wasm-feature-audit.md``.

Data only, stdlib only — imported by ``pyneide_series.py`` next to it.
"""

EDGE_RULES_VERSION = '2026.12.2'

# --- syntax ----------------------------------------------------------------

# Allowed positioned AST node types; any other statement/expression node is a
# `E0001` error. Helper nodes without their own position
# (`arguments`, `comprehension`, `withitem`, ...) are governed by their
# parents. Operators and expression contexts are checked separately below.
ALLOWED_NODES = frozenset({
    'Module', 'FunctionDef', 'ClassDef', 'arg', 'keyword', 'alias',
    'Import', 'ImportFrom',
    'Assign', 'AnnAssign', 'AugAssign', 'Expr', 'Return', 'Pass',
    'If', 'IfExp', 'For', 'While', 'Break', 'Continue',
    'BinOp', 'BoolOp', 'UnaryOp', 'Compare',
    'Call', 'Attribute', 'Subscript', 'Name', 'Constant', 'Tuple', 'Lambda',
    # 2026.09.1: `assert` on top of the emitter set. A failed assertion ends
    # the run on every runtime (CPython raises, a compiled script traps), so
    # it is one compare and a never-taken branch — there is nothing to
    # port. The message, when given, must be a string literal (checked in
    # the worker) so that the trap can carry it verbatim.
    'Assert',
})

# 2026.11.3: one slice is admitted although `Slice` is not in the set above,
# the prefix unpack `a, b = f(...)[:2]`: a tuple-target assignment whose value
# is a call sliced by a constant, non-negative upper bound with no lower bound
# and no step, and exactly as many targets as that bound, none of them starred.
# It is how the emitter spells Pine's `[a, b] = f()` where `f` ends in
# branches that return tuples of different lengths, which takes the leading
# elements. The call is evaluated whole and its tail dropped, so a compiled
# runtime needs no slicing machinery. Checked in the worker.

# 2026.12.1: one dict literal is admitted although `Dict` is not in the set
# above, the script function's return value `return {"name": value, ...}`: a
# `return` in the own body of the function a `@script.*` decorator marks (not
# in a definition nested in it) whose value is a dict literal with string
# constant keys only. It names the values the script outputs. The emitter does
# not produce it; it is the hand-written form of the profile. Checked in the
# worker.
# 2026.12.2: where a read of a builtin-named lib name (`E0002`) resolves is
# the checker's own scope rule, read from the tree alone, no longer Python's
# symbol table: the answer is the same on every interpreter. An annotation is
# a read where it stands; a comprehension keeps its bindings (a `:=` target
# among them); a source only the compiler rejects (`def f(a, a)`, a stray
# `nonlocal`) is read by the same rule instead of silencing it. An `assert`
# whose message is rejected still has its condition checked. Checked in the
# worker.

# The emitter uses Add/Sub/Mult/Div/Mod only; FloorDiv (Pine integer
# division), Pow and UAdd are trivially portable arithmetic and allowed on
# top. Bitwise/shift/matmul operators and is/is-not comparisons are out.
# 2026.09.2: `in` / `not in` admitted — membership in a tuple/list of
# same-typed constants is a chain of exact equalities, so a compiled
# runtime supports it without any container machinery. The element-type
# homogeneity is the compiler's check, not this linter's.
ALLOWED_BIN_OPS = frozenset({'Add', 'Sub', 'Mult', 'Div', 'FloorDiv', 'Mod', 'Pow'})
ALLOWED_UNARY_OPS = frozenset({'USub', 'UAdd', 'Not'})
ALLOWED_BOOL_OPS = frozenset({'And', 'Or'})
ALLOWED_CMP_OPS = frozenset({'Eq', 'NotEq', 'Lt', 'LtE', 'Gt', 'GtE', 'In', 'NotIn'})

# --- string literals -------------------------------------------------------

# Escape sequences a string literal may not be written with, by the letter
# after the backslash. 2026.11.2: `\N{NAME}`, a character named by its Unicode
# name. Pine has no such form, and a runtime that decodes it has to carry the
# whole Unicode name table; write the character itself instead. The rule reads
# the SOURCE form, since the parsed value no longer shows how a character was
# written: a raw string has no escapes, `\\N` is an escaped backslash followed
# by a plain `N`, and every string literal counts, a docstring included: a
# parser decodes it like any other literal.
DISALLOWED_STRING_ESCAPES = frozenset({'N'})

# --- imports ---------------------------------------------------------------

# Top-level module prefixes importable without restriction: the PyneCore API
# and workdir/community libraries (`workdir/scripts/lib`, e.g.
# `import lib.TradingView.ta.v8` — the emitter produces these itself).
ALLOWED_IMPORT_PREFIXES = ('pynecore', 'lib')

# Other `from <module> import <name>` sources: module -> allowed names.
# No stdlib beyond these — Pine's math/str/... live under `pynecore.lib`.
ALLOWED_FROM_MODULES = {
    'dataclasses': frozenset({'dataclass', 'field'}),
    '__future__': frozenset({'annotations'}),  # lexical only, changes nothing
    # Static-typing-only names the pynecomp library emitter uses for its
    # export shims (`class _Protocol...(Protocol)` + `-> Any`); erased at
    # runtime, trivially portable.
    'typing': frozenset({'Protocol', 'Any'}),
    # A Pine `enum` is a string enum class (see `ENUM_BASES`).
    'enum': frozenset({'StrEnum'}),
}

# --- decorators ------------------------------------------------------------

# Functions are not objects in the Edge profile, so only these built-in
# decorators exist. Bare-name decorators are validated against the module
# they were imported from; `@script.<name>(...)` must be a *called*
# `pynecore.lib.script` chain (SCRIPT_DECORATORS in the worker).
ALLOWED_FUNC_DECORATORS = frozenset({
    ('pynecore.core.pine_method', 'method'),
    # Library exports (`@export def myFunction(...)` inside `main()`).
    ('pynecore.core.pine_export', 'export'),
})
ALLOWED_CLASS_DECORATORS = frozenset({
    ('pynecore.core.pine_udt', 'udt'),
    ('dataclasses', 'dataclass'),
})
# 2026.10.2: a class body may declare METHODS next to its fields, on top of
# the emitter set (which declares them as `@method` functions outside the
# class). An undecorated `def` whose first parameter is the receiver is
# Pine's `method m(Type this)` spelled in the class: the receiver is the
# class, and the method keeps its state per call site like any function.
# A decorated one (`@staticmethod`, `@classmethod`, `@method`, ...) is out:
# the decorator decides what the class attribute holds (checked in the worker).

# --- enums -----------------------------------------------------------------

# 2026.11.3: Pine's `enum` is part of the profile. It is spelled as a class
# whose single base is one of these `(module, name)` imports, under any alias
# (the emitter writes `from enum import StrEnum as Enum`): no decorator, no
# keywords, and a body of `member = 'title'` assignments only (a docstring
# may lead it, an enum without members holds `pass`). A member IS its title
# string, so comparing, `str()` and `input.enum()` need no enum machinery
# on a constrained runtime. Checked in the worker.
ENUM_BASES = frozenset({
    ('enum', 'StrEnum'),
})

# --- calls -----------------------------------------------------------------

# Python builtins callable in Edge code. The emitter itself calls none; this
# hand-curated minimum for hand-written scripts is limited to builtins every
# constrained runtime supports trivially. Notably absent (and therefore
# errors): exec/eval/compile/__import__, getattr/setattr/hasattr/delattr,
# type/isinstance, open, globals/locals/vars, and `round` (2026.11.1): Python
# rounds half to even and `round(x)` returns an int, where Pine's
# `math.round` rounds half away from zero -- a Pine author expects the latter.
ALLOWED_BUILTIN_CALLS = frozenset({
    'len', 'abs', 'min', 'max', 'int', 'float', 'bool', 'str',
    'range', 'enumerate', 'print',
})

# --- names -----------------------------------------------------------------

# 2026.10.1: PyneCore lib names that are Python builtins too. Without their
# `from pynecore.lib import ...` a read silently resolves to the builtin, so
# it is an error unless the lib binds the name module-wide (a module-level lib
# import, or a `from pynecore.lib import` standing directly in a function body,
# which PyneCore lifts) or the script binds it itself. Value: what the lib name
# stands for, the diagnostic's hint. PyneCore's edge gate test checks the keys
# against `pynecore.lib.__all__` & `dir(builtins)`.
LIB_BUILTIN_NAMES = {
    'input': 'script inputs',
    'open': 'the bar opening price',
}
