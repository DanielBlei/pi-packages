/**
 * Static analyzer for inline python (design D6). Pure module: `program.ts` wires it into the
 * expander, and the rules judge the effects it reports. It answers one question: which literal paths does this script read,
 * list and write, and does it use nothing outside a small allow-list?
 *
 * The script is parsed by python's own `ast` in `python3 -I -S`. The embedded analyzer only
 * parses and walks the tree; it never imports or runs the script. It does import the allowed
 * stdlib modules the script names (from a neutral cwd) to learn which module names the real
 * run could load from the run directory. Everything not on an
 * allow-list is a problem, and every failure (missing interpreter, timeout, bad output) is a
 * problem too. A caller must treat `ok: false` as "ask".
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isKeeperTempPath } from "./utils.ts";

export interface PythonEffects {
	/** Literal paths the script reads, exactly as the script names them. */
	reads: string[];
	/** Literal directories or glob patterns the script lists. */
	lists: string[];
	/** Absolute literal paths inside the scratch dir that the script writes. */
	writes: string[];
	/** Glob patterns the script may read: paths built from a loop variable over a listing. Omitted when empty. */
	patterns?: string[];
	/** Literal roots the script walks recursively, only to name what is in them. Omitted when empty. */
	trees?: string[];
	/** Roots of listings whose names reach a path through a comprehension or a named listing: walked for secrets like a piped file list. Omitted when empty. */
	walked?: string[];
}

export type PythonVerdict = { ok: true; effects: PythonEffects; imports: string[] } | { ok: false; problem: string };

export interface AnalyzeOptions {
	/** Directory the script will run in (python puts it first on sys.path). */
	runDir: string;
	/** The session cwd when the script runs elsewhere (after a `cd`): an interpreter inside it stays untrusted. */
	sessionDir?: string;
	/** Scratch dir. Writes are allowed only into it, and into shared temp dirs when `shared`. */
	scratch?: string;
	/** A literal write under any `<temp>/pi-keeper-*` dir passes too; the rules then judge the path itself. */
	shared?: boolean;
	env: Readonly<Record<string, string | undefined>>;
	/** Interpreter name or path. Default `python3`, resolved through `env.PATH`. */
	python?: string;
	timeoutMs?: number;
	/** Accept `while` statements (a session grant). Without it a script whose only problem is a `while` gets `whileNeedsGrant`. */
	allowWhile?: boolean;
	/** The script is a `-c` script fed by a pipe: `sys.stdin` is data it may read. */
	stdinData?: boolean;
	/** `sys.argv`, when every word of it is a literal. Without it a use of `sys.argv` refuses. */
	argv?: readonly string[];
	/** Where python looks for modules first: the script file's directory. Default: the run directory (`-c`, stdin). */
	moduleDir?: string;
	/** Names the same command puts in `moduleDir` before the script runs. */
	created?: readonly string[];
}

const P = "python: ";

