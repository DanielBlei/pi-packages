/** The strict analyzer of python.ts, as python source run by `python3 -I -S -c`. */

// The analyzer is python source. It must hold no backtick and no dollar-brace.
export const ANALYZER_SOURCE = String.raw`
import sys
STARTUP = set(sys.modules)
import ast, json, posixpath, importlib, string, re, fnmatch
from pathlib import PurePosixPath

class Problem(Exception):
    def __init__(self, code, detail=""):
        Exception.__init__(self, code)
        self.code = code
        self.detail = detail

def fail(code, detail=""):
    raise Problem(code, detail)

SCRATCH = sys.argv[1] if len(sys.argv) > 1 else ""
RUNDIR = sys.argv[2] if len(sys.argv) > 2 else ""
ALLOW_WHILE = len(sys.argv) > 3 and sys.argv[3] == "1"
SHARED = [b for b in (sys.argv[4] if len(sys.argv) > 4 else "").split("\n") if b]
STDIN_DATA = len(sys.argv) > 5 and sys.argv[5] == "1"
ARGV = json.loads(sys.argv[6]) if len(sys.argv) > 6 and sys.argv[6] else None

MODULES = set("json csv re sys os os.path pathlib collections itertools functools operator statistics math datetime time string textwrap glob fnmatch difflib pprint typing dataclasses decimal fractions enum heapq bisect hashlib base64 unicodedata ast tomllib yaml sqlite3 zipfile".split())

# yaml is installed outside the stdlib, which -I -S does not see: it is modelled, never imported. These
# are the stdlib modules it loads, and the names a run directory could shadow it or its parser with.
NOT_IMPORTED = {"yaml": ("codecs", "re", "io", "types", "datetime", "base64", "binascii", "collections.abc", "copyreg")}
MODELLED_NAMES = {"yaml": ("yaml", "_yaml")}

T = {}
def add(mod, names, kind="pure"):
    for n in names.split():
        T[mod + "." + n] = kind

add("json", "load loads dumps JSONDecodeError")
add("json", "dump", "dump")
add("csv", "reader DictReader Error")
add("csv", "writer DictWriter", "writer")
add("csv", "QUOTE_MINIMAL QUOTE_ALL QUOTE_NONNUMERIC QUOTE_NONE", "value")
add("re", "compile match search fullmatch split findall finditer sub subn escape error Pattern Match")
add("re", "IGNORECASE I MULTILINE M DOTALL S VERBOSE X ASCII A", "value")
add("sys", "stdout stderr", "stream")
add("sys", "exit")
add("os", "sep linesep", "value")
add("os", "listdir", "list")
add("os", "walk", "walk")
add("os.path", "join basename dirname splitext split normpath isabs relpath abspath realpath")
add("os.path", "sep", "value")
add("os.path", "exists isfile isdir getsize", "read")
add("pathlib", "Path", "path")
add("collections", "Counter defaultdict OrderedDict namedtuple deque")
add("itertools", "chain groupby islice product permutations combinations combinations_with_replacement accumulate count cycle zip_longest takewhile dropwhile starmap repeat tee compress pairwise batched filterfalse")
add("functools", "reduce partial cmp_to_key")
add("operator", "itemgetter add sub mul truediv floordiv mod neg eq ne lt le gt ge")
add("statistics", "mean fmean median median_low median_high median_grouped mode multimode stdev pstdev variance pvariance quantiles harmonic_mean geometric_mean correlation covariance StatisticsError")
add("math", "ceil floor sqrt log log2 log10 log1p exp pow fabs fsum gcd lcm isnan isinf isfinite trunc sin cos tan asin acos atan atan2 hypot degrees radians prod comb perm factorial copysign isclose dist")
add("math", "pi e inf nan tau", "value")
add("datetime", "datetime date timedelta timezone time")
add("datetime.datetime", "now utcnow today strptime fromisoformat fromtimestamp combine")
add("datetime.date", "today strptime fromisoformat fromtimestamp")
add("time", "time perf_counter")
add("string", "ascii_letters ascii_lowercase ascii_uppercase digits punctuation whitespace printable hexdigits octdigits", "value")
add("string", "capwords")
add("textwrap", "dedent fill wrap shorten indent")
add("glob", "glob iglob", "glob")
add("glob", "escape")
add("fnmatch", "fnmatch fnmatchcase filter translate")
add("difflib", "unified_diff context_diff ndiff SequenceMatcher get_close_matches")
add("pprint", "pformat")
add("pprint", "pprint", "pprint")
add("typing", "List Dict Set Tuple Optional Union Any Iterable Iterator Sequence Mapping Callable", "value")
add("decimal", "Decimal ROUND_HALF_UP ROUND_HALF_EVEN ROUND_DOWN ROUND_UP")
add("fractions", "Fraction")
add("heapq", "heappush heappop heapify heapreplace heappushpop nlargest nsmallest merge")
add("bisect", "bisect bisect_left bisect_right insort insort_left insort_right")
add("hashlib", "md5 sha1 sha224 sha256 sha384 sha512 sha3_256 blake2b blake2s new")
add("base64", "b64encode b64decode urlsafe_b64encode urlsafe_b64decode b16encode b16decode b32encode b32decode")
add("unicodedata", "normalize category name numeric")
add("ast", "parse walk iter_child_nodes dump unparse literal_eval get_docstring")
add("ast", "AST Module Expr Assign AnnAssign AugAssign FunctionDef AsyncFunctionDef ClassDef Import ImportFrom Call Name Attribute Constant For AsyncFor While If With AsyncWith Return Raise Try Assert Delete Global Nonlocal Pass Break Continue List Tuple Dict Set Subscript Slice Lambda ListComp DictComp SetComp GeneratorExp BoolOp BinOp UnaryOp Compare IfExp NamedExpr JoinedStr FormattedValue Starred Await Yield YieldFrom Match ExceptHandler keyword arg arguments alias Load Store", "value")
add("tomllib", "load loads TOMLDecodeError")
add("yaml", "safe_load safe_load_all YAMLError")
add("yaml", "safe_dump", "yaml_dump")
add("yaml", "load", "yaml_load")
add("yaml", "SafeLoader CSafeLoader", "yaml_loader")
add("sqlite3", "connect", "sqlite")
add("zipfile", "ZipFile", "zip")
if STDIN_DATA:
    add("sys", "stdin", "stream")

# the methods of an object made by a module's constructor, by the type of the name that holds it
HANDLE_OF = {"sqlite3.connect": "sqlite3.Connection", "zipfile.ZipFile": "zipfile.ZipFile"}
METHODS = {
    "zipfile.ZipFile": set("namelist infolist getinfo read open testzip close".split()),
    "sqlite3.Connection": set(["execute", "close"]),
    "sqlite3.Cursor": set("fetchone fetchmany fetchall close".split()),
}
YAML_DUMP_ARGS = set("default_flow_style default_style sort_keys indent width allow_unicode explicit_start explicit_end".split())

SQL_WRITES = set("INSERT UPDATE DELETE REPLACE DROP CREATE ALTER ATTACH DETACH VACUUM REINDEX ANALYZE PRAGMA BEGIN COMMIT ROLLBACK SAVEPOINT RELEASE LOAD_EXTENSION FTS3_TOKENIZER".split())
PRAGMA_RE = re.compile(r"(?i)PRAGMA\s+(?:(?:main|temp)\.)?(?:(?:table_list|database_list|user_version|schema_version|journal_mode|page_count|page_size|encoding|integrity_check|quick_check)|(?:table_info|table_xinfo|index_list|index_info|index_xinfo|foreign_key_list)\s*\(\s*(?:\w+|'\w+')\s*\))")

# one SELECT, WITH, EXPLAIN of those, or a PRAGMA that only reads. Anything unsure fails: a write word
# even inside a quoted value, and comments, which could hide where the statement starts.
def check_sql(sql):
    if any(ord(c) > 126 or (ord(c) < 32 and c not in "\t\r\n") for c in sql):
        fail("sql")
    text = sql.strip()
    if text.endswith(";"):
        text = text[:-1].rstrip()
    if ";" in text or "--" in text or "/*" in text:
        fail("sql")
    if PRAGMA_RE.fullmatch(text):
        return
    rest = re.sub(r"(?i)^EXPLAIN\s+(?:QUERY\s+PLAN\s+)?", "", text)
    if not re.match(r"(?i)(?:SELECT|WITH)\b", rest) or SQL_WRITES & set(w.upper() for w in re.findall(r"\w+", rest)):
        fail("sql")

EFFECT_KINDS = set(["read", "list", "walk", "glob", "path", "dump", "writer", "pprint", "yaml_dump", "yaml_load", "yaml_loader", "sqlite", "zip"])
RECURSIVE_Q = set(["os.fwalk"])
UNBOUNDED_Q = set(["itertools.count", "itertools.cycle", "itertools.repeat"])
FORMAT_METHODS = set(["format", "format_map"])

BUILTINS = set("print len range enumerate zip sorted reversed sum min max abs round any all map filter isinstance int float str bool list dict set tuple frozenset repr format chr ord divmod hash iter next open bytes slice pow bin hex oct ascii Exception ValueError KeyError IndexError TypeError StopIteration FileNotFoundError ZeroDivisionError AttributeError RuntimeError UnicodeDecodeError OSError AssertionError".split())
BKIND = {"open": "open", "print": "print"}
DENIED = set("eval exec compile getattr setattr delattr globals locals vars importlib breakpoint input exit quit help".split())

READ_MODES = set(["r", "rb", "rt"])
WRITE_MODES = set(["w", "wb", "wt", "a", "x"])

DATA_ATTRS = set("name stem suffix suffixes parent parents parts real imag pattern string lastindex days seconds year month day hour minute second microsecond fieldnames line_num numerator denominator closed".split())
# what a parsed node holds; allowed only in a script that imports ast
AST_ATTRS = set("body orelse lineno end_lineno col_offset end_col_offset args arg id func value targets target names module level asname bases keywords decorator_list returns annotation attr elts keys values test iter handlers finalbody posonlyargs kwonlyargs vararg kwarg defaults".split())
PURE_METHODS = set("""split rsplit splitlines strip lstrip rstrip join replace startswith endswith find rfind index rindex count lower upper title capitalize casefold swapcase center ljust rjust zfill isdigit isalpha isalnum isspace isupper islower isnumeric isdecimal isidentifier istitle partition rpartition encode decode format format_map expandtabs translate removeprefix removesuffix
append extend insert pop popitem sort reverse get items keys values update setdefault add discard union intersection difference symmetric_difference issubset issuperset isdisjoint copy fromkeys intersection_update difference_update
most_common elements subtract total popleft appendleft extendleft rotate
read readline readlines close flush seek tell
match search fullmatch findall finditer sub subn group groups groupdict start end span expand
hexdigest digest isoformat strftime date time timestamp total_seconds weekday isoweekday quantize bit_length is_integer as_integer_ratio
as_posix relative_to is_relative_to resolve absolute""".split())
SPECIAL_ARGS = set(["replace", "copy"])
PATH_METHODS = set(["read_text", "read_bytes", "exists", "is_file", "is_dir", "iterdir", "glob"])
STREAM_WRITE = set(["write", "writelines"])
CSV_WRITE = set(["writerow", "writerows", "writeheader"])

OK_NODES = (ast.Module, ast.Expr, ast.Assign, ast.AugAssign, ast.AnnAssign, ast.For, ast.If,
    ast.Import, ast.ImportFrom, ast.Return, ast.Pass, ast.Break, ast.Continue, ast.Try, ast.Raise, ast.Assert,
    ast.With, ast.FunctionDef, ast.While,
    ast.BoolOp, ast.BinOp, ast.UnaryOp, ast.Lambda, ast.IfExp, ast.Dict, ast.Set, ast.ListComp, ast.SetComp,
    ast.DictComp, ast.GeneratorExp, ast.Compare, ast.FormattedValue, ast.JoinedStr, ast.Subscript, ast.Starred,
    ast.List, ast.Tuple, ast.Slice,
    ast.arguments, ast.arg, ast.keyword, ast.comprehension, ast.ExceptHandler, ast.withitem, ast.alias,
    ast.expr_context, ast.operator, ast.unaryop, ast.boolop, ast.cmpop)

COOKIE_RE = re.compile(rb"^[ \t\f]*#.*coding[:=]")
BOMS = (b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff", b"\x00\x00\xfe\xff")

def check_cookie(src):
    for b in BOMS:
        if src.startswith(b):
            fail("codingCookie")
    for line in re.split(rb"\r\n|\r|\n", src, maxsplit=2)[:2]:
        if COOKIE_RE.match(line):
            fail("codingCookie")

# sys.argv as the literals it will be. Only reads that can't hand out the list itself: an index, a slice,
# its length. Anything else stays an attribute that is not on the allow-list.
class Argv(ast.NodeTransformer):
    def is_argv(self, n):
        return (isinstance(n, ast.Attribute) and n.attr == "argv" and isinstance(n.value, ast.Name)
                and n.value.id == "sys" and isinstance(n.ctx, ast.Load))
    def number(self, n):
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub) and isinstance(n.operand, ast.Constant) and type(n.operand.value) is int:
            return -n.operand.value
        return n.value if isinstance(n, ast.Constant) and type(n.value) is int else None
    def visit_Subscript(self, n):
        if self.is_argv(n.value) and isinstance(n.ctx, ast.Load):
            if isinstance(n.slice, ast.Slice):
                lo = 0 if n.slice.lower is None else self.number(n.slice.lower)
                hi = len(ARGV) if n.slice.upper is None else self.number(n.slice.upper)
                if n.slice.step is None and lo is not None and hi is not None:
                    return ast.copy_location(ast.List([ast.copy_location(ast.Constant(v), n) for v in ARGV[lo:hi]], ast.Load()), n)
            else:
                k = self.number(n.slice)
                if k is not None and -len(ARGV) <= k < len(ARGV):
                    return ast.copy_location(ast.Constant(ARGV[k]), n)
        return self.generic_visit(n)
    def visit_Call(self, n):
        if isinstance(n.func, ast.Name) and n.func.id == "len" and len(n.args) == 1 and not n.keywords and self.is_argv(n.args[0]):
            return ast.copy_location(ast.Constant(len(ARGV)), n)
        return self.generic_visit(n)
    def visit_Compare(self, n):
        self.generic_visit(n)
        if len(n.ops) == 1 and isinstance(n.left, ast.Constant) and type(n.left.value) is int and isinstance(n.comparators[0], ast.Constant) and type(n.comparators[0].value) is int:
            a, b = n.left.value, n.comparators[0].value
            for op, v in ((ast.Gt, a > b), (ast.GtE, a >= b), (ast.Lt, a < b), (ast.LtE, a <= b), (ast.Eq, a == b), (ast.NotEq, a != b)):
                if isinstance(n.ops[0], op):
                    return ast.copy_location(ast.Constant(v), n)
        return n
    def visit_IfExp(self, n):
        self.generic_visit(n)
        if isinstance(n.test, ast.Constant) and type(n.test.value) is bool:
            return n.body if n.test.value else n.orelse
        return n

def with_argv(tree):
    for n in ast.walk(tree):
        if isinstance(n, ast.Import) and any(a.name == "sys" and a.asname is None for a in n.names):
            return ast.fix_missing_locations(Argv().visit(tree))
    return tree

# __file__ of a script file; an inline script has none
class ScriptFile(ast.NodeTransformer):
    def __init__(self, path):
        self.path = path
    def visit_Name(self, n):
        return ast.copy_location(ast.Constant(self.path), n) if n.id == "__file__" and isinstance(n.ctx, ast.Load) else n

def with_file(tree):
    if not ARGV or ARGV[0] in ("", "-", "-c") or not RUNDIR.startswith("/"):
        return tree
    if any(isinstance(n, ast.Name) and n.id == "__file__" and not isinstance(n.ctx, ast.Load) for n in ast.walk(tree)):
        return tree
    return ast.fix_missing_locations(ScriptFile(posixpath.normpath(posixpath.join(RUNDIR, ARGV[0]))).visit(tree))

COMPS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

# The analysis below knows names, not scopes. A name bound in several scopes is renamed in all but the outermost,
# so each name stands for one variable. Scripts with a construct that binds in another way are left alone.
def with_scopes(tree):
    if any(isinstance(n, (ast.ClassDef, ast.Global, ast.Nonlocal, ast.NamedExpr, ast.AsyncFunctionDef, ast.Match)) for n in ast.walk(tree)):
        return tree
    scopes = [{"up": None, "names": {}}]
    uses = []
    fixed = set(BUILTINS) | set(DENIED)
    def scope(up):
        scopes.append({"up": up, "names": {}})
        return len(scopes) - 1
    def bind(sc, name, node, field):
        scopes[sc]["names"].setdefault(name, None)
        uses.append((sc, name, node, field))
    def go(n, sc):
        if isinstance(n, ast.FunctionDef) or isinstance(n, ast.Lambda):
            if isinstance(n, ast.FunctionDef):
                bind(sc, n.name, n, "name")
                for d in n.decorator_list + ([n.returns] if n.returns else []):
                    go(d, sc)
            a = n.args
            for d in a.defaults + [d for d in a.kw_defaults if d is not None]:
                go(d, sc)
            inner = scope(sc)
            for p in a.posonlyargs + a.args + a.kwonlyargs + [v for v in (a.vararg, a.kwarg) if v]:
                if p.annotation:
                    go(p.annotation, sc)
                p.keyword = p.arg
                bind(inner, p.arg, p, "arg")
            for c in n.body if isinstance(n, ast.FunctionDef) else [n.body]:
                go(c, inner)
        elif isinstance(n, COMPS):
            # only the first iterable is evaluated outside
            go(n.generators[0].iter, sc)
            inner = scope(sc)
            for i, g in enumerate(n.generators):
                if i:
                    go(g.iter, inner)
                go(g.target, inner)
                for c in g.ifs:
                    go(c, inner)
            for c in [n.key, n.value] if isinstance(n, ast.DictComp) else [n.elt]:
                go(c, inner)
        elif isinstance(n, ast.Name):
            if isinstance(n.ctx, ast.Load):
                uses.append((sc, n.id, n, "id"))
            else:
                bind(sc, n.id, n, "id")
        else:
            if isinstance(n, ast.ExceptHandler) and n.name:
                bind(sc, n.name, n, "name")
            if isinstance(n, (ast.Import, ast.ImportFrom)):
                fixed.update((a.asname or a.name).split(".")[0] for a in n.names)
            for c in ast.iter_child_nodes(n):
                go(c, sc)
    go(tree, 0)
    homes = {}
    for i, s in enumerate(scopes):
        for name in s["names"]:
            homes.setdefault(name, []).append(i)
    for name, where in homes.items():
        if len(where) > 1 and name not in fixed and "__" not in name:
            for i in where[1:]:
                scopes[i]["names"][name] = name + "@" + str(i)
    for sc, name, node, field in uses:
        while sc is not None and name not in scopes[sc]["names"]:
            sc = scopes[sc]["up"]
        if sc is not None and scopes[sc]["names"][name] is not None:
            setattr(node, field, scopes[sc]["names"][name])
    return tree

# argparse is run here on the known arguments, when every option is written as literals: the statements that build
# the parser stand in one block, nothing else touches it, and its result is only read as args.NAME.
class Literal(Exception):
    pass

def with_argparse(tree):
    if ARGV is None:
        return tree, False
    try:
        return read_argparse(tree), True
    except (Literal, SystemExit, Exception):
        return tree, False

def read_argparse(tree):
    def need(ok):
        if not ok:
            raise Literal()
    imports = [n for n in ast.walk(tree) if isinstance(n, ast.Import) and any(a.name == "argparse" for a in n.names)]
    need(len(imports) == 1 and all(a.asname is None for a in imports[0].names))
    names = [n for n in ast.walk(tree) if isinstance(n, ast.Name)]
    need(all(isinstance(n.ctx, ast.Load) for n in names if n.id == "argparse"))
    def method(n, owner, attr):
        return (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == attr
                and isinstance(n.func.value, ast.Name) and n.func.value.id == owner)
    def assigned(st, owner, attr):
        return isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name) and method(st.value, owner, attr)
    found = []
    for n in ast.walk(tree):
        for field in ("body", "orelse", "finalbody"):
            block = getattr(n, field, None)
            if isinstance(block, list):
                found += [(block, i) for i, st in enumerate(block) if assigned(st, "argparse", "ArgumentParser")]
    need(len(found) == 1)
    block, start = found[0]
    parser = block[start].targets[0].id
    literal = ast.literal_eval
    made = block[start].value
    need(all(k.arg in ("description", "prog", "epilog", "add_help") for k in made.keywords) and not made.args)
    import argparse
    real = argparse.ArgumentParser(**{k.arg: literal(k.value) for k in made.keywords})
    real.exit_on_error = True
    taken = set([id(made.func.value)])
    steps = [start]
    result = None
    paths = set()
    TYPES = {"str": str, "int": int, "float": float}
    pathlike = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and n.module == "pathlib":
            pathlike.update(a.asname or a.name for a in n.names if a.name == "Path")
    for i in range(start + 1, len(block)):
        st = block[i]
        if isinstance(st, ast.Expr) and method(st.value, parser, "add_argument"):
            call = st.value
            need(all(k.arg in ("help", "metavar", "dest", "required", "default", "choices", "nargs", "type", "action") for k in call.keywords))
            options = {}
            path = None
            for k in call.keywords:
                if k.arg == "type":
                    need(isinstance(k.value, ast.Name))
                    if k.value.id in pathlike:
                        path = k.value.id
                    else:
                        need(k.value.id in TYPES)
                        options["type"] = TYPES[k.value.id]
                else:
                    options[k.arg] = literal(k.value)
            need(options.get("action", "store") in ("store", "store_true", "store_false"))
            action = real.add_argument(*[literal(a) for a in call.args], **options)
            if path is not None:
                paths.add((action.dest, path))
            taken.add(id(call.func.value))
            steps.append(i)
        elif assigned(st, parser, "parse_args"):
            need(not st.value.args and not st.value.keywords)
            result = st.targets[0].id
            taken.add(id(st.value.func.value))
            steps.append(i)
            break
    need(result is not None)
    need(all(id(n) in taken or n is block[start].targets[0] for n in names if n.id in (parser, "argparse")))
    need(sum(1 for n in names if n.id == result and not isinstance(n.ctx, ast.Load)) == 1)
    import io, contextlib
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        values = vars(real.parse_args(ARGV[1:]))
    parent = {}
    for n in ast.walk(tree):
        for c in ast.iter_child_nodes(n):
            parent[id(c)] = n
    dests = dict(paths)
    need(len(dests) == len(paths))
    swaps = {}
    for n in names:
        if n.id != result or not isinstance(n.ctx, ast.Load):
            continue
        at = parent[id(n)]
        need(isinstance(at, ast.Attribute) and isinstance(at.ctx, ast.Load) and at.attr in values)
        value = values[at.attr]
        def node(v):
            need(v is None or type(v) in (str, int, float, bool))
            c = ast.Constant(v)
            return ast.Call(ast.Name(dests[at.attr], ast.Load()), [c], []) if at.attr in dests and type(v) is str else c
        if type(value) in (list, tuple):
            # one list for every use, so it may only be walked
            up = parent[id(at)]
            need(isinstance(up, (ast.For, ast.comprehension)) and up.iter is at)
            swaps[id(at)] = ast.Tuple([node(v) for v in value], ast.Load())
        else:
            swaps[id(at)] = node(value)
    class Swap(ast.NodeTransformer):
        def visit_Attribute(self, n):
            if id(n) in swaps:
                return ast.copy_location(swaps[id(n)], n)
            return self.generic_visit(n)
    for i in steps:
        block[i] = ast.copy_location(ast.Pass(), block[i])
    imports[0].names = [a for a in imports[0].names if a.name != "argparse"]
    return ast.fix_missing_locations(Swap().visit(tree))

class TooManyVisits(Exception):
    pass

def analyze(src, follow_helpers=True):
    check_cookie(src)
    tree = ast.parse(src, "<script>")
    if ARGV is not None:
        tree = with_argv(tree)
    tree, parsed = with_argparse(with_scopes(with_file(tree)))
    READS = []
    LISTS = []
    WRITES = []
    PATTERNS = []
    TREES = []
    DBS = []
    WALKED = []
    # the listing roots of the comprehension or named listing being visited
    WALKING = []
    WHILE_SEEN = [False]
    PAT_OK = re.compile(r"^[A-Za-z0-9_\-./*?\[\]]+$")

    def device_path(v):
        p = v if v.startswith("/") else posixpath.join(RUNDIR, v)
        p = "/" + posixpath.normpath(p).lstrip("/")
        if p == "/dev/null":
            return False
        forms = [p]
        try:
            forms.append("/" + posixpath.realpath(p).lstrip("/"))
        except Exception:
            return True
        for f in forms:
            if f == "/dev/null":
                continue
            first = f.split("/")[1] if f.count("/") >= 1 else ""
            if fnmatch.fnmatchcase("dev", first) or fnmatch.fnmatchcase("proc", first):
                return True
        return False

    def record(lst, value):
        if device_path(value):
            fail("deviceRoot", value[:80])
        if value not in lst:
            lst.append(value)

    def dotdot(s):
        return ".." in s.split("/")
    def no_dotdot(s):
        if dotdot(s):
            fail("badPattern", s[:80])
    def record_pats(pats):
        for p in pats:
            no_dotdot(p)
            if not PAT_OK.match(p):
                fail("badPattern", p[:80])
            if device_path(p):
                fail("deviceRoot", p[:80])
            if p not in PATTERNS:
                PATTERNS.append(p)
        for roots in WALKING:
            for root in roots:
                if root not in WALKED:
                    WALKED.append(root)

    # Recursive listings only name what they find. Nothing they yield can be folded to a literal, so it
    # never reaches a call that takes a path. A directory part in a pattern could step through a symlink.
    def tree_root(v):
        no_dotdot(v)
        record(TREES, v)
    def tree_name(pattern):
        if "/" in pattern or pattern in ("", ".."):
            fail("badPattern", pattern[:80])

    # __name__ == "__main__" is always true here: the name node of exactly that comparison is allowed
    MAIN_NAMES = set()
    for n in ast.walk(tree):
        if (isinstance(n, ast.Compare) and isinstance(n.left, ast.Name) and n.left.id == "__name__"
                and len(n.ops) == 1 and isinstance(n.ops[0], ast.Eq)
                and isinstance(n.comparators[0], ast.Constant) and n.comparators[0].value == "__main__"):
            MAIN_NAMES.add(n.left)

    # identifiers: no other double underscore anywhere
    for n in ast.walk(tree):
        if n in MAIN_NAMES:
            continue
        for f in ("id", "attr", "arg", "name", "asname", "module"):
            v = getattr(n, f, None)
            if isinstance(v, str) and "__" in v:
                fail("dunder", v)
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and "__" in n.value and "{" in n.value:
            fail("dunder", n.value[:40])

    # bindings
    BINDS = {}
    def bump(name):
        BINDS[name] = BINDS.get(name, 0) + 1
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load):
            bump(n.id)
        elif isinstance(n, ast.arg):
            bump(n.arg)
        elif isinstance(n, ast.FunctionDef):
            bump(n.name)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            bump(n.name)
    BOUND = set(BINDS)

    # imports
    ALIAS = {}
    # the real run loads it, so a file that would shadow it still counts
    ROOTS = set(["argparse"] if parsed else [])
    def bind_alias(name, q):
        if name in BUILTINS or name in DENIED or name in BOUND:
            fail("rebinding", name)
        if name in ALIAS and ALIAS[name] != q:
            fail("rebinding", name)
        ALIAS[name] = q
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.name not in MODULES:
                    fail("unknownImport", a.name)
                root = a.name.split(".")[0]
                ROOTS.add(root)
                if a.asname:
                    bind_alias(a.asname, a.name)
                else:
                    bind_alias(root, root)
        elif isinstance(n, ast.ImportFrom):
            if n.level:
                fail("relativeImport")
            if not n.module or n.module not in MODULES:
                fail("unknownImport", n.module or "")
            ROOTS.add(n.module.split(".")[0])
            for a in n.names:
                if a.name == "*":
                    fail("starImport", n.module)
                q = n.module + "." + a.name
                if q in UNBOUNDED_Q:
                    fail("unbounded", q)
                if q not in T and q not in MODULES:
                    fail("unknownAttribute", q)
                bind_alias(a.asname or a.name, q)
    for name in BOUND:
        if name in BUILTINS or name in DENIED or name in ALIAS:
            fail("rebinding", name)

    def chain(node):
        attrs = []
        while isinstance(node, ast.Attribute):
            attrs.append(node.attr)
            node = node.value
        if isinstance(node, ast.Name):
            return node.id, attrs[::-1]
        return None

    def qual_of(func):
        c = chain(func)
        if not c or c[0] not in ALIAS:
            return None
        return ".".join([ALIAS[c[0]]] + c[1])

    def resolve(node):
        c = chain(node)
        if not c or c[0] not in ALIAS:
            return None
        q = ALIAS[c[0]]
        rest = c[1]
        i = 0
        while i < len(rest):
            q2 = q + "." + rest[i]
            if q2 in UNBOUNDED_Q:
                fail("unbounded", q2)
            if q2 in RECURSIVE_Q:
                fail("recursion", q2)
            if q2 in T or q2 in MODULES:
                q = q2
                i += 1
            else:
                break
        if i < len(rest) and (q in MODULES or T.get(q) not in ("value", "stream")):
            fail("unknownAttribute", q + "." + rest[i])
        return q, rest[i:]

    # constant folding: ("s", str) or ("p", str) or None
    FOLDED = {}
    def fold(n):
        if isinstance(n, ast.Constant):
            return ("s", n.value) if type(n.value) is str else None
        if isinstance(n, ast.Name):
            return FOLDED.get(n.id)
        if isinstance(n, ast.JoinedStr):
            out = ""
            for part in n.values:
                if isinstance(part, ast.Constant) and type(part.value) is str:
                    out += part.value
                elif isinstance(part, ast.FormattedValue) and part.conversion == -1 and part.format_spec is None:
                    v = fold(part.value)
                    if v is None or v[0] not in ("s", "p"):
                        return None
                    out += v[1]
                else:
                    return None
            return ("s", out)
        if isinstance(n, ast.BinOp):
            a = fold(n.left)
            b = fold(n.right)
            if a is None or b is None:
                return None
            if isinstance(n.op, ast.Add) and a[0] == "s" and b[0] == "s":
                return ("s", a[1] + b[1])
            if isinstance(n.op, ast.Add) and a[0] == "s" and b[0] == "l" and a[1] == b[1] + "/" and not dotdot(b[1]):
                return ("g", [posixpath.join(b[1], "*"), posixpath.join(b[1], ".*")])
            if isinstance(n.op, ast.Div) and a[0] == "p" and b[0] in ("s", "p"):
                return ("p", str(PurePosixPath(a[1]) / b[1]))
            if isinstance(n.op, ast.Div) and a[0] == "p" and b[0] == "l" and not dotdot(b[1]) and PurePosixPath(a[1]) == PurePosixPath(b[1]):
                return ("gp", [posixpath.join(b[1], "*"), posixpath.join(b[1], ".*")])
            return None
        if isinstance(n, ast.Call) and not n.keywords:
            q = qual_of(n.func)
            vals = [fold(a) for a in n.args]
            # a listing match stays one: only its Path wrapper is dropped
            if isinstance(n.func, ast.Name) and n.func.id == "str" and len(vals) == 1 and vals[0] is not None and vals[0][0] in ("s", "p", "g", "gp"):
                return ({"p": "s", "gp": "g"}.get(vals[0][0], vals[0][0]), vals[0][1])
            if any(v is None for v in vals) or any(isinstance(a, ast.Starred) for a in n.args):
                return None
            if q == "os.path.join" and vals and all(v[0] == "s" for v in vals):
                return ("s", posixpath.join(*[v[1] for v in vals]))
            if q == "os.path.join" and len(vals) == 2 and vals[0][0] == "s" and vals[1][0] == "l" and vals[0][1] == vals[1][1] and not dotdot(vals[1][1]):
                return ("g", [posixpath.join(vals[1][1], "*"), posixpath.join(vals[1][1], ".*")])
            if q == "os.path.dirname" and len(vals) == 1 and vals[0][0] in ("s", "p"):
                return ("s", posixpath.dirname(vals[0][1]))
            if q in ("os.path.abspath", "os.path.realpath") and len(vals) == 1 and vals[0][0] in ("s", "p"):
                full = posixpath.join(RUNDIR, vals[0][1])
                return ("s", posixpath.realpath(full) if q == "os.path.realpath" else posixpath.normpath(full))
            if q is None and not vals and isinstance(n.func, ast.Attribute) and n.func.attr in ("resolve", "absolute"):
                base = fold(n.func.value)
                if base is not None and base[0] == "p":
                    full = posixpath.join(RUNDIR, base[1])
                    return ("p", posixpath.realpath(full) if n.func.attr == "resolve" else str(PurePosixPath(full)))
                return None
            if q == "pathlib.Path" and len(vals) == 1 and vals[0][0] == "g":
                return ("gp", vals[0][1])
            if q == "pathlib.Path" and all(v[0] in ("s", "p") for v in vals):
                return ("p", str(PurePosixPath(*[v[1] for v in vals])))
            return None
        if isinstance(n, ast.Subscript) and isinstance(n.value, ast.Attribute) and n.value.attr == "parents" and isinstance(n.slice, ast.Constant) and type(n.slice.value) is int:
            base = fold(n.value.value)
            if base is not None and base[0] == "p" and 0 <= n.slice.value < len(PurePosixPath(base[1]).parents):
                return ("p", str(PurePosixPath(base[1]).parents[n.slice.value]))
            return None
        if isinstance(n, ast.Attribute) and n.attr in ("name", "stem", "suffix", "parent"):
            base = fold(n.value)
            if base is not None and base[0] == "p":
                pp = PurePosixPath(base[1])
                if n.attr == "parent":
                    return ("p", str(pp.parent))
                return ("s", getattr(pp, n.attr))
        return None

    # Names bound exactly once in the whole script, wherever that is: read before the binding they raise, so
    # they never hold anything else.
    ONCE = []
    for n in ast.walk(tree):
        t = n.targets[0] if isinstance(n, ast.Assign) and len(n.targets) == 1 else n.target if isinstance(n, ast.AnnAssign) and n.value is not None else None
        if isinstance(t, ast.Name) and BINDS.get(t.id) == 1:
            ONCE.append((t.id, n.value))
    folding = True
    while folding:
        folding = False
        for nm, value in ONCE:
            v = None if nm in FOLDED else fold(value)
            if v is not None:
                FOLDED[nm] = v
                folding = True

    JOINED = set(nm for nm, value in ONCE if not (isinstance(value, ast.Constant) and type(value.value) is str))
    INTS = {}
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            nm = stmt.targets[0].id
            if BINDS.get(nm) == 1 and isinstance(stmt.value, ast.Constant) and type(stmt.value.value) is int:
                INTS[nm] = stmt.value.value
    def intval(n):
        if isinstance(n, ast.Constant) and type(n.value) is int:
            return n.value
        if isinstance(n, ast.Name):
            return INTS.get(n.id)
        return None
    def check_mult(a, b):
        for s in (a, b):
            v = intval(s)
            if v is not None and abs(v) > 1000000:
                fail("unbounded", "a repeat by " + str(v)[:20])
            if isinstance(s, ast.BinOp) and isinstance(s.op, (ast.Mult, ast.Pow)):
                fail("unbounded", "a nested * expression")
    def is_str_const(n):
        return isinstance(n, ast.Constant) and type(n.value) is str
    def strish(n):
        if is_str_const(n) or isinstance(n, ast.JoinedStr):
            return True
        if isinstance(n, ast.Name):
            return n.id in FOLDED and FOLDED[n.id][0] == "s"
        if isinstance(n, ast.BinOp):
            if isinstance(n.op, ast.Mod):
                return strish(n.left)
            return strish(n.left) or strish(n.right)
        return False
    def check_binop(op, left, right):
        if isinstance(op, ast.Pow):
            fail("unbounded", "**")
        if isinstance(op, ast.Mult):
            check_mult(left, right)
        elif isinstance(op, ast.Mod):
            # a name for one plain literal is as good as the literal; a format put together from parts is not
            named = fold(left) if isinstance(left, ast.Name) and left.id not in JOINED else None
            if is_str_const(left) or (named is not None and named[0] == "s"):
                s = left.value if named is None else named[1]
                if "__" in s:
                    fail("formatString", "% formatting")
                i = s.find("%(")
                while i >= 0:
                    j = s.find(")", i)
                    key = s[i + 2:j] if j >= 0 else "."
                    if "." in key or "[" in key or "(" in key:
                        fail("formatString", "% formatting")
                    i = s.find("%(", i + 2)
            elif strish(left):
                fail("formatString", "% formatting on a non-literal")
    def check_fields(s, depth=0):
        if depth > 3:
            fail("formatString", "format")
        try:
            parts = list(string.Formatter().parse(s))
        except ValueError:
            fail("formatString", "format")
        for lit, name, spec, conv in parts:
            if name is None:
                continue
            if "." in name or "[" in name or "__" in name or conv not in (None, "r", "s"):
                fail("formatString", "format")
            if spec:
                check_fields(spec, depth + 1)

    # Path(...).open(mode) has no path argument: its mode is the first one
    def is_path_open(n):
        return (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "open"
                and qual_of(n.func) is None and handle_of(n.func.value) is None)
    def is_open_call(n):
        return is_path_open(n) or (isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "open")
    def open_mode(call):
        given = False
        m = None
        at = 0 if is_path_open(call) else 1
        if len(call.args) > at:
            m = call.args[at]
            given = True
        for k in call.keywords:
            if k.arg == "mode":
                m = k.value
                given = True
        if not given:
            return "r"
        if isinstance(m, ast.Constant) and type(m.value) is str:
            return m.value
        return None
    def is_open_write(n):
        return is_open_call(n) and open_mode(n) in WRITE_MODES
    def is_stream(n):
        if isinstance(n, ast.Name):
            return n.id in WRITE_NAMES
        if is_open_write(n):
            return True
        return qual_of(n) in ("sys.stdout", "sys.stderr")
    def is_csv_writer(n):
        if isinstance(n, ast.Name):
            return n.id in CSV_WRITERS
        return isinstance(n, ast.Call) and qual_of(n.func) in ("csv.writer", "csv.DictWriter")

    def in_shared(p):
        for base in SHARED:
            if p.startswith(base + "/"):
                name = p[len(base) + 1:].split("/")[0]
                if name.startswith("pi-keeper-") and not name.startswith("pi-keeper-pyan-"):
                    return True
        return False
    def check_scratch(v):
        if not v.startswith("/") or ".." in v.split("/"):
            fail("writeOutsideScratch", v)
        p = posixpath.normpath(v)
        if SCRATCH.startswith("/") and p.startswith(SCRATCH.rstrip("/") + "/"):
            return
        if not in_shared(p):
            fail("writeOutsideScratch", v)

    # names bound exactly once to what a module constructor (or a connection's execute) returns
    HANDLES = {}
    def bound_values():
        for n in ast.walk(tree):
            if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name):
                yield n.targets[0].id, n.value
            elif isinstance(n, ast.With):
                for it in n.items:
                    if isinstance(it.optional_vars, ast.Name):
                        yield it.optional_vars.id, it.context_expr
    for nm, value in bound_values():
        if BINDS.get(nm) == 1 and isinstance(value, ast.Call) and qual_of(value.func) in HANDLE_OF:
            HANDLES[nm] = HANDLE_OF[qual_of(value.func)]
    def is_execute(n):
        return (isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "execute"
                and isinstance(n.func.value, ast.Name) and HANDLES.get(n.func.value.id) == "sqlite3.Connection")
    for nm, value in bound_values():
        if BINDS.get(nm) == 1 and is_execute(value):
            HANDLES[nm] = "sqlite3.Cursor"
    # An archive or a connection goes nowhere: .read, .close or a plain call on a copy of it would skip the
    # checks here. Its constructor stands only where it is named, entered or dropped, and its name only
    # in front of a method call.
    CONFINED = ("sqlite3.Connection", "zipfile.ZipFile")
    PLACED = set()
    RECEIVERS = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id in HANDLES:
            PLACED.add(id(n.value))
        elif isinstance(n, ast.With):
            for it in n.items:
                if it.optional_vars is None or (isinstance(it.optional_vars, ast.Name) and it.optional_vars.id in HANDLES):
                    PLACED.add(id(it.context_expr))
        elif isinstance(n, ast.Expr):
            PLACED.add(id(n.value))
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute):
            RECEIVERS.add(id(n.func.value))
    def confined(name):
        return HANDLES.get(name) in CONFINED
    def handle_of(n):
        if isinstance(n, ast.Name):
            return HANDLES.get(n.id)
        return "sqlite3.Cursor" if is_execute(n) else None

    # write handles and csv writers: names bound exactly once
    WRITE_NAMES = set()
    CSV_WRITERS = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name):
            nm = n.targets[0].id
            if BINDS.get(nm) == 1:
                if is_open_write(n.value):
                    WRITE_NAMES.add(nm)
                elif isinstance(n.value, ast.Call) and qual_of(n.value.func) in ("csv.writer", "csv.DictWriter"):
                    CSV_WRITERS.add(nm)
        elif isinstance(n, ast.With):
            for it in n.items:
                if isinstance(it.optional_vars, ast.Name) and BINDS.get(it.optional_vars.id) == 1 and is_open_write(it.context_expr):
                    WRITE_NAMES.add(it.optional_vars.id)

    # a member named in the script is judged by its name too, so a secret one asks
    def record_member(label, recv, node):
        v = fold(ARCHIVES[recv.id]) if recv.id in ARCHIVES else None
        if v is None or v[0] not in ("s", "p") or not is_str_const(node):
            fail("pathNotLiteral", label)
        record(READS, v[1] + "/" + node.value.lstrip("/"))
    ARCHIVES = {}
    for nm, value in bound_values():
        if HANDLES.get(nm) == "zipfile.ZipFile" and value.args:
            ARCHIVES[nm] = value.args[0]

    def handle_call(t, recv, attr, node):
        args = node.args
        label = t + "." + attr
        if attr not in METHODS[t]:
            fail("unknownMethod", attr)
        if any(isinstance(a, ast.Starred) for a in args):
            fail("splat", label)
        if attr == "execute":
            if node.keywords or len(args) not in (1, 2) or not is_str_const(args[0]):
                fail("badArgs", label)
            check_sql(args[0].value)
        elif attr == "open":
            modes = args[1:] + [k.value for k in node.keywords if k.arg == "mode"]
            if len(args) not in (1, 2) or any(k.arg != "mode" for k in node.keywords) or len(modes) > 1:
                fail("badArgs", label)
            if modes and not (isinstance(modes[0], ast.Constant) and modes[0].value == "r"):
                fail("badArgs", label)
        elif attr in ("read", "getinfo"):
            if node.keywords or len(args) != 1:
                fail("badArgs", label)
        elif attr == "fetchmany":
            if node.keywords or len(args) > 1:
                fail("badArgs", label)
        elif args or node.keywords:
            fail("badArgs", label)
        if t == "zipfile.ZipFile" and attr in ("open", "read", "getinfo"):
            record_member(label, recv, args[0])
        visit(recv)
        visit_all(node)

    def visit_all(node):
        for a in node.args:
            visit(a)
        for k in node.keywords:
            visit(k.value)

    def do_open(node):
        if any(isinstance(a, ast.Starred) for a in node.args):
            fail("splat", "open")
        method = is_path_open(node)
        if not method and not node.args:
            fail("pathNotLiteral", "open")
        if len(node.args) > (1 if method else 2):
            fail("badArgs", "open buffering")
        for k in node.keywords:
            if k.arg not in ("mode", "encoding", "errors", "newline"):
                fail("badArgs", "open " + str(k.arg))
        target = node.func.value if method else node.args[0]
        if isinstance(target, ast.Constant) and type(target.value) is not str:
            fail("openFd", "open")
        v = fold(target)
        if v is None or v[0] == "l" or (method and v[0] not in ("p", "gp")):
            fail("pathNotLiteral", "open")
        mode = open_mode(node)
        if mode is None:
            fail("openMode", "(not a literal)")
        if v[0] in ("g", "gp"):
            if mode in READ_MODES:
                record_pats(v[1])
            elif mode in WRITE_MODES:
                fail("matchWrite", "open")
            else:
                fail("openMode", mode)
            return
        if mode in READ_MODES:
            record(READS, v[1])
        elif mode in WRITE_MODES:
            check_scratch(v[1])
            record(WRITES, v[1])
        else:
            fail("openMode", mode)

    def literal_path(q, node):
        v = fold(node)
        if v is None or v[0] not in ("s", "p"):
            fail("pathNotLiteral", q)
        return v[1]

    def call_special(q, kind, node):
        args = node.args
        kws = node.keywords
        if kind == "open" or kind in EFFECT_KINDS and kind != "path":
            if any(isinstance(a, ast.Starred) for a in args):
                fail("splat", q)
        if kind in ("sqlite", "zip") and id(node) not in PLACED:
            fail("handleUse", q)
        if kind == "yaml_loader":
            fail("effectRef", q)
        elif kind == "yaml_load":
            loaders = args[1:] + [k.value for k in kws if k.arg == "Loader"]
            if len(args) not in (1, 2) or any(k.arg != "Loader" for k in kws) or len(loaders) != 1 or qual_of(loaders[0]) not in ("yaml.SafeLoader", "yaml.CSafeLoader"):
                fail("badArgs", q)
            # the loader itself is not visited: it may stand only here
            visit(args[0])
            return
        elif kind == "yaml_dump":
            # to a string only: a second argument or stream= is a write
            if len(args) != 1:
                fail("badArgs", q)
            for k in kws:
                if k.arg not in YAML_DUMP_ARGS:
                    fail("badArgs", q + " " + str(k.arg))
        elif kind == "sqlite":
            if len(args) != 1 or any(k.arg != "uri" or not (isinstance(k.value, ast.Constant) and type(k.value.value) is bool) for k in kws):
                fail("badArgs", q)
            path = literal_path(q, args[0])
            if kws and kws[0].value.value:
                # exactly file:PATH?mode=ro: no other parameter, escape, fragment or authority
                m = re.fullmatch(r"file:(?!//)([^?#%]+)\?mode=ro", path)
                if not m or m.group(1) == ":memory:":
                    fail("badArgs", q)
                record(READS, m.group(1))
            else:
                # some builds read a file: name as a URI even without uri=True
                if path.startswith("file:") or path in ("", ":memory:"):
                    fail("badArgs", q)
                record(READS, path)
                DBS.append(path)
        elif kind == "zip":
            modes = args[1:] + [k.value for k in kws if k.arg == "mode"]
            if len(args) not in (1, 2) or any(k.arg != "mode" for k in kws) or len(modes) > 1:
                fail("badArgs", q)
            if modes and not (isinstance(modes[0], ast.Constant) and modes[0].value == "r"):
                fail("badArgs", q)
            record(READS, literal_path(q, args[0]))
        elif kind == "open":
            do_open(node)
        elif kind == "print":
            for k in kws:
                if k.arg not in ("sep", "end", "file", "flush"):
                    fail("badArgs", "print " + str(k.arg))
                if k.arg == "file" and not is_stream(k.value):
                    fail("writeHandle", "print file=")
        elif kind == "read":
            if len(args) != 1 or kws:
                fail("badArgs", q)
            v = fold(args[0])
            if v is None or v[0] == "l":
                fail("pathNotLiteral", q)
            if v[0] in ("g", "gp"):
                record_pats(v[1])
            else:
                record(READS, v[1])
        elif kind == "list":
            if kws or len(args) > 1:
                fail("badArgs", q)
            if not args:
                record(LISTS, ".")
            else:
                v = fold(args[0])
                if v is None or v[0] not in ("s", "p"):
                    fail("pathNotLiteral", q)
                no_dotdot(v[1])
                record(LISTS, v[1])
        elif kind == "walk":
            if id(node) not in WALK_CALLS:
                fail("walkShape")
            if kws or len(args) != 1:
                fail("badArgs", q)
            v = fold(args[0])
            if v is None or v[0] not in ("s", "p"):
                fail("pathNotLiteral", q)
            tree_root(v[1])
        elif kind == "glob":
            for k in kws:
                if k.arg != "recursive":
                    fail("badArgs", q + " " + str(k.arg))
                if not (isinstance(k.value, ast.Constant) and k.value.value is False):
                    fail("recursion", q + " recursive")
            if len(args) != 1:
                fail("badArgs", q)
            v = fold(args[0])
            if v is None or v[0] != "s":
                fail("pathNotLiteral", q)
            if "**" in v[1]:
                fail("recursion", v[1])
            no_dotdot(v[1])
            record(LISTS, v[1])
        elif kind == "dump":
            target = args[1] if len(args) > 1 else None
            for k in kws:
                if k.arg == "fp":
                    target = k.value
            if len(args) > 2 or target is None or not is_stream(target):
                fail("writeHandle", q)
        elif kind == "writer":
            if not args or not is_stream(args[0]):
                fail("writeHandle", q)
        elif kind == "pprint":
            if len(args) != 1:
                fail("badArgs", q)
            for k in kws:
                if k.arg not in ("indent", "width", "depth", "compact", "sort_dicts", "underscore_numbers"):
                    fail("badArgs", q + " " + str(k.arg))
        visit_all(node)

    def method_call(recv, attr, node):
        args = node.args
        kws = node.keywords
        t = handle_of(recv)
        if t is not None:
            handle_call(t, recv, attr, node)
            return
        if attr == "format_map":
            fail("formatString", "format_map")
        elif attr == "format":
            if not is_str_const(recv):
                fail("formatString", "format on a non-literal")
            check_fields(recv.value)
        elif attr in STREAM_WRITE:
            if not is_stream(recv):
                fail("writeHandle", attr)
        elif attr in CSV_WRITE:
            if not is_csv_writer(recv):
                fail("writeHandle", attr)
        elif attr == "open":
            do_open(node)
        elif attr == "walk":
            fail("recursion", attr)
        elif attr == "rglob":
            v = fold(recv)
            if v is None or v[0] != "p":
                fail("pathNotLiteral", attr)
            if len(args) != 1 or kws:
                fail("badArgs", attr)
            pv = fold(args[0])
            if pv is None or pv[0] != "s":
                fail("pathNotLiteral", attr)
            tree_name(pv[1])
            tree_root(v[1])
        elif attr in ("is_file", "is_dir", "exists") and isinstance(recv, ast.Name) and recv.id in TREE_NAMES:
            if args or kws:
                fail("badArgs", attr)
        elif attr in PATH_METHODS:
            if any(isinstance(a, ast.Starred) for a in args):
                fail("splat", attr)
            v = fold(recv)
            if v is not None and v[0] == "gp" and attr in ("read_text", "read_bytes", "exists", "is_file", "is_dir"):
                if attr in ("read_text", "read_bytes"):
                    if len(args) > 2:
                        fail("badArgs", attr)
                    for k in kws:
                        if k.arg not in ("encoding", "errors"):
                            fail("badArgs", attr + " " + str(k.arg))
                elif args or kws:
                    fail("badArgs", attr)
                record_pats(v[1])
                visit(recv)
                visit_all(node)
                return
            if v is None or v[0] != "p":
                fail("pathNotLiteral", attr)
            if attr == "glob":
                if len(args) != 1 or kws:
                    fail("badArgs", attr)
                pv = fold(args[0])
                if pv is None or pv[0] != "s":
                    fail("pathNotLiteral", attr)
                if "**" in pv[1]:
                    parts = pv[1].split("/")
                    if len(parts) > 2 or parts[0] != "**":
                        fail("recursion", pv[1])
                    if len(parts) == 2:
                        tree_name(parts[1])
                    tree_root(v[1])
                else:
                    no_dotdot(v[1])
                    no_dotdot(pv[1])
                    record(LISTS, posixpath.join(v[1], pv[1]))
            elif attr == "iterdir":
                if args or kws:
                    fail("badArgs", attr)
                no_dotdot(v[1])
                record(LISTS, v[1])
            elif attr in ("read_text", "read_bytes"):
                if len(args) > 2:
                    fail("badArgs", attr)
                for k in kws:
                    if k.arg not in ("encoding", "errors"):
                        fail("badArgs", attr + " " + str(k.arg))
                record(READS, v[1])
            else:
                if args or kws:
                    fail("badArgs", attr)
                record(READS, v[1])
        elif attr == "replace":
            # str.replace takes two values, Path.replace one: starred arguments would hide which this is
            if any(isinstance(a, ast.Starred) for a in args):
                fail("splat", attr)
            if len(args) < 2:
                fail("unknownMethod", attr)
        elif attr == "copy":
            if args or kws:
                fail("unknownMethod", attr)
        elif attr not in PURE_METHODS:
            fail("unknownMethod", attr)
        visit(recv)
        visit_all(node)

    def visit_call(node):
        for k in node.keywords:
            if k.arg is None:
                fail("kwSplat")
        func = node.func
        if isinstance(func, ast.Name):
            i = func.id
            if i in ALIAS:
                q = ALIAS[i]
                if q in MODULES:
                    fail("moduleValue", i)
                call_special(q, T.get(q, "pure"), node)
            elif i in BOUND:
                if confined(i):
                    fail("handleUse", i)
                visit_all(node)
                if i in HELPERS:
                    visit_helper(i, node)
            elif i in BUILTINS:
                if i == "pow":
                    fail("unbounded", "pow")
                if i == "format":
                    if node.keywords or len(node.args) > 2 or any(isinstance(a, ast.Starred) for a in node.args):
                        fail("formatString", "format()")
                    if len(node.args) == 2 and not is_str_const(node.args[1]):
                        fail("formatString", "format() with a spec that is not a literal")
                    if len(node.args) == 2:
                        check_fields(node.args[1].value)
                call_special(i, BKIND.get(i, "pure"), node)
            elif i in DENIED:
                fail("forbiddenName", i)
            else:
                fail("notAllowed", i)
        elif isinstance(func, ast.Attribute):
            r = resolve(func)
            if r is not None and not r[1]:
                if r[0] in MODULES:
                    fail("moduleValue", r[0])
                call_special(r[0], T.get(r[0], "pure"), node)
            else:
                method_call(func.value, func.attr, node)
        else:
            visit(func)
            visit_all(node)

    def visit_name(node):
        if not isinstance(node.ctx, ast.Load) or node in MAIN_NAMES:
            return
        i = node.id
        if i in ALIAS:
            q = ALIAS[i]
            if q in MODULES:
                fail("moduleValue", i)
            if T.get(q) in EFFECT_KINDS:
                fail("effectRef", q)
        elif i in BOUND:
            if confined(i) and id(node) not in RECEIVERS:
                fail("handleUse", i)
            return
        elif i in BUILTINS:
            if i == "open":
                fail("effectRef", i)
            if i in ("format", "pow"):
                fail("formatString" if i == "format" else "unbounded", i + " used as a value")
        elif i in DENIED:
            fail("forbiddenName", i)
        else:
            fail("notAllowed", i)

    def visit_attribute(node):
        if not isinstance(node.ctx, ast.Load):
            fail("attrStore", node.attr)
        r = resolve(node)
        if r is not None:
            q, rest = r
            if not rest:
                if q in MODULES:
                    fail("moduleValue", q)
                if T.get(q) in EFFECT_KINDS:
                    fail("effectRef", q)
                return
            for a in rest:
                if a in FORMAT_METHODS:
                    fail("formatString", "." + a + " used as a value")
                if a not in DATA_ATTRS and (a not in PURE_METHODS or a in SPECIAL_ARGS):
                    fail("unknownAttribute", q + "." + a)
            return
        a = node.attr
        if a in FORMAT_METHODS:
            fail("formatString", "." + a + " used as a value")
        if a in DATA_ATTRS or ("ast" in ROOTS and a in AST_ATTRS) or (a in PURE_METHODS and a not in SPECIAL_ARGS):
            visit(node.value)
            return
        fail("unknownAttribute", a)

    # names every binding of which is a loop or comprehension over a recursive listing
    def is_tree_source(it):
        if isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "sorted" and len(it.args) == 1:
            it = it.args[0]
        if not isinstance(it, ast.Call) or not isinstance(it.func, ast.Attribute) or qual_of(it.func) is not None:
            return False
        if it.func.attr == "rglob":
            return True
        return it.func.attr == "glob" and len(it.args) == 1 and is_str_const(it.args[0]) and it.args[0].value.startswith("**")
    tree_binds = {}
    for n in ast.walk(tree):
        if isinstance(n, (ast.For, ast.comprehension)) and isinstance(n.target, ast.Name) and is_tree_source(n.iter):
            tree_binds[n.target.id] = tree_binds.get(n.target.id, 0) + 1
    TREE_NAMES = set(k for k, c in tree_binds.items() if BINDS.get(k) == c)

    # os.walk goes wherever its second value (dirs) says, absolute paths included. So it is analyzed only as
    # the iterable of a loop that unpacks three names, and dirs may only be read, reordered or filtered.
    PARENT = {}
    for n in ast.walk(tree):
        for c in ast.iter_child_nodes(n):
            PARENT[id(c)] = n
    WALK_CALLS = set()
    WALK_DIRS = set()
    WALK_TARGETS = set()
    for n in ast.walk(tree):
        if isinstance(n, (ast.For, ast.comprehension)) and isinstance(n.iter, ast.Call) and qual_of(n.iter.func) == "os.walk":
            t = n.target
            if isinstance(t, ast.Tuple) and len(t.elts) == 3 and all(isinstance(e, ast.Name) for e in t.elts):
                WALK_CALLS.add(id(n.iter))
                WALK_DIRS.add(t.elts[1].id)
                WALK_TARGETS.add(id(t.elts[1]))
    READERS = set(["print", "len", "sorted", "list", "set", "tuple", "any", "all", "enumerate", "reversed", "sum", "min", "max"])
    def is_name(n, name):
        return isinstance(n, ast.Name) and n.id == name
    def filters(value, name):
        # [d for d in dirs if ...] or sorted(dirs): nothing that was not already there
        if isinstance(value, ast.ListComp) and len(value.generators) == 1:
            g = value.generators[0]
            return isinstance(g.target, ast.Name) and is_name(g.iter, name) and is_name(value.elt, g.target.id)
        return isinstance(value, ast.Call) and is_name(value.func, "sorted") and len(value.args) == 1 and is_name(value.args[0], name)
    def reads_only(n):
        p = PARENT.get(id(n))
        if isinstance(p, ast.Call) and any(a is n for a in p.args):
            f = p.func
            if isinstance(f, ast.Name):
                # beside another argument max, min and sum can hand back the list itself
                return f.id in READERS and (f.id == "print" or len(p.args) == 1)
            return isinstance(f, ast.Attribute) and f.attr == "join" and is_str_const(f.value)
        if isinstance(p, (ast.For, ast.comprehension)):
            return p.iter is n or any(c is n for c in getattr(p, "ifs", []))
        if isinstance(p, (ast.Compare, ast.FormattedValue)):
            return True
        if isinstance(p, ast.UnaryOp) and isinstance(p.op, ast.Not):
            return True
        if isinstance(p, (ast.If, ast.While, ast.IfExp)):
            return p.test is n
        if isinstance(p, ast.Attribute):
            call = PARENT.get(id(p))
            return p.attr in ("sort", "reverse", "pop", "count", "index") and isinstance(call, ast.Call) and call.func is p
        if isinstance(p, ast.Subscript) and p.value is n:
            if isinstance(p.ctx, ast.Load):
                return True
            s = p.slice
            full = isinstance(s, ast.Slice) and s.lower is None and s.upper is None and s.step is None
            a = PARENT.get(id(p))
            return full and isinstance(a, ast.Assign) and len(a.targets) == 1 and a.targets[0] is p and filters(a.value, n.id)
        return False
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and n.id in WALK_DIRS:
            ok = reads_only(n) if isinstance(n.ctx, ast.Load) else id(n) in WALK_TARGETS
            if not ok:
                fail("walkDirs", n.id)

    # literal-list and listing loops: the loop variable folds once per value, or stands for "a match"
    ITER_NAMES = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.For):
            it = n.iter
            if isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "sorted" and len(it.args) == 1 and not it.keywords:
                it = it.args[0]
            if isinstance(it, ast.Name):
                ITER_NAMES.add(id(it))
    def str_items(it):
        if isinstance(it, (ast.List, ast.Tuple)) and 1 <= len(it.elts) <= 16 and all(is_str_const(e) for e in it.elts):
            return [e.value for e in it.elts]
        return None
    LITLISTS = {}
    for nm, value in ONCE:
        items = str_items(value)
        if items is not None:
            LITLISTS[nm] = items
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id in LITLISTS and id(n) not in ITER_NAMES:
            LITLISTS.pop(n.id, None)
    def unsorted_iter(it):
        if isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "sorted" and len(it.args) == 1 and not it.keywords:
            return it.args[0]
        return it
    def lit_items(it):
        it = unsorted_iter(it)
        if isinstance(it, ast.Name):
            return LITLISTS.get(it.id)
        return str_items(it)
    def path_glob_patterns(d, g):
        no_dotdot(d)
        no_dotdot(g)
        parts = g.split("/")
        for c in parts:
            if c[:1] in ("?", "[") or "[" in c:
                fail("badPattern", g[:80])
        idx = [i for i, c in enumerate(parts) if c and c[0] in "*?["]
        if len(idx) > 3:
            fail("badPattern", g[:80])
        pats = []
        for mask in range(1 << len(idx)):
            ps = list(parts)
            for bit, i in enumerate(idx):
                if mask >> bit & 1:
                    ps[i] = "." + ps[i]
            pats.append(posixpath.join(d, "/".join(ps)))
        return pats
    def listing_source(it):
        it = unsorted_iter(it)
        if not isinstance(it, ast.Call) or it.keywords or any(isinstance(a, ast.Starred) for a in it.args):
            return None
        q = qual_of(it.func)
        if q in ("glob.glob", "glob.iglob") and len(it.args) == 1:
            v = fold(it.args[0])
            if v is not None and v[0] == "s" and "**" not in v[1]:
                no_dotdot(v[1])
                return ("g", [v[1]])
            return None
        if q == "os.listdir" and len(it.args) == 1:
            v = fold(it.args[0])
            if v is not None and v[0] == "s":
                no_dotdot(v[1])
                return ("l", v[1])
            return None
        if isinstance(it.func, ast.Attribute):
            base = fold(it.func.value)
            if base is not None and base[0] == "p":
                if it.func.attr == "glob" and len(it.args) == 1:
                    g = fold(it.args[0])
                    if g is not None and g[0] == "s" and "**" not in g[1]:
                        return ("gp", path_glob_patterns(base[1], g[1]))
                elif it.func.attr == "iterdir" and not it.args:
                    no_dotdot(base[1])
                    return ("gp", [posixpath.join(base[1], "*"), posixpath.join(base[1], ".*")])
        return None
    # the directory the names of a listing lie under: its pattern up to the first wildcard
    def listing_roots(src):
        if src[0] == "l":
            return [src[1]]
        out = []
        for p in src[1]:
            parts = []
            for part in p.split("/")[:-1]:
                if any(c in part for c in "*?["):
                    break
                parts.append(part)
            out.append("/".join(parts) or ("/" if p.startswith("/") else "."))
        return out

    # for the forms that need not read anything: a listing that cannot be folded is left alone, not refused
    def maybe_listing(it):
        try:
            return listing_source(it)
        except Problem:
            return None

    # a name bound once to a listing and only looped over or counted
    LOOPED = set()
    for n in ast.walk(tree):
        if isinstance(n, (ast.For, ast.comprehension)):
            it = n.iter
            if isinstance(it, ast.Call) and isinstance(it.func, ast.Name) and it.func.id == "sorted" and len(it.args) == 1 and not it.keywords:
                it = it.args[0]
            LOOPED.add(id(it))
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "len" and len(n.args) == 1:
            LOOPED.add(id(n.args[0]))
    LISTVARS = {}
    for nm, value in ONCE:
        src = maybe_listing(value)
        if src is not None:
            LISTVARS[nm] = src
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id in LISTVARS and id(n) not in LOOPED:
            LISTVARS.pop(n.id, None)
    def named_listing(it):
        it = unsorted_iter(it)
        return LISTVARS.get(it.id) if isinstance(it, ast.Name) else None

    def try_comp(node):
        if not isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)) or len(node.generators) != 1:
            return False
        gen = node.generators[0]
        if gen.is_async or not isinstance(gen.target, ast.Name) or BINDS.get(gen.target.id) != 1:
            return False
        src = maybe_listing(gen.iter) or named_listing(gen.iter)
        if src is None:
            return False
        visit(gen.iter)
        nm = gen.target.id
        FOLDED[nm] = src
        WALKING.append(listing_roots(src))
        for c in gen.ifs + ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]):
            visit(c)
        WALKING.pop()
        FOLDED.pop(nm, None)
        return True

    COMBOS = [1]
    DERIVED = []
    def try_for(node):
        if not isinstance(node.target, ast.Name) or BINDS.get(node.target.id) != 1:
            return False
        nm = node.target.id
        items = lit_items(node.iter)
        walking = None
        if items is not None:
            values = [("s", x) for x in dict.fromkeys(items)]
            if COMBOS[0] * len(values) > 64:
                return False
        else:
            src = listing_source(node.iter)
            if src is None:
                src = named_listing(node.iter)
                if src is None:
                    return False
                walking = listing_roots(src)
            values = [src]
        visit(node.iter)
        COMBOS[0] *= len(values)
        if walking is not None:
            WALKING.append(walking)
        for val in values:
            FOLDED[nm] = val
            DERIVED.append([])
            for c in node.body:
                visit(c)
            for d in DERIVED.pop():
                FOLDED.pop(d, None)
        if walking is not None:
            WALKING.pop()
        FOLDED.pop(nm, None)
        COMBOS[0] //= len(values)
        for c in node.orelse:
            visit(c)
        return True

    # A helper's body is visited once per call, with the parameters that call names folded. Only for a function
    # whose every use is a direct call; a parameter bound anywhere else too is never folded.
    HELPERS = {}
    for n in ast.walk(tree):
        if follow_helpers and isinstance(n, ast.FunctionDef) and BINDS.get(n.name) == 1:
            a = n.args
            if a.args and not (a.vararg or a.kwarg or a.kwonlyargs or a.posonlyargs):
                HELPERS[n.name] = n
    CALLEES = {}
    CALLED = {}
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in HELPERS:
            CALLED[id(n)] = n.func
    DIRECT = set(id(f) for f in CALLED.values())
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and id(n) not in DIRECT:
            HELPERS.pop(n.id, None)
    for nm, fn in HELPERS.items():
        CALLEES[nm] = set(c.func.id for c in ast.walk(fn) if id(c) in CALLED)
    def recursive(nm):
        seen = set()
        todo = list(CALLEES[nm])
        while todo:
            c = todo.pop()
            if c == nm:
                return True
            if c not in seen:
                seen.add(c)
                todo.extend(CALLEES.get(c, ()))
        return False
    for nm in [k for k in HELPERS if recursive(k)]:
        HELPERS.pop(nm)

    MAX_HELPER_VISITS = 256
    HELPER_VISITS = [0]
    CALLS_SEEN = set()
    BODY_SEEN = set()
    def visit_body(nm, values):
        BODY_SEEN.add(nm)
        FOLDED.update(values)
        DERIVED.append([])
        for c in HELPERS[nm].body:
            visit(c)
        for d in DERIVED.pop() + list(values):
            FOLDED.pop(d, None)
    def visit_helper(nm, call):
        CALLS_SEEN.add(id(call))
        HELPER_VISITS[0] += 1
        if HELPER_VISITS[0] > MAX_HELPER_VISITS:
            raise TooManyVisits()
        values = {}
        if not any(isinstance(a, ast.Starred) for a in call.args):
            spec = HELPERS[nm].args
            names = [a.arg for a in spec.args]
            # a caller spells a parameter as the script does, not as with_scopes renamed it
            written = dict((getattr(a, "keyword", a.arg), a.arg) for a in spec.args)
            given = dict(zip(names[len(names) - len(spec.defaults):], spec.defaults))
            given.update(zip(names, call.args))
            given.update((written.get(k.arg, k.arg), k.value) for k in call.keywords)
            for name, value in given.items():
                v = fold(value) if name in names and BINDS.get(name) == 1 else None
                if v is not None:
                    values[name] = v
        visit_body(nm, values)

    def visit(node):
        if isinstance(node, ast.For) and try_for(node):
            return
        if try_comp(node):
            return
        if isinstance(node, ast.Call):
            return visit_call(node)
        if isinstance(node, ast.Attribute):
            return visit_attribute(node)
        if isinstance(node, ast.Name):
            return visit_name(node)
        if isinstance(node, ast.Constant):
            if type(node.value) is int and abs(node.value) > 10000000:
                fail("unbounded", "the number " + str(node.value)[:20])
            return
        if isinstance(node, ast.While) and not ALLOW_WHILE:
            WHILE_SEEN[0] = True
        if not isinstance(node, OK_NODES):
            fail("unsupportedSyntax", type(node).__name__)
        if isinstance(node, ast.BinOp):
            check_binop(node.op, node.left, node.right)
        elif isinstance(node, ast.AugAssign):
            check_binop(node.op, node.target, node.value)
        elif isinstance(node, ast.FormattedValue):
            if node.format_spec is not None and any(isinstance(x, ast.FormattedValue) for x in ast.walk(node.format_spec)):
                fail("formatString", "an f-string with a computed format spec")
        if isinstance(node, ast.With):
            for it in node.items:
                e = it.context_expr
                member = isinstance(e, ast.Call) and isinstance(e.func, ast.Attribute) and e.func.attr == "open" and handle_of(e.func.value) == "zipfile.ZipFile"
                if not (is_open_call(e) or member or (isinstance(e, ast.Call) and qual_of(e.func) in HANDLE_OF)):
                    fail("withNotOpen")
                if it.optional_vars is not None and not isinstance(it.optional_vars, ast.Name):
                    fail("withNotOpen")
        elif isinstance(node, ast.FunctionDef):
            if node.decorator_list or getattr(node, "type_params", None):
                fail("decorator")
        for c in ast.iter_child_nodes(node):
            if not (isinstance(node, ast.FunctionDef) and HELPERS.get(node.name) is node and c in node.body):
                visit(c)
        if DERIVED and isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            nm = node.targets[0].id
            if BINDS.get(nm) == 1 and nm not in FOLDED:
                v = fold(node.value)
                if v is not None:
                    FOLDED[nm] = v
                    DERIVED[-1].append(nm)

    visit(tree)
    # a helper nobody calls is judged as it stands, and a call that was never visited could name any path
    while set(HELPERS) - BODY_SEEN:
        visit_body(sorted(set(HELPERS) - BODY_SEEN)[0], {})
    for n in ast.walk(tree):
        if id(n) in CALLED and n.func.id in HELPERS and id(n) not in CALLS_SEEN:
            fail("pathNotLiteral", n.func.id)

    # Top-level names the real run could import from sys.path[0]: the startup set, site and its
    # customize hooks (the real run does not use -S), and everything the allowed imports load.
    CLOSURE = set(STARTUP)
    CLOSURE.update(["site", "sitecustomize", "usercustomize"])
    try:
        importlib.import_module("site")
        for root in sorted(ROOTS):
            for name in NOT_IMPORTED.get(root, (root,)):
                importlib.import_module(name)
            CLOSURE.update(MODELLED_NAMES.get(root, ()))
    except BaseException as e:
        fail("importFailed", type(e).__name__)
    for name in list(sys.modules):
        CLOSURE.add(name.split(".")[0])
    return {"ok": True, "closure": sorted(CLOSURE), "reads": READS, "lists": LISTS, "writes": WRITES, "patterns": PATTERNS, "trees": TREES, "walked": WALKED, "dbs": DBS, "whileSeen": WHILE_SEEN[0], "imports": sorted(ROOTS)}

def main():
    src = sys.stdin.buffer.read()
    try:
        try:
            out = analyze(src)
        except TooManyVisits:
            out = analyze(src, False)
    except Problem as p:
        # the script's own spelling of a name with_scopes renamed
        named = p.code in ("handleUse", "rebinding", "walkDirs", "pathNotLiteral")
        out = {"ok": False, "code": p.code, "detail": p.detail.split("@")[0] if named else p.detail}
    except SyntaxError as e:
        out = {"ok": False, "code": "syntax", "detail": "%s (line %s)" % (e.msg, e.lineno)}
    except (ValueError, MemoryError) as e:
        out = {"ok": False, "code": "syntax", "detail": str(e)[:100]}
    except RecursionError:
        out = {"ok": False, "code": "tooComplex", "detail": ""}
    except BaseException as e:
        out = {"ok": False, "code": "analyzer", "detail": type(e).__name__}
    sys.stdout.write(json.dumps(out))

main()
`;