/** Every problem text. Tests assert these exactly. */
export const PYTHON_PROBLEMS = {
	pythonEnv: (key: string) => `${P}${key} in the environment changes what python loads`,
	writesModule: (path: string) => `${P}the script writes ${path}, which it could import`,
	noInterpreter: (name: string) => `${P}no interpreter found: ${name}`,
	interpreterFailed: (detail: string) => `${P}the analyzer failed: ${detail}`,
	timeout: (_detail = "") => `${P}the analyzer timed out`,
	badOutput: (_detail = "") => `${P}the analyzer printed something unexpected`,
	analyzer: (detail: string) => `${P}analyzer error: ${detail}`,
	syntax: (detail: string) => `${P}syntax error: ${detail}`,
	tooComplex: (_detail = "") => `${P}the script is too deeply nested to check`,
	unsupportedSyntax: (node: string) => `${P}${node} syntax is not on the allow-list`,
	unknownImport: (name: string) => `${P}import ${name} is not on the allow-list`,
	starImport: (name: string) => `${P}from ${name} import * is not allowed`,
	relativeImport: (_detail = "") => `${P}relative imports are not allowed`,
	dunder: (name: string) => `${P}the name ${name} contains a double underscore`,
	forbiddenName: (name: string) => `${P}${name} can run or reach arbitrary code`,
	notAllowed: (name: string) => `${P}${name} is not on the allow-list`,
	unknownAttribute: (name: string) => `${P}${name} is not on the allow-list`,
	unknownMethod: (name: string) => `${P}the method .${name}() is not on the allow-list`,
	rebinding: (name: string) => `${P}${name} rebinds a builtin or an import`,
	moduleValue: (name: string) => `${P}the module ${name} is used as a value`,
	effectRef: (name: string) => `${P}${name} is used without being called`,
	attrStore: (name: string) => `${P}assigning to the attribute .${name} is not allowed`,
	kwSplat: (_detail = "") => `${P}** arguments are not allowed`,
	splat: (name: string) => `${P}* arguments are not allowed in ${name}`,
	decorator: (_detail = "") => `${P}decorators and type parameters are not allowed`,
	badArgs: (name: string) => `${P}the arguments of ${name} are not on the allow-list`,
	pathNotLiteral: (name: string) => `${P}the path given to ${name} is not a literal`,
	sql: (_detail = "") => `${P}the statement is not one literal read-only SQL statement`,
	handleUse: (name: string) => `${P}${name} may only be bound to a name or used in \`with\`, and that name only to call its own methods`,
	noDatabase: (path: string) => `${P}the database ${path} is not an existing file`,
	openFd: (_detail = "") => `${P}open() of something other than a literal path is not allowed`,
	openMode: (mode: string) => `${P}open() mode ${mode} is not on the allow-list`,
	writeOutsideScratch: (path: string) => `${P}writing ${path} is not inside the scratch directory`,
	writeHandle: (name: string) => `${P}${name} needs a handle opened for writing into the scratch directory`,
	recursion: (name: string) => `${P}${name} walks directories recursively`,
	walkShape: (_detail = "") => `${P}os.walk is analyzed only as \`for root, dirs, files in os.walk(...)\``,
	walkDirs: (name: string) => `${P}${name} steers os.walk: it may be read or filtered, not added to or passed on`,
	withNotOpen: (_detail = "") => `${P}with accepts only open(...) here`,
	importFailed: (detail: string) => `${P}importing an allowed module failed in the analyzer: ${detail}`,
	shadow: (entry: string) => `${P}${entry} in the run directory would shadow a python module`,
	whileNeedsGrant: (_detail = "") => `${P}a \`while\` loop may not end or may fill memory, so it needs the session option`,
	matchWrite: (_detail = "") => `${P}a path derived from a listing match may not be written`,
	badPattern: (pattern: string) => `${P}the pattern ${JSON.stringify(pattern)} is not a plain glob`,
	unbounded: (what: string) => `${P}${what} can run without end or fill memory`,
	formatString: (what: string) =>
		`${P}${what}: format strings are allowed only on a plain string literal without attribute, index or conversion fields`,
	deviceRoot: (path: string) => `${P}${path} is under /dev or /proc`,
	runDirUnreadable: (_detail = "") => `${P}the run directory cannot be read`,
	codingCookie: (_detail = "") => `${P}a coding declaration or BOM changes how the script is decoded`,
	badInterpreter: (name: string) => `${P}the interpreter ${JSON.stringify(name)} is not an accepted name or path`,
	unsafeInterpreter: (path: string) =>
		`${P}the interpreter ${path} lies in the run or scratch directory, a shims directory, or a relative PATH entry`,
	notPython3: (detail: string) => `${P}the interpreter is not Python 3: ${detail}`,
};

/**
 * PEP 263: a coding cookie on line 1 or 2, or a BOM, changes how python decodes the script bytes
 * (utf-7 turns "+ACM-" into a comment marker), while the shell and python3 -c see the text.
 * Every cookie is refused, utf-8 included: the script text is always plain UTF-8 and a script
 * that needs a declaration is one the analyzer cannot vouch for. Line ends are CR, LF and CRLF.
 * The analyzer repeats the check on the raw bytes before it parses, so neither side can be skipped.
 */
const COOKIE_RE = /^[ \t\f]*#.*coding[:=]/;
export function hasCodingCookieOrBom(script: string): boolean {
	const first = script.charCodeAt(0);
	if (first === 0xfeff || first === 0xfffe) return true;
	const lines = script.split(/\r\n|\r|\n/, 2);
	return lines.some((l) => COOKIE_RE.test(l));
}

// The analyzer is python source. It must hold no backtick and no dollar-brace.
const ANALYZER_SOURCE = String.raw`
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
add("os.path", "join basename dirname splitext split normpath isabs relpath")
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

DATA_ATTRS = set("name stem suffix suffixes parent parts real imag pattern string lastindex days seconds year month day hour minute second microsecond fieldnames line_num numerator denominator closed".split())
# what a parsed node holds; allowed only in a script that imports ast
AST_ATTRS = set("body orelse lineno end_lineno col_offset end_col_offset args arg id func value targets target names module level asname bases keywords decorator_list returns annotation attr elts keys values test iter handlers finalbody posonlyargs kwonlyargs vararg kwarg defaults".split())
PURE_METHODS = set("""split rsplit splitlines strip lstrip rstrip join replace startswith endswith find rfind index rindex count lower upper title capitalize casefold swapcase center ljust rjust zfill isdigit isalpha isalnum isspace isupper islower isnumeric isdecimal isidentifier istitle partition rpartition encode decode format format_map expandtabs translate removeprefix removesuffix
append extend insert pop popitem sort reverse get items keys values update setdefault add discard union intersection difference symmetric_difference issubset issuperset isdisjoint copy fromkeys intersection_update difference_update
most_common elements subtract total popleft appendleft extendleft rotate
read readline readlines close flush seek tell
match search fullmatch findall finditer sub subn group groups groupdict start end span expand
hexdigest digest isoformat strftime date time timestamp total_seconds weekday isoweekday quantize bit_length is_integer as_integer_ratio
as_posix relative_to is_relative_to""".split())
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

def analyze(src):
    check_cookie(src)
    tree = ast.parse(src, "<script>")
    if ARGV is not None:
        tree = with_argv(tree)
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
    ROOTS = set()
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
            if any(v is None for v in vals) or any(isinstance(a, ast.Starred) for a in n.args):
                return None
            if q == "os.path.join" and vals and all(v[0] == "s" for v in vals):
                return ("s", posixpath.join(*[v[1] for v in vals]))
            if q == "os.path.join" and len(vals) == 2 and vals[0][0] == "s" and vals[1][0] == "l" and vals[0][1] == vals[1][1] and not dotdot(vals[1][1]):
                return ("g", [posixpath.join(vals[1][1], "*"), posixpath.join(vals[1][1], ".*")])
            if q == "pathlib.Path" and len(vals) == 1 and vals[0][0] == "g":
                return ("gp", vals[0][1])
            if q == "pathlib.Path" and all(v[0] in ("s", "p") for v in vals):
                return ("p", str(PurePosixPath(*[v[1] for v in vals])))
            return None
        if isinstance(n, ast.Attribute) and n.attr in ("name", "stem", "suffix", "parent"):
            base = fold(n.value)
            if base is not None and base[0] == "p":
                pp = PurePosixPath(base[1])
                if n.attr == "parent":
                    return ("p", str(pp.parent))
                return ("s", getattr(pp, n.attr))
        return None

    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            nm = stmt.targets[0].id
            if BINDS.get(nm) == 1:
                v = fold(stmt.value)
                if v is not None:
                    FOLDED[nm] = v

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
            if is_str_const(left):
                s = left.value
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

    # write handles and csv writers: names bound exactly once
    def is_open_call(n):
        return isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "open"
    def open_mode(call):
        given = False
        m = None
        if len(call.args) > 1:
            m = call.args[1]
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
        if not node.args:
            fail("pathNotLiteral", "open")
        if len(node.args) > 2:
            fail("badArgs", "open buffering")
        for k in node.keywords:
            if k.arg not in ("mode", "encoding", "errors", "newline"):
                fail("badArgs", "open " + str(k.arg))
        target = node.args[0]
        if isinstance(target, ast.Constant) and type(target.value) is not str:
            fail("openFd", "open")
        v = fold(target)
        if v is None or v[0] == "l":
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
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name) and BINDS.get(stmt.targets[0].id) == 1:
            items = str_items(stmt.value)
            if items is not None:
                LITLISTS[stmt.targets[0].id] = items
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

    # a name bound once at the top to a listing and only looped over or counted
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
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name) and BINDS.get(stmt.targets[0].id) == 1:
            src = maybe_listing(stmt.value)
            if src is not None:
                LISTVARS[stmt.targets[0].id] = src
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
            visit(c)
        if DERIVED and isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            nm = node.targets[0].id
            if BINDS.get(nm) == 1 and nm not in FOLDED:
                v = fold(node.value)
                if v is not None:
                    FOLDED[nm] = v
                    DERIVED[-1].append(nm)

    visit(tree)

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
        out = analyze(src)
    except Problem as p:
        out = {"ok": False, "code": p.code, "detail": p.detail}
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

interface RawOk {
	ok: true;
	reads: string[];
	lists: string[];
	writes: string[];
	patterns: string[];
	trees: string[];
	walked: string[];
	dbs: string[];
	whileSeen: boolean;
	imports: string[];
	closure: string[];
}
type Raw = RawOk | { ok: false; problem: string };

const cache = new Map<string, Raw>();
const CACHE_LIMIT = 256;

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function problemFromCode(code: string, detail: string): string {
	const fn = (PYTHON_PROBLEMS as Record<string, ((d: string) => string) | undefined>)[code];
	return fn ? fn(detail) : PYTHON_PROBLEMS.analyzer(`${code} ${detail}`);
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

function isExecutable(file: string): boolean {
	try {
		if (!statSync(file).isFile()) return false;
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Resolution outcome: a path, or the problem that refuses it. */
type Resolved = { path: string } | { problem: string };

const ABS_PATH_RE = /^\/[A-Za-z0-9_./-]+$/;

function resolveInterpreter(name: string, pathEnv: string, runDir: string): Resolved {
	if (name.includes("/")) {
		if (!ABS_PATH_RE.test(name) || name.split("/").includes("..")) return { problem: PYTHON_PROBLEMS.badInterpreter(name) };
		return isExecutable(name) ? { path: name } : { problem: PYTHON_PROBLEMS.noInterpreter(name) };
	}
	if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === "..") return { problem: PYTHON_PROBLEMS.badInterpreter(name) };
	for (const dir of pathEnv.split(":")) {
		// Only an absolute entry outside the run directory is trusted. An unsafe entry that holds
		// the interpreter refuses the call; one that does not is skipped.
		const unsafe = !isAbsolute(dir) || inside(resolve(dir), runDir) || inside(realOr(dir), realOr(runDir));
		const file = join(dir === "" ? "." : dir, name);
		if (!isExecutable(unsafe ? resolve(runDir, file) : file)) continue;
		return unsafe ? { problem: PYTHON_PROBLEMS.unsafeInterpreter(file) } : { path: file };
	}
	return { problem: PYTHON_PROBLEMS.noInterpreter(name) };
}

const versionCache = new Map<string, string | { problem: string }>();

/** Asks the interpreter for its version. Cached per file identity: the probe costs a process. */
function interpreterVersion(interpreter: string, pathEnv: string, timeoutMs: number): string | { problem: string } {
	let id: string;
	try {
		const st = statSync(interpreter);
		id = [realpathSync(interpreter), st.mtimeMs, st.size].join("\0");
	} catch {
		return { problem: PYTHON_PROBLEMS.noInterpreter(interpreter) };
	}
	const hit = versionCache.get(id);
	if (hit !== undefined) return hit;
	let answer: string | { problem: string };
	const r = spawnSync(interpreter, ["-I", "-S", "-c", 'import sys; print(sys.version_info[0], sys.version.replace(chr(10), " "))'], {
		timeout: timeoutMs,
		env: { PATH: pathEnv, LC_ALL: "C" },
		cwd: tmpdir(),
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
		maxBuffer: 64 * 1024,
	});
	const out = (r.stdout ?? "").trim();
	if (r.error || r.status !== 0) {
		answer = { problem: PYTHON_PROBLEMS.notPython3("it could not report its version") };
	} else if (!/^3 [ -~]{1,200}$/.test(out)) {
		answer = { problem: PYTHON_PROBLEMS.notPython3(out.slice(0, 80) || "no version reported") };
	} else {
		answer = out;
	}
	if (versionCache.size >= CACHE_LIMIT) versionCache.clear();
	versionCache.set(id, answer);
	return answer;
}

function realOr(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function inside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	// `..venv` is an ordinary child: only a whole `..` component leaves the parent
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function runAnalyzer(
	script: string,
	interpreter: string,
	scratch: string,
	sharedBases: string,
	runDir: string,
	pathEnv: string,
	timeoutMs: number,
	allowWhile: boolean,
	stdinData: boolean,
	argv: string,
): Raw {
	// Neutral, empty cwd: the analyzer imports allowed modules and must never see the run dir.
	let neutral: string;
	try {
		neutral = mkdtempSync(join(tmpdir(), "pi-keeper-pyan-"));
	} catch (e) {
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed((e as Error).message.slice(0, 200)) };
	}
	let result;
	try {
		result = spawnSync(
			interpreter,
			["-I", "-S", "-c", ANALYZER_SOURCE, scratch, runDir, allowWhile ? "1" : "0", sharedBases, stdinData ? "1" : "0", argv],
			{
				input: script,
				timeout: timeoutMs,
				env: { PATH: pathEnv, LC_ALL: "C" },
				cwd: neutral,
				stdio: ["pipe", "pipe", "pipe"],
				encoding: "utf8",
				maxBuffer: 4 * 1024 * 1024,
			},
		);
	} finally {
		try {
			rmSync(neutral, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		if (code === "ETIMEDOUT") return { ok: false, problem: PYTHON_PROBLEMS.timeout() };
		if (code === "ENOENT" || code === "EACCES") return { ok: false, problem: PYTHON_PROBLEMS.noInterpreter(interpreter) };
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed(result.error.message) };
	}
	if (result.status !== 0) {
		const detail = (result.stderr || `exit ${result.status ?? result.signal}`).trim().split("\n").pop() ?? "";
		return { ok: false, problem: PYTHON_PROBLEMS.interpreterFailed(detail.slice(0, 200)) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
	}
	if (typeof parsed !== "object" || parsed === null) return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
	const o = parsed as Record<string, unknown>;
	if (o.ok === false && typeof o.code === "string") {
		return { ok: false, problem: problemFromCode(o.code, typeof o.detail === "string" ? o.detail : "") };
	}
	if (
		o.ok === true &&
		isStringArray(o.reads) &&
		isStringArray(o.lists) &&
		isStringArray(o.writes) &&
		isStringArray(o.patterns) &&
		isStringArray(o.trees) &&
		isStringArray(o.walked) &&
		isStringArray(o.dbs) &&
		typeof o.whileSeen === "boolean" &&
		isStringArray(o.imports) &&
		isStringArray(o.closure)
	) {
		return {
			ok: true,
			reads: o.reads,
			lists: o.lists,
			writes: o.writes,
			patterns: o.patterns,
			trees: o.trees,
			walked: o.walked,
			dbs: o.dbs,
			whileSeen: o.whileSeen,
			imports: o.imports,
			closure: o.closure,
		};
	}
	return { ok: false, problem: PYTHON_PROBLEMS.badOutput() };
}

/** Names python would import from the run directory before the real module. */
function shadowProblem(runDir: string, names: ReadonlySet<string>): string | undefined {
	let entries;
	try {
		entries = readdirSync(runDir, { withFileTypes: true });
	} catch {
		return PYTHON_PROBLEMS.runDirUnreadable();
	}
	for (const entry of entries) {
		const n = entry.name;
		if (n === "__pycache__") continue;
		const dot = n.indexOf(".");
		const base = dot < 0 ? n : n.slice(0, dot);
		if (!names.has(base)) continue;
		const ext = dot < 0 ? "" : n.slice(dot);
		const isModuleFile = ext === ".py" || ext === ".pyc" || ext === ".pyw" || ext.endsWith(".so") || ext.endsWith(".pyd");
		if (isModuleFile || (dot < 0 && !entry.isFile())) return PYTHON_PROBLEMS.shadow(n);
	}
	return undefined;
}

/**
 * A python3 the hazard scan may parse with: the first on an absolute PATH entry outside the run directory
 * (never the project's own venv, which agents can write). The script is only parsed, so it need not be the
 * interpreter the command names.
 */
export function hazardInterpreter(pathEnv: string, runDir: string): string | undefined {
	const dir = resolve(runDir);
	for (const entry of pathEnv.split(":")) {
		if (!isAbsolute(entry)) continue;
		const file = join(entry, "python3");
		if (!isExecutable(file)) continue;
		const real = realOr(file);
		if (inside(file, dir) || inside(real, realOr(dir)) || isKeeperTempPath(file) || isKeeperTempPath(real)) continue;
		return file;
	}
	return undefined;
}

export function analyzePythonScript(script: string, options: AnalyzeOptions): PythonVerdict {
	for (const key of Object.keys(options.env)) {
		if (key.startsWith("PYTHON")) return { ok: false, problem: PYTHON_PROBLEMS.pythonEnv(key) };
	}
	const runDir = resolve(options.runDir);
	const moduleDir = resolve(options.moduleDir ?? options.runDir);
	const scratch = options.scratch ? resolve(options.scratch) : "";
	const pathEnv = options.env.PATH ?? "";
	const wanted = options.python ?? "python3";
	if (hasCodingCookieOrBom(script)) return { ok: false, problem: PYTHON_PROBLEMS.codingCookie() };
	const session = resolve(options.sessionDir ?? options.runDir);
	let resolved = resolveInterpreter(wanted, pathEnv, runDir);
	// a relative PATH entry is looked up where the script runs; an entry inside the session cwd is unsafe from anywhere
	if (session !== runDir && !("problem" in resolved)) {
		const here = resolveInterpreter(wanted, pathEnv, session);
		if ("problem" in here) resolved = here;
	}
	if ("problem" in resolved) return { ok: false, problem: resolved.problem };
	const interpreter = resolved.path;
	const realInterpreter = realOr(interpreter);
	const inTree = (dir: string) =>
		!!dir && (inside(interpreter, dir) || inside(realInterpreter, dir) || inside(realInterpreter, realOr(dir)));
	// Plain python3 through PATH keeps its old behaviour, shims included; every other name is stricter.
	const shim = wanted !== "python3" && [interpreter, realInterpreter].some((p) => p.split("/").includes("shims"));
	if (
		inTree(runDir) ||
		inTree(moduleDir) ||
		inTree(session) ||
		inTree(scratch) ||
		shim ||
		isKeeperTempPath(interpreter) ||
		isKeeperTempPath(realInterpreter)
	)
		return { ok: false, problem: PYTHON_PROBLEMS.unsafeInterpreter(interpreter) };
	const timeoutMs = options.timeoutMs ?? 2000;
	const version = interpreterVersion(interpreter, pathEnv, Math.max(timeoutMs, 2000));
	if (typeof version !== "string") return { ok: false, problem: version.problem };

	const allowWhile = options.allowWhile === true;
	const stdinData = options.stdinData === true;
	const sharedBases = options.shared === true ? [...new Set(["/tmp", tmpdir(), realOr("/tmp"), realOr(tmpdir())])].join("\n") : "";
	const argv = options.argv === undefined ? "" : JSON.stringify(options.argv);
	const key = [
		createHash("sha256").update(script).digest("hex"),
		realInterpreter,
		version,
		scratch,
		sharedBases,
		runDir,
		allowWhile ? "while" : "",
		stdinData ? "stdin" : "",
		argv,
	].join("\0");
	let raw = cache.get(key);
	if (!raw) {
		raw = runAnalyzer(script, interpreter, scratch, sharedBases, runDir, pathEnv, timeoutMs, allowWhile, stdinData, argv);
		if (cache.size >= CACHE_LIMIT) cache.clear();
		cache.set(key, raw);
	}
	if (!raw.ok) return { ok: false, problem: raw.problem };

	// The directory can change between calls, so the shadow check is never cached.
	const names = new Set<string>(raw.closure);
	const shadow = shadowProblem(moduleDir, names);
	if (shadow) return { ok: false, problem: shadow };
	const base = (name: string): string => name.split(".")[0] ?? name;
	const made = options.created?.find((name) => names.has(base(name)));
	if (made !== undefined) return { ok: false, problem: PYTHON_PROBLEMS.shadow(made) };
	// a module the script writes next to itself and then loads
	for (const path of raw.writes) {
		for (const [file, dir] of [
			[resolve(runDir, path), moduleDir],
			[realOr(dirname(resolve(runDir, path))) + sep + path.split("/").pop(), realOr(moduleDir)],
		] as const) {
			const rel = relative(dir, file);
			if (inside(file, dir) && names.has(base(rel.split(sep)[0] ?? ""))) return { ok: false, problem: PYTHON_PROBLEMS.writesModule(path) };
		}
	}
	// connecting to a missing database creates it. Never cached, like the shadow check.
	const missing = raw.dbs.find((path) => !isFile(resolve(runDir, path)));
	if (missing !== undefined) return { ok: false, problem: PYTHON_PROBLEMS.noDatabase(missing) };
	if (raw.whileSeen) return { ok: false, problem: PYTHON_PROBLEMS.whileNeedsGrant() };
	const effects: PythonEffects = { reads: [...raw.reads], lists: [...raw.lists], writes: [...raw.writes] };
	if (raw.patterns.length > 0) effects.patterns = [...raw.patterns];
	if (raw.trees.length > 0) effects.trees = [...raw.trees];
	if (raw.walked.length > 0) effects.walked = [...raw.walked];
	return { ok: true, effects, imports: [...raw.imports] };
}
