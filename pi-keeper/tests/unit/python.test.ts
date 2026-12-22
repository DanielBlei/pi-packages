/**
 * Tests for the static python analyzer. Synthetic scripts only. Run: npm test
 * The file is skipped when python3 is missing.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzePythonScript, PYTHON_PROBLEMS, type AnalyzeOptions } from "../../extensions/python.ts";

const hasPython = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasPython ? false : "python3 is not installed";

const root = mkdtempSync(join(tmpdir(), "pk-pytest-"));
const runDir = join(root, "run");
const scratch = join(root, "scratch");
mkdirSync(runDir);
mkdirSync(scratch);
mkdirSync(join(runDir, "data"));
after(() => rmSync(root, { recursive: true, force: true }));

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const opts = (extra: Partial<AnalyzeOptions> = {}): AnalyzeOptions => ({ runDir, scratch, env, ...extra });
const src = (...lines: string[]) => lines.join("\n") + "\n";

function pass(script: string, extra: Partial<AnalyzeOptions> = {}) {
	const verdict = analyzePythonScript(script, opts(extra));
	assert.ok(verdict.ok, verdict.ok ? "" : verdict.problem);
	return verdict;
}
function refuse(script: string, problem: string, extra: Partial<AnalyzeOptions> = {}) {
	const verdict = analyzePythonScript(script, opts(extra));
	assert.ok(!verdict.ok, "expected a problem");
	if (!verdict.ok) assert.equal(verdict.problem, problem);
}

// ---- scripts an agent would write ------------------------------------------------------

test("for loop over json.load(open(...)) printing counts", { skip }, () => {
	const v = pass(
		src("import json", 'data = json.load(open("data/a.json"))', "for key, rows in data.items():", "    print(key, len(rows))"),
	);
	assert.deepEqual(v.effects, { reads: ["data/a.json"], lists: [], writes: [] });
	assert.deepEqual(v.imports, ["json"]);
});

test("with open + for line + re.search + print", { skip }, () => {
	const v = pass(
		src(
			"import re",
			'with open("logs/app.log") as fh:',
			"    for line in fh:",
			'        if re.search("ERROR", line):',
			"            print(line.strip())",
		),
	);
	assert.deepEqual(v.effects, { reads: ["logs/app.log"], lists: [], writes: [] });
});

test("Counter over csv.DictReader rows with f-string prints", { skip }, () => {
	const v = pass(
		src(
			"import csv",
			"from collections import Counter",
			'with open("data/rows.csv", newline="") as fh:',
			'    counts = Counter(row["kind"] for row in csv.DictReader(fh))',
			"for kind, n in counts.most_common():",
			'    print(f"{kind}: {n}")',
		),
	);
	assert.deepEqual(v.effects, { reads: ["data/rows.csv"], lists: [], writes: [] });
	assert.deepEqual(v.imports, ["collections", "csv"]);
});

test("sorted with a lambda key", { skip }, () => {
	const v = pass(src('rows = [{"n": 3}, {"n": 1}]', 'for r in sorted(rows, key=lambda r: r["n"]):', '    print(r["n"])'));
	assert.deepEqual(v.effects, { reads: [], lists: [], writes: [] });
});

test("glob.glob lists a literal pattern", { skip }, () => {
	const v = pass(src("import glob", 'names = glob.glob("data/*.json")', "print(len(names))"));
	assert.deepEqual(v.effects, { reads: [], lists: ["data/*.json"], writes: [] });
});

test("pathlib read_text", { skip }, () => {
	const v = pass(src("from pathlib import Path", 'lines = Path("README.md").read_text().splitlines()', "print(len(lines))"));
	assert.deepEqual(v.effects, { reads: ["README.md"], lists: [], writes: [] });
});

test("pathlib glob and iterdir list", { skip }, () => {
	const v = pass(
		src("from pathlib import Path", 'base = Path("data")', 'print(len(list(base.glob("*.json"))))', "print(len(list(base.iterdir())))"),
	);
	assert.deepEqual(v.effects, { reads: [], lists: ["data/*.json", "data"], writes: [] });
});

test("a summary written into the scratch dir", { skip }, () => {
	const out = `${scratch}/out.txt`;
	const v = pass(src("total = 3", `with open("${out}", "w") as out:`, '    out.write(f"total={total}\\n")', '    print("done", file=out)'));
	assert.deepEqual(v.effects, { reads: [], lists: [], writes: [out] });
});

test("literals fold through variables, concatenation, f-strings and os.path.join", { skip }, () => {
	const v = pass(
		src(
			"import os",
			'SRC = "data"',
			'NAME = "a"',
			'one = open(SRC + "/" + NAME + ".json")',
			'two = open(f"{SRC}/b.json")',
			'three = open(os.path.join(SRC, "c.json"))',
			"print(os.path.basename(SRC))",
		),
	);
	assert.deepEqual(v.effects.reads, ["data/a.json", "data/b.json", "data/c.json"]);
});

test("csv.writer and json.dump into the scratch dir", { skip }, () => {
	const v = pass(
		src(
			"import csv, json",
			`with open("${scratch}/o.csv", "w", newline="") as fh:`,
			"    w = csv.writer(fh)",
			'    w.writerow(["a", 1])',
			`with open("${scratch}/o.json", "w") as fj:`,
			"    json.dump({}, fj)",
		),
	);
	assert.deepEqual(v.effects.writes, [`${scratch}/o.csv`, `${scratch}/o.json`]);
});

test("verdicts are cached and stay equal", { skip }, () => {
	const script = src("import json", 'print(json.dumps({"a": 1}))');
	assert.deepEqual(pass(script), pass(script));
});

// ---- near-misses -----------------------------------------------------------------------

test("unknown imports", { skip }, () => {
	refuse(src("import requests"), PYTHON_PROBLEMS.unknownImport("requests"));
	refuse(src("import pandas as pd"), PYTHON_PROBLEMS.unknownImport("pandas"));
	refuse(src("import subprocess"), PYTHON_PROBLEMS.unknownImport("subprocess"));
	refuse(src("import importlib"), PYTHON_PROBLEMS.unknownImport("importlib"));
	refuse(src("from subprocess import run"), PYTHON_PROBLEMS.unknownImport("subprocess"));
	refuse(src("from os import *"), PYTHON_PROBLEMS.starImport("os"));
	refuse(src("from os import system"), PYTHON_PROBLEMS.unknownAttribute("os.system"));
});

test("os and sys attributes off the allow-list", { skip }, () => {
	refuse(src("import os", 'os.system("ls")'), PYTHON_PROBLEMS.unknownAttribute("os.system"));
	refuse(src("import os", "print(os.environ)"), PYTHON_PROBLEMS.unknownAttribute("os.environ"));
	refuse(src("import os", 'print(os.getenv("HOME"))'), PYTHON_PROBLEMS.unknownAttribute("os.getenv"));
	refuse(src("import sys", "print(sys.argv)"), PYTHON_PROBLEMS.unknownAttribute("sys.argv"));
	refuse(src("import sys", "print(sys.stdin.read())"), PYTHON_PROBLEMS.unknownAttribute("sys.stdin"));
	refuse(src("import time", "time.sleep(1)"), PYTHON_PROBLEMS.unknownAttribute("time.sleep"));
});

test("a path from a loop is not a literal", { skip }, () => {
	refuse(src("names = input_names()", "for name in names:", "    print(open(name).read())"), PYTHON_PROBLEMS.notAllowed("input_names"));
	refuse(src("for name, n in [('a', 1)]:", "    print(open(name).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
	refuse(src("import os", 'for name in os.listdir("data"):', "    print(open(name).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
	refuse(src('p = "a"', 'p = "b"', "print(open(p).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
});

test("open: writes outside scratch, odd modes, file descriptors", { skip }, () => {
	refuse(src('open("x.txt", "w").write("a")'), PYTHON_PROBLEMS.writeOutsideScratch("x.txt"));
	refuse(src(`open("${scratch}/../x.txt", "w").write("a")`), PYTHON_PROBLEMS.writeOutsideScratch(`${scratch}/../x.txt`));
	refuse(src('open("a.txt", "r+")'), PYTHON_PROBLEMS.openMode("r+"));
	refuse(src('open("a.txt", "w+")'), PYTHON_PROBLEMS.openMode("w+"));
	refuse(src("open(0)"), PYTHON_PROBLEMS.openFd());
	refuse(src("x = open", 'print(x("a"))'), PYTHON_PROBLEMS.effectRef("open"));
	refuse(src('open("a.txt", "w")'), PYTHON_PROBLEMS.writeOutsideScratch("a.txt"), { scratch: undefined });
});

test("write needs a scratch handle", { skip }, () => {
	refuse(src('fh = open("a.txt")', 'fh.write("x")'), PYTHON_PROBLEMS.writeHandle("write"));
});

test("eval, __import__, getattr, input", { skip }, () => {
	refuse(src('eval("1")'), PYTHON_PROBLEMS.forbiddenName("eval"));
	refuse(src('__import__("os")'), PYTHON_PROBLEMS.dunder("__import__"));
	refuse(src('getattr(str, "upper")'), PYTHON_PROBLEMS.forbiddenName("getattr"));
	refuse(src("input()"), PYTHON_PROBLEMS.forbiddenName("input"));
	refuse(src("x = [].__class__"), PYTHON_PROBLEMS.dunder("__class__"));
});

test("methods off the allow-list", { skip }, () => {
	refuse(src("rows = []", 'rows.to_csv("o.csv")'), PYTHON_PROBLEMS.unknownMethod("to_csv"));
	refuse(src("rows = []", "rows.remove(1)"), PYTHON_PROBLEMS.unknownMethod("remove"));
	refuse(src("from pathlib import Path", 'Path("a").unlink()'), PYTHON_PROBLEMS.unknownMethod("unlink"));
	refuse(src("from pathlib import Path", 'Path("a").rename("b")'), PYTHON_PROBLEMS.unknownMethod("rename"));
	refuse(src("from pathlib import Path", 'Path("a").replace("b")'), PYTHON_PROBLEMS.unknownMethod("replace"));
	refuse(src("from pathlib import Path", 'Path("a").write_text("b")'), PYTHON_PROBLEMS.unknownMethod("write_text"));
});

test("recursion that is still refused", { skip }, () => {
	refuse(src("import glob", 'glob.glob("data/**/*.json")'), PYTHON_PROBLEMS.recursion("data/**/*.json"));
	refuse(src("import glob", 'glob.glob("data/*.json", recursive=True)'), PYTHON_PROBLEMS.recursion("glob.glob recursive"));
	refuse(src("import os", 'for r in os.fwalk("."):', "    print(r)"), PYTHON_PROBLEMS.recursion("os.fwalk"));
	refuse(src("from pathlib import Path", 'for r in Path(".").walk():', "    print(r)"), PYTHON_PROBLEMS.recursion("walk"));
	refuse(src("from pathlib import Path", 'Path(".").glob("a/**/b")'), PYTHON_PROBLEMS.recursion("a/**/b"));
	// a directory part in the pattern could step through a symlinked directory
	refuse(src("from pathlib import Path", 'Path(".").rglob("link/*")'), PYTHON_PROBLEMS.badPattern("link/*"));
	refuse(src("from pathlib import Path", 'Path(".").glob("**/link/*")'), PYTHON_PROBLEMS.recursion("**/link/*"));
	refuse(src("from pathlib import Path", 'Path(".").rglob("..")'), PYTHON_PROBLEMS.badPattern(".."));
	refuse(src("from pathlib import Path", 'Path("../..").rglob("*")'), PYTHON_PROBLEMS.badPattern("../.."));
	refuse(src("from pathlib import Path", 'Path(".").rglob("*", recurse_symlinks=True)'), PYTHON_PROBLEMS.badArgs("rglob"));
	refuse(src("import os", 'for r, d, f in os.walk(".", followlinks=True):', "    print(r)"), PYTHON_PROBLEMS.badArgs("os.walk"));
	refuse(src("import os", "d = input"), PYTHON_PROBLEMS.forbiddenName("input"));
	refuse(src("import os", "w = os.walk"), PYTHON_PROBLEMS.effectRef("os.walk"));
	refuse(src("from pathlib import Path", "import sys", "Path(sys.stdout.name).rglob('*')"), PYTHON_PROBLEMS.pathNotLiteral("rglob"));
	refuse(src("import os", "for r, d, f in os.walk(os.sep):", "    print(r)"), PYTHON_PROBLEMS.pathNotLiteral("os.walk"));
});

test("recursive name listing reports its root and nothing else", { skip }, () => {
	const cases: [string, string[]][] = [
		[
			src("from pathlib import Path", "from collections import Counter", 'print(Counter(str(p.parent) for p in Path(".").rglob("*.py")))'),
			["."],
		],
		[src("from pathlib import Path", 'print(*Path(".").rglob("*.json"), sep="\\n")'), ["."]],
		[src("from pathlib import Path", 'print(sorted(Path("data").glob("**/*.json")))'), ["data"]],
		[
			src(
				"from pathlib import Path",
				'print([p.relative_to("data").as_posix() for p in Path("data").rglob("*") if p.is_file() and ".git" not in p.parts])',
			),
			["data"],
		],
		[
			src(
				"from pathlib import Path",
				'for p in sorted(Path("data").rglob("*")):',
				"    if p.is_dir() or p.exists():",
				"        print(p.name, p.suffix, p.stem)",
			),
			["data"],
		],
		[
			src(
				"import os",
				'for root, dirs, files in os.walk("data"):',
				'    dirs[:] = [d for d in dirs if d != "node_modules"]',
				"    for f in files:",
				"        print(os.path.relpath(os.path.join(root, f)), os.path.splitext(f)[1])",
			),
			["data"],
		],
		[src("from os import walk", 'print(sum(len(f) for r, d, f in walk("data")))'), ["data"]],
	];
	for (const [script, trees] of cases) {
		const v = pass(script);
		assert.deepEqual(v.effects, { reads: [], lists: [], writes: [], trees }, script);
	}
});

test("what a recursive listing yields can never be opened, written, renamed or deleted", { skip }, () => {
	const each = (body: string, problem: string) =>
		refuse(src("import os", "from pathlib import Path", 'for p in Path("data").rglob("*"):', `    ${body}`), problem);
	each("print(p.read_text())", PYTHON_PROBLEMS.pathNotLiteral("read_text"));
	each("print(p.read_bytes())", PYTHON_PROBLEMS.pathNotLiteral("read_bytes"));
	each("print(p.open())", PYTHON_PROBLEMS.pathNotLiteral("open"));
	each("print(open(p).read())", PYTHON_PROBLEMS.pathNotLiteral("open"));
	each("print(open(str(p)).read())", PYTHON_PROBLEMS.pathNotLiteral("open"));
	each("print(os.path.getsize(p))", PYTHON_PROBLEMS.pathNotLiteral("os.path.getsize"));
	each("print(p.stat().st_size)", PYTHON_PROBLEMS.unknownAttribute("st_size"));
	each("p.unlink()", PYTHON_PROBLEMS.unknownMethod("unlink"));
	each('p.rename("x")', PYTHON_PROBLEMS.unknownMethod("rename"));
	each('p.replace("x")', PYTHON_PROBLEMS.unknownMethod("replace"));
	each('p.replace(*["x"], *[])', PYTHON_PROBLEMS.splat("replace"));
	each('p.write_text("x")', PYTHON_PROBLEMS.unknownMethod("write_text"));
	each("print(p.parent.iterdir())", PYTHON_PROBLEMS.pathNotLiteral("iterdir"));
	refuse(
		src("import os", 'for r, d, f in os.walk("data"):', "    for n in f:", "        print(open(os.path.join(r, n)).read())"),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	// is_file and friends are allowed only on what a recursive listing yields, in every binding of the name
	refuse(
		src(
			"from pathlib import Path",
			'for p in Path("data").rglob("*"):',
			"    pass",
			'for p in ["/etc/hosts"]:',
			"    print(Path(p).is_file())",
		),
		PYTHON_PROBLEMS.pathNotLiteral("is_file"),
	);
	refuse(src("rows = []", "for p in rows:", "    print(p.is_file())"), PYTHON_PROBLEMS.pathNotLiteral("is_file"));
});

test("replace with starred arguments is refused: Path.replace would rename", { skip }, () => {
	refuse(src("from pathlib import Path", 'Path("a").replace(*["b"], *[])'), PYTHON_PROBLEMS.splat("replace"));
	pass(src('print("a".replace("a", "b"))'));
});

test("ast parses a file it has read, and nothing more", { skip }, () => {
	const v = pass(
		src(
			"import ast",
			't = ast.parse(open("a.py").read())',
			"for n in ast.walk(t):",
			"    if isinstance(n, (ast.FunctionDef, ast.ClassDef)):",
			"        print(n.name, n.lineno, n.end_lineno, [a.arg for a in n.args.args], ast.get_docstring(n))",
			"    elif isinstance(n, ast.Call) and isinstance(n.func, ast.Name):",
			"        print(n.func.id, ast.dump(n), ast.unparse(n))",
			"    elif isinstance(n, ast.ImportFrom):",
			"        print(n.module, [a.name for a in n.names])",
			"print(len(t.body), ast.literal_eval('[1]'), [c for c in ast.iter_child_nodes(t)])",
		),
	);
	assert.deepEqual(v.effects, { reads: ["a.py"], lists: [], writes: [] });
	refuse(src("import ast", 'compile(ast.parse("1"), "x", "exec")'), PYTHON_PROBLEMS.forbiddenName("compile"));
	refuse(src("import ast", "ast.NodeVisitor()"), PYTHON_PROBLEMS.unknownAttribute("ast.NodeVisitor"));
	refuse(src("import ast", "ast.fix_missing_locations(1)"), PYTHON_PROBLEMS.unknownAttribute("ast.fix_missing_locations"));
	// the node attributes are allowed only in a script that imports ast
	refuse(src("x = 1", "print(x.lineno)"), PYTHON_PROBLEMS.unknownAttribute("lineno"));
});

test("tomllib reads a literal file", { skip }, () => {
	const v = pass(
		src("import tomllib", 'with open("pyproject.toml", "rb") as f:', '    print(tomllib.load(f).keys(), tomllib.loads("a = 1"))'),
	);
	assert.deepEqual(v.effects, { reads: ["pyproject.toml"], lists: [], writes: [] });
});

test("a local ast.py or tomllib.py shadows the module", { skip }, () => {
	for (const name of ["ast", "tomllib"]) {
		const dir = mkdtempSync(join(root, "shadow-"));
		writeFileSync(join(dir, `${name}.py`), "x = 1\n");
		refuse(src(`import ${name}`), PYTHON_PROBLEMS.shadow(`${name}.py`), { runDir: dir });
	}
});

test("nothing runs or is imported from a pi-keeper temp dir, which agents write unasked", { skip }, () => {
	const shared = mkdtempSync(join(tmpdir(), "pi-keeper-planted-"));
	try {
		const planted = join(shared, "python3");
		writeFileSync(planted, '#!/bin/sh\ntouch "$(dirname "$0")/ran"\n');
		chmodSync(planted, 0o755);
		refuse(src("print(1)"), PYTHON_PROBLEMS.unsafeInterpreter(planted), { python: planted });
		assert.equal(existsSync(join(shared, "ran")), false, "the planted interpreter was never started");
		// a run there is judged by what it could load (the shadow check)
		pass(src("import json"), { runDir: shared });
		writeFileSync(join(shared, "json.py"), "");
		refuse(src("import json"), PYTHON_PROBLEMS.shadow("json.py"), { runDir: shared });
		refuse(src("import json"), PYTHON_PROBLEMS.shadow("json.py"), { moduleDir: shared });
		refuse(src("import json"), PYTHON_PROBLEMS.shadow("json.py"), { created: ["json.py"] });
		// a literal write there passes the analyzer only where shared dirs are allowed; the rules judge the path
		const script = src(`open("${shared}/o", "w").write("x")`);
		assert.deepEqual(pass(script, { shared: true }).effects.writes, [`${shared}/o`]);
		refuse(script, PYTHON_PROBLEMS.writeOutsideScratch(`${shared}/o`));
	} finally {
		rmSync(shared, { recursive: true, force: true });
	}
});

test("stdin and argv paths", { skip }, () => {
	refuse(src("import sys", "print(sys.stdin.read())"), PYTHON_PROBLEMS.unknownAttribute("sys.stdin"));
	refuse(src("name = input()", "print(open(name).read())"), PYTHON_PROBLEMS.forbiddenName("input"));
});

test("rebinding and module values", { skip }, () => {
	refuse(src("open = print"), PYTHON_PROBLEMS.rebinding("open"));
	refuse(src("import os", "o = os", 'o.system("ls")'), PYTHON_PROBLEMS.moduleValue("os"));
	refuse(src("import os", "os.path = None"), PYTHON_PROBLEMS.attrStore("path"));
	refuse(src("import json", "json = 1"), PYTHON_PROBLEMS.rebinding("json"));
});

test("syntax outside the allow-list", { skip }, () => {
	refuse(src("class A:", "    pass"), PYTHON_PROBLEMS.unsupportedSyntax("ClassDef"));
	refuse(src("global x"), PYTHON_PROBLEMS.unsupportedSyntax("Global"));
	refuse(src("print(**{})"), PYTHON_PROBLEMS.kwSplat());
});

test("a syntax error", { skip }, () => {
	const v = analyzePythonScript("def (:\n", opts());
	assert.ok(!v.ok);
	if (!v.ok) assert.match(v.problem, /^python: syntax error: /);
});

// ---- environment -----------------------------------------------------------------------

test("PYTHONPATH in env", { skip }, () => {
	refuse(src("print(1)"), PYTHON_PROBLEMS.pythonEnv("PYTHONPATH"), { env: { ...env, PYTHONPATH: "/tmp/x" } });
	refuse(src("print(1)"), PYTHON_PROBLEMS.pythonEnv("PYTHONSTARTUP"), { env: { ...env, PYTHONSTARTUP: undefined } });
});

test("a script in scratch may not write what it could import", { skip }, () => {
	pass(src("print(1)"), { runDir: scratch });
	refuse(src(`open("${scratch}/json.py", "w").write("x")`, "import json"), PYTHON_PROBLEMS.writesModule(`${scratch}/json.py`), {
		runDir: scratch,
	});
	pass(src(`open("${scratch}/out.txt", "w").write("x")`), { runDir: scratch });
});

test("a module shadowed in runDir", { skip }, () => {
	const dir = mkdtempSync(join(root, "shadow-"));
	const script = src("import json", "print(json.dumps(1))");
	pass(script, { runDir: dir });
	writeFileSync(join(dir, "json.py"), "");
	refuse(script, PYTHON_PROBLEMS.shadow("json.py"), { runDir: dir });
	rmSync(join(dir, "json.py"));
	mkdirSync(join(dir, "re"));
	refuse(script, PYTHON_PROBLEMS.shadow("re"), { runDir: dir });
	rmSync(join(dir, "re"), { recursive: true });
	writeFileSync(join(dir, "json.cpython-312-x86_64-linux-gnu.so"), "");
	refuse(script, PYTHON_PROBLEMS.shadow("json.cpython-312-x86_64-linux-gnu.so"), { runDir: dir });
});

test("stdlib-named folders that the run does not import are fine", { skip }, () => {
	const dir = mkdtempSync(join(root, "folders-"));
	mkdirSync(join(dir, "test"));
	mkdirSync(join(dir, "code"));
	pass(src("import json, csv, re", "print(re.escape(json.dumps(1)))"), { runDir: dir });
});

test("a transitive import is shadowed too", { skip }, () => {
	const dir = mkdtempSync(join(root, "transitive-"));
	const script = src("import json", "print(json.dumps(1))");
	writeFileSync(join(dir, "re.py"), "");
	refuse(script, PYTHON_PROBLEMS.shadow("re.py"), { runDir: dir });
	rmSync(join(dir, "re.py"));
	writeFileSync(join(dir, "codecs.py"), "");
	refuse(script, PYTHON_PROBLEMS.shadow("codecs.py"), { runDir: dir });
});

test("sitecustomize in the run dir refuses any script", { skip }, () => {
	const dir = mkdtempSync(join(root, "site-"));
	writeFileSync(join(dir, "sitecustomize.py"), "");
	refuse(src("print(1)"), PYTHON_PROBLEMS.shadow("sitecustomize.py"), { runDir: dir });
});

test("types.py refuses a script whose imports load types", { skip }, () => {
	const dir = mkdtempSync(join(root, "types-"));
	writeFileSync(join(dir, "types.py"), "");
	refuse(src("import functools", "print(functools.reduce(max, [1]))"), PYTHON_PROBLEMS.shadow("types.py"), { runDir: dir });
});

test("an unrelated stdlib-named file does not refuse", { skip }, () => {
	const dir = mkdtempSync(join(root, "unrelated-"));
	writeFileSync(join(dir, "turtle.py"), "");
	pass(src("print(1)"), { runDir: dir });
});

test("a missing interpreter", () => {
	refuse(src("print(1)"), PYTHON_PROBLEMS.noInterpreter("/nonexistent/python3"), { python: "/nonexistent/python3" });
	refuse(src("print(1)"), PYTHON_PROBLEMS.noInterpreter("python3"), { env: { PATH: "/nonexistent" } });
});

// ---- fix wave: format strings, unbounded work, device paths ---------------------------------

const FMT = PYTHON_PROBLEMS.formatString;

test("str.format cannot reach attributes: near-misses", { skip }, () => {
	const leak = '("{0._" + "_globals__[os].environ}")';
	refuse(src("import glob", `print(${leak}.format(glob.escape))`), FMT("format on a non-literal"));
	refuse(src("import glob", `s = ${leak}`, "print(s.format(glob.escape))"), FMT("format on a non-literal"));
	refuse(src("import glob", `print(("{0._" + "_globals__[os].environ}").format(glob.escape))`), FMT("format on a non-literal"));
	refuse(src('print("{0.real}".format(1))'), FMT("format"));
	refuse(src('print("{0[0]}".format([1]))'), FMT("format"));
	refuse(src('print("{!a}".format(1))'), FMT("format"));
	refuse(src('print("{:{0.real}}".format(1))'), FMT("format"));
	refuse(src('print("{".format(1))'), FMT("format"));
	refuse(src('print("{x}".format_map({"x": 1}))'), FMT("format_map"));
	refuse(src('f = "{0.real}".format', "print(f(1))"), FMT(".format used as a value"));
	refuse(src('print(list(map("{0.real}".format, [1])))'), FMT(".format used as a value"));
	refuse(src('print(str.format("{0.real}", 1))'), FMT("format on a non-literal"));
	refuse(src('print(f"{1:{2}}")'), FMT("an f-string with a computed format spec"));
	refuse(src("w = 5", 'print(f"{w:>{w}}")'), FMT("an f-string with a computed format spec"));
	refuse(src('print(format(1, "x" + "y"))'), FMT("format() with a spec that is not a literal"));
	refuse(src("print(list(map(format, [1])))"), FMT("format used as a value"));
	refuse(src('print("%(a.b)s" % {"a.b": 1})'), FMT("% formatting"));
	refuse(src('s = "%s" + "%d"', "print(s % (1, 2))"), FMT("% formatting on a non-literal"));
	refuse(src('print(("%s" + "x") % 1)'), FMT("% formatting on a non-literal"));
	refuse(src("from string import Template"), PYTHON_PROBLEMS.unknownAttribute("string.Template"));
	refuse(src("import string", 'print(string.Formatter().format("{0.real}", 1))'), FMT("format on a non-literal"));
	refuse(src("import string", "f = string.Formatter"), PYTHON_PROBLEMS.unknownAttribute("string.Formatter"));
});

test("plain formatting stays allowed", { skip }, () => {
	pass(src("a = 1", "b = 2", 'print("{} {}".format(a, b))'));
	pass(src('n = "x"', 'print("{name:>10}".format(name=n))'));
	pass(src("x = 1", 'print(f"{x:>10}")'));
	pass(src("a = 1", "b = 2", 'print("%s %d" % (a, b))'));
	pass(src("print(7 % 3)", 'print("{!r} {!s}".format(1, 2))', 'print(format(3.14159, ".2f"))', 'print("%(k)s" % {"k": 1})'));
});

test("work that may not end or may fill memory: near-misses", { skip }, () => {
	refuse(src("while True:", "    pass"), PYTHON_PROBLEMS.whileNeedsGrant());
	refuse(src("n = 3", "while n:", "    n -= 1"), PYTHON_PROBLEMS.whileNeedsGrant());
	refuse(src("import itertools", "for i in itertools.count():", "    print(i)"), PYTHON_PROBLEMS.unbounded("itertools.count"));
	refuse(src("import itertools as it", "print(it.cycle([1]))"), PYTHON_PROBLEMS.unbounded("itertools.cycle"));
	refuse(src("import itertools", "print(itertools.repeat(1, 2))"), PYTHON_PROBLEMS.unbounded("itertools.repeat"));
	refuse(src("from itertools import count"), PYTHON_PROBLEMS.unbounded("itertools.count"));
	refuse(src("x = 'a' * 10**10"), PYTHON_PROBLEMS.unbounded("a nested * expression"));
	refuse(src("print(2 ** 3)"), PYTHON_PROBLEMS.unbounded("**"));
	refuse(src("print(pow(2, 3))"), PYTHON_PROBLEMS.unbounded("pow"));
	refuse(src("x = 'a' * 10000000000"), PYTHON_PROBLEMS.unbounded("a repeat by 10000000000"));
	refuse(src("n = 5000000", "x = [0] * n"), PYTHON_PROBLEMS.unbounded("a repeat by 5000000"));
	refuse(src("a = 1", "print(a * 2 * 3)"), PYTHON_PROBLEMS.unbounded("a nested * expression"));
	refuse(src("x = 'a'", "x *= 10000000000"), PYTHON_PROBLEMS.unbounded("a repeat by 10000000000"));
});

test("huge int constants are refused anywhere", { skip }, () => {
	refuse(src("print(len(list(range(1000000000000))))"), PYTHON_PROBLEMS.unbounded("the number 1000000000000"));
	refuse(src('print("x".zfill(10000000000))'), PYTHON_PROBLEMS.unbounded("the number 10000000000"));
	refuse(src('print("x".ljust(10000000000))'), PYTHON_PROBLEMS.unbounded("the number 10000000000"));
	refuse(src('print("x".rjust(20000000))'), PYTHON_PROBLEMS.unbounded("the number 20000000"));
	refuse(src("n = 99999999999", 'print("x".center(n))'), PYTHON_PROBLEMS.unbounded("the number 99999999999"));
	pass(src("print(len(list(range(1000))))", 'print("x".zfill(8))', 'print("x".ljust(10000000))'));
});

test("bounded loops and small repeats stay allowed", { skip }, () => {
	pass(src("for i in range(10):", "    print(i)", "print('-' * 40)", "print(3 * 4)"));
});

test("device and proc paths are refused", { skip }, () => {
	for (const p of ["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/dev/../dev/stdin", "//dev/stdin", "/proc/self/environ", "/dev"]) {
		refuse(src(`print(open("${p}").read())`), PYTHON_PROBLEMS.deviceRoot(p));
	}
	refuse(src("import os", 'print(os.listdir("/proc"))'), PYTHON_PROBLEMS.deviceRoot("/proc"));
	refuse(src("import glob", 'print(glob.glob("/dev/*"))'), PYTHON_PROBLEMS.deviceRoot("/dev/*"));
	refuse(src("import glob", 'print(glob.glob("/d*/stdin"))'), PYTHON_PROBLEMS.deviceRoot("/d*/stdin"));
	refuse(src("from pathlib import Path", 'print(Path("/proc/self/fd/0").read_text())'), PYTHON_PROBLEMS.deviceRoot("/proc/self/fd/0"));
	refuse(
		src(`print(open("${scratch}/../../../../../dev/stdin").read())`),
		PYTHON_PROBLEMS.deviceRoot(`${scratch}/../../../../../dev/stdin`),
		{ runDir: "/dev" },
	);
	refuse(src('print(open("fd/0").read())'), PYTHON_PROBLEMS.deviceRoot("fd/0"), { runDir: "/proc/self" });
	refuse(src('print(open("stdin").read())'), PYTHON_PROBLEMS.deviceRoot("stdin"), { runDir: "/dev" });
});

test("/dev/null and ordinary paths stay allowed", { skip }, () => {
	pass(src('print(open("/dev/null").read())'));
	pass(src('print(open("data/a.json").read())'));
});

// ---- loops over literal lists and listings, and the while switch --------------------------

test("a literal-list loop folds the path once per value", { skip }, () => {
	const v = pass(src('for name in ["a.txt", "b.txt", "a.txt"]:', '    print(open("data/" + name).read())'));
	assert.deepEqual(v.effects, { reads: ["data/a.txt", "data/b.txt"], lists: [], writes: [] });
	pass(src('names = ("x.csv", "y.csv")', "for n in sorted(names):", '    with open(f"data/{n}") as fh:', "        print(len(fh.read()))"));
	const w = pass(src('for n in ["a", "b"]:', '    open(f"{n}.out", "r")', '    open("' + scratch + '/o.txt", "w").write(n)'));
	assert.deepEqual(w.effects.writes, [scratch + "/o.txt"]);
	// a write path derived from the value must still be inside the scratch dir
	refuse(src('for n in ["a", "b"]:', '    open(n + ".out", "w").write("x")'), PYTHON_PROBLEMS.writeOutsideScratch("a.out"));
	const ok = pass(src('for n in ["a", "b"]:', `    open("${scratch}/" + n, "w").write("x")`));
	assert.deepEqual(ok.effects.writes, [`${scratch}/a`, `${scratch}/b`]);
	// a derived name inside the loop
	const d = pass(src('for n in ["a", "b"]:', '    p = "data/" + n', "    print(open(p).read())"));
	assert.deepEqual(d.effects.reads, ["data/a", "data/b"]);
});

test("a literal-list loop: limits and rebinding fall back to a non-literal path", { skip }, () => {
	const items = (n: number) => Array.from({ length: n }, (_, i) => JSON.stringify(`f${i}`)).join(", ");
	assert.equal(pass(src(`for n in [${items(16)}]:`, '    print(open("d/" + n).read())')).effects.reads.length, 16);
	refuse(src(`for n in [${items(17)}]:`, '    print(open("d/" + n).read())'), PYTHON_PROBLEMS.pathNotLiteral("open"));
	// 8 x 8 = 64 passes, 9 x 8 = 72 does not
	const nested = (a: number, b: number) =>
		src(`for x in [${items(a)}]:`, `    for y in [${items(b)}]:`, '        print(open(x + "/" + y).read())');
	assert.equal(pass(nested(8, 8)).effects.reads.length, 64);
	refuse(nested(9, 8), PYTHON_PROBLEMS.pathNotLiteral("open"));
	// the name is rebound, or the list is mutated
	refuse(src('for n in ["a"]:', "    pass", 'n = "b"', "print(open(n).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
	refuse(
		src('names = ["a", "b"]', 'names.append("../x")', "for n in names:", "    print(open(n).read())"),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	refuse(src('names = ["a"]', 'names = ["b"]', "for n in names:", "    print(open(n).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
	refuse(src("for n in [1, 2]:", "    print(open(n).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
});

test("listing loops fold to patterns", { skip }, () => {
	const g = pass(src("import glob", 'for f in sorted(glob.glob("data/*.json")):', "    print(open(f).read())"));
	assert.deepEqual(g.effects, { reads: [], lists: ["data/*.json"], writes: [], patterns: ["data/*.json"] });
	const l = pass(src("import os", 'for n in os.listdir("data"):', '    print(os.path.getsize(os.path.join("data", n)))'));
	assert.deepEqual(l.effects, { reads: [], lists: ["data"], writes: [], patterns: ["data/*", "data/.*"] });
	const l2 = pass(
		src("import os", 'for n in os.listdir("data"):', '    p = "data/" + n', "    if os.path.isfile(p):", "        print(open(p).read())"),
	);
	assert.deepEqual(l2.effects.patterns, ["data/*", "data/.*"]);
	const pg = pass(src("from pathlib import Path", 'for p in Path("data").glob("*.json"):', "    print(p.read_text())"));
	assert.deepEqual(pg.effects.patterns, ["data/*.json", "data/.*.json"]);
	assert.deepEqual(pg.effects.lists, ["data/*.json"]);
	const it = pass(src("from pathlib import Path", 'for p in Path("data").iterdir():', "    print(open(p).read())"));
	assert.deepEqual(it.effects.patterns, ["data/*", "data/.*"]);
	const pd = pass(
		src("from pathlib import Path", "import os", 'for n in os.listdir("data"):', '    print((Path("data") / n).read_text())'),
	);
	assert.deepEqual(pd.effects.patterns, ["data/*", "data/.*"]);
	const gp = pass(src("import glob", "from pathlib import Path", 'for f in glob.iglob("data/*.json"):', "    print(Path(f).read_text())"));
	assert.deepEqual(gp.effects.patterns, ["data/*.json"]);
	// a loop that only counts needs no pattern
	assert.equal(pass(src("import glob", 'for f in glob.glob("data/*"):', "    print(f)")).effects.patterns, undefined);
	// a write into scratch with a literal path inside such a loop
	const w = pass(
		src(
			"import glob",
			'for f in glob.glob("data/*.json"):',
			"    text = open(f).read().strip()",
			`    open("${scratch}/clean.txt", "w").write(text)`,
		),
	);
	assert.deepEqual(w.effects.writes, [`${scratch}/clean.txt`]);
});

test("listing loops: refusals", { skip }, () => {
	refuse(src("import glob", 'for f in glob.glob("data/*"):', `    open(f, "w").write("x")`), PYTHON_PROBLEMS.matchWrite());
	refuse(
		src("import glob", 'for f in glob.glob("data/*"):', `    open("${scratch}/" + f, "w").write("x")`),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	refuse(
		src("from pathlib import Path", 'for p in Path("data").rglob("*"):', "    print(p.read_text())"),
		PYTHON_PROBLEMS.pathNotLiteral("read_text"),
	);
	refuse(
		src("import glob", 'for f in glob.glob("data/*", recursive=True):', "    print(open(f).read())"),
		PYTHON_PROBLEMS.recursion("glob.glob recursive"),
	);
	refuse(
		src("import glob", 'for f in glob.glob("data/**/*.json"):', "    print(open(f).read())"),
		PYTHON_PROBLEMS.recursion("data/**/*.json"),
	);
	refuse(
		src("import glob", 'for f in glob.glob("data/*.{json}"):', "    print(open(f).read())"),
		PYTHON_PROBLEMS.badPattern("data/*.{json}"),
	);
	refuse(src("import glob", 'for f in glob.glob("data/[!a]*"):', "    print(open(f).read())"), PYTHON_PROBLEMS.badPattern("data/[!a]*"));
	// pathlib's ? and [..] match a leading dot: refused; * keeps its dot variant
	for (const g of ["?env", "[.]*", "[.]git-*", "a[0-9]/*", "x/?env"]) {
		refuse(
			src("from pathlib import Path", `for p in Path("data").glob("${g}"):`, "    print(p.read_text())"),
			PYTHON_PROBLEMS.badPattern(g),
		);
	}
	assert.deepEqual(
		pass(src("from pathlib import Path", 'for p in Path("data").glob("*.json"):', "    print(p.read_text())")).effects.patterns,
		["data/*.json", "data/.*.json"],
	);
	// a .. component escapes the directory: refused in every pattern and listing form
	const up = (lines: string[], bad: string) => refuse(src(...lines), PYTHON_PROBLEMS.badPattern(bad));
	up(["import glob", 'for f in glob.glob("d/*/../../../*/*"):', "    print(open(f).read())"], "d/*/../../../*/*");
	up(["import glob", 'for f in glob.glob("../*"):', "    print(open(f).read())"], "../*");
	up(["import glob", 'print(glob.glob("../*"))'], "../*");
	up(["from pathlib import Path", 'for p in Path("data").glob("*/../../.."):', "    print(p.read_text())"], "*/../../..");
	up(["import os", 'print(os.listdir(".."))'], "..");
	up(["from pathlib import Path", 'for p in Path("../x").iterdir():', "    print(p.read_text())"], "../x");
	// the base of a joined path is the exact listing directory
	refuse(
		src("import os", 'for n in os.listdir("data"):', '    print(open(os.path.join("x/../data", n)).read())'),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	refuse(
		src("import os", 'for n in os.listdir("data"):', '    print(open("x/../data/" + n).read())'),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	refuse(
		src("from pathlib import Path", "import os", 'for n in os.listdir("data"):', '    print((Path("x/../data") / n).read_text())'),
		PYTHON_PROBLEMS.pathNotLiteral("read_text"),
	);
	up(["import os", 'for n in os.listdir("x/../data"):', '    print(open(os.path.join("x/../data", n)).read())'], "x/../data");
	// a listdir name outside its directory is no path
	refuse(src("import os", 'for n in os.listdir("data"):', "    print(open(n).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"));
	refuse(
		src("import os", 'for n in os.listdir("data"):', '    print(open(os.path.join("other", n)).read())'),
		PYTHON_PROBLEMS.pathNotLiteral("open"),
	);
	refuse(src("import os", 'for n in os.listdir("data"):', "    print(os.listdir(n))"), PYTHON_PROBLEMS.pathNotLiteral("os.listdir"));
});

test("while: needs the grant, and the grant lifts only that", { skip }, () => {
	const loop = src("n = 3", "while n:", "    n -= 1", "print(n)");
	refuse(loop, PYTHON_PROBLEMS.whileNeedsGrant());
	assert.match(PYTHON_PROBLEMS.whileNeedsGrant(), /a `while` loop may not end or may fill memory, so it needs the session option/);
	pass(loop, { allowWhile: true });
	pass(src("while True:", "    break"), { allowWhile: true });
	// another problem wins over the while
	refuse(src("import requests", "while True:", "    break"), PYTHON_PROBLEMS.unknownImport("requests"));
	refuse(src("while True:", "    break", "import requests"), PYTHON_PROBLEMS.unknownImport("requests"));
	refuse(src("while True:", "    x = 2 ** 3"), PYTHON_PROBLEMS.unbounded("**"));
	// every other rule still applies with the grant
	refuse(loop.replace("n -= 1", "n = n ** 2"), PYTHON_PROBLEMS.unbounded("**"), { allowWhile: true });
	refuse(src("while True:", '    print(open("x.txt", "w"))'), PYTHON_PROBLEMS.writeOutsideScratch("x.txt"), { allowWhile: true });
	refuse(src("while True:", "    print(open(name).read())"), PYTHON_PROBLEMS.pathNotLiteral("open"), { allowWhile: true });
	refuse(src("x = 'a' * 10000000000", "while True:", "    break"), PYTHON_PROBLEMS.unbounded("a repeat by 10000000000"), {
		allowWhile: true,
	});
	// the cache does not mix the two answers
	refuse(loop, PYTHON_PROBLEMS.whileNeedsGrant());
});

// ---- PEP 263 coding cookies and BOMs ---------------------------------------------------

const COOKIE = PYTHON_PROBLEMS.codingCookie();

test("a coding cookie or BOM is refused, whatever the line ends", { skip }, () => {
	const exploit = '# coding: utf-7\nACM=0\nx=1 +ACM- 1;import os;os.system("touch pwned.txt")\n';
	refuse(exploit, COOKIE);
	refuse("print(1)\n# coding: utf-7\nprint(2)\n", COOKIE);
	refuse("# coding: utf-8\nprint(1)\n", COOKIE);
	refuse("# coding=latin-1\nprint(1)\n", COOKIE);
	refuse("# -*- coding: utf-7 -*-\nprint(1)\n", COOKIE);
	refuse("# vim: set fileencoding=utf-7 :\nprint(1)\n", COOKIE);
	refuse("\f# coding: utf-7\nprint(1)\n", COOKIE);
	refuse("# coding: utf-7\rprint(1)\r", COOKIE);
	refuse("print(1)\r# coding: utf-7\rprint(2)\r", COOKIE);
	refuse("print(1)\r\n# coding: utf-7\r\nprint(2)\r\n", COOKIE);
	refuse("﻿print(1)\n", COOKIE);
	refuse("￾print(1)\n", COOKIE);
});

test("the word coding after line 2 is fine", { skip }, () => {
	pass(src("print(1)", "print(2)", "# coding: utf-7 is only a word here", "print(3)"));
	pass(src("print(1)", "x = 'coding: utf-7'", "print(x)"));
});

// ---- interpreter checks ----------------------------------------------------------------

const realPython = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
const bin = join(root, "bin");
mkdirSync(bin);
function fake(dir: string, name: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}
const wrapper = (dir: string, name: string) => fake(dir, name, `exec ${realPython} "$@"`);
const unsafe = (p: string) => PYTHON_PROBLEMS.unsafeInterpreter(p);

test("an interpreter inside runDir or scratch is refused", { skip }, () => {
	const inRun = wrapper(runDir, "py-in-run");
	const inScratch = wrapper(scratch, "py-in-scratch");
	for (const p of [inRun, inScratch]) refuse("print(1)\n", unsafe(p), { python: p });
});

test("an absolute interpreter path with .., odd characters or no leading slash is refused", { skip }, () => {
	wrapper(bin, "py-dots");
	const p = join(bin, "..", "bin", "py-dots");
	const dots = `${bin}/../bin/py-dots`;
	assert.ok(p.includes("py-dots"));
	refuse("print(1)\n", PYTHON_PROBLEMS.badInterpreter(dots), { python: dots });
	const odd = wrapper(join(root, "odd dir"), "py");
	refuse("print(1)\n", PYTHON_PROBLEMS.badInterpreter(odd), { python: odd });
	refuse("print(1)\n", PYTHON_PROBLEMS.badInterpreter("bin/py-dots"), { python: "bin/py-dots" });
});

test("a missing absolute interpreter is reported", { skip }, () => {
	const p = join(bin, "does-not-exist");
	refuse("print(1)\n", PYTHON_PROBLEMS.noInterpreter(p), { python: p });
});

test("a shims interpreter is refused unless it is plain python3", { skip }, () => {
	const shims = join(root, "pyenv", "shims");
	const p = wrapper(shims, "python3");
	refuse("print(1)\n", unsafe(p), { python: p });
	wrapper(shims, "python3.99");
	refuse("print(1)\n", unsafe(join(shims, "python3.99")), { python: "python3.99", env: { PATH: shims } });
	pass("print(1)\n", { env: { PATH: `${shims}:${env.PATH}` } });
});

test("an interpreter reporting Python 2 or no version is refused", { skip }, () => {
	const py2 = fake(join(root, "py2"), "python", 'echo "2 2.7.18 (default)"');
	refuse("print(1)\n", PYTHON_PROBLEMS.notPython3("2 2.7.18 (default)"), { python: py2 });
	const broken = fake(join(root, "broken"), "python", "exit 3");
	refuse("print(1)\n", PYTHON_PROBLEMS.notPython3("it could not report its version"), { python: broken });
});

test("a relative or run-dir PATH entry holding the interpreter is refused", { skip }, () => {
	wrapper(runDir, "pyhere");
	refuse("print(1)\n", unsafe(join(runDir, "pyhere")), { python: "pyhere", env: { PATH: `${runDir}:${env.PATH}` } });
	const v = analyzePythonScript("print(1)\n", opts({ python: "pyhere", env: { PATH: `.:${env.PATH}` } }));
	assert.ok(!v.ok);
	if (!v.ok) assert.equal(v.problem, unsafe(join(".", "pyhere")));
	// an unsafe entry that does not hold the interpreter is only skipped
	pass("print(1)\n", { env: { PATH: `.::${runDir}:${env.PATH}` } });
});

test("two interpreters never share a cached verdict", { skip }, () => {
	const script = "print('iso')\n";
	const good = wrapper(join(root, "ia"), "py");
	// Answers the version probe like python 3, then fails the analyzer run with a distinct verdict. It reads the
	// script from stdin first, as python does: exiting before the analyzer has written it fails that write with
	// EPIPE ("the analyzer failed"), which made this test flaky on CI.
	const fakeAnalyzer = fake(
		join(root, "ib"),
		"py",
		`case "$*" in *version_info*) echo "3 3.99.0 fake";; *) cat >/dev/null; echo '{"ok": false, "code": "syntax", "detail": "fake"}';; esac`,
	);
	assert.ok(analyzePythonScript(script, opts({ python: good })).ok);
	const second = analyzePythonScript(script, opts({ python: fakeAnalyzer }));
	assert.ok(!second.ok);
	if (!second.ok) assert.equal(second.problem, PYTHON_PROBLEMS.syntax("fake"));
	assert.ok(analyzePythonScript(script, opts({ python: good })).ok);
});

test("os.walk: the script cannot send the walk somewhere else", { skip }, () => {
	const loop = (body: string) => src("import os", 'for r, ds, fs in os.walk("data"):', `    ${body}`);
	for (const body of [
		'ds.append("/home")',
		'ds.extend(["/home"])',
		'ds.insert(0, "/home")',
		'ds[:] = ["/home"]',
		'ds[0] = "/home"',
		'ds += ["/home"]',
		"x = ds",
		"x = [ds]",
		"x = ds or []",
		"ds[:] = [d + '/..' for d in ds]",
		"f = ds.sort",
		"y = max(ds, [])",
		'y = min(ds, ["zzz"])',
		"y = sum([], ds)",
	]) {
		const verdict = analyzePythonScript(loop(body), opts());
		assert.equal(verdict.ok, false, body);
	}
	for (const script of [
		src("import os", 'w = os.walk("data")'),
		src("import os", 'for w in os.walk("data"):', '    w[1].append("/home")'),
		src("import os", 'x = list(os.walk("data"))'),
	]) {
		refuse(script, PYTHON_PROBLEMS.walkShape());
	}
	for (const body of [
		'ds[:] = [d for d in ds if d != "node_modules"]',
		"ds[:] = sorted(ds)",
		"ds.sort()",
		"print(r, len(ds), sorted(ds), ds[:2], ','.join(ds))",
		"for d in ds: print(d)",
		"if not ds: print(r)",
		'if ".git" in ds: print(r)',
	]) {
		pass(loop(body));
	}
});

test('`__name__ == "__main__"` is the one dunder a script may read', { skip }, () => {
	pass(src("def main():", "    print(1)", 'if __name__ == "__main__":', "    main()"));
	// the body is analyzed like any other
	refuse(src('if __name__ == "__main__":', '    eval("1")'), PYTHON_PROBLEMS.forbiddenName("eval"));
	for (const line of [
		"print(__name__)",
		"x = __name__",
		'print(__name__ != "__main__")',
		'print("__main__" == __name__)',
		'print(__name__ == "x")',
		"print(__name__ == x)",
		'print(__name__ == "__main__" == x)',
		'print(x == __name__ == "__main__")',
		'print(__name__ in "__main__")',
		'print(__name__.upper() == "__main__")',
	]) {
		refuse(src('x = "a"', line), PYTHON_PROBLEMS.dunder("__name__"));
	}
	refuse(src('__name__ = "__main__"'), PYTHON_PROBLEMS.dunder("__name__"));
	refuse(src('if __file__ == "__main__":', "    print(1)"), PYTHON_PROBLEMS.dunder("__file__"));
});

// ---- listings as paths, stdin data, yaml, sqlite3, zipfile ---------------------------------

test("a comprehension or a named listing folds like a for loop and asks for the recursive walk", { skip }, () => {
	const comp = pass(src("import glob", 'print([open(f).read() for f in glob.glob("data/*.json")])'));
	assert.deepEqual(comp.effects.patterns, ["data/*.json"]);
	assert.deepEqual(comp.effects.walked, ["data"]);
	assert.deepEqual(pass(src("import os", 'print(sum(len(open("data/" + n).read()) for n in os.listdir("data")))')).effects.walked, [
		"data",
	]);
	assert.deepEqual(pass(src("from pathlib import Path", 'print({p.name: p.read_text() for p in Path("data").iterdir()})')).effects.walked, [
		"data",
	]);
	assert.deepEqual(
		pass(
			src("import glob", 'files = sorted(glob.glob("data/*.json"))', "print(len(files))", "for f in files:", "    print(open(f).read())"),
		).effects.walked,
		["data"],
	);
	assert.deepEqual(pass(src("import glob", 'print([open(f).read() for f in glob.glob("*.json")])')).effects.walked, ["."]);
	// a plain for loop keeps its old effects
	assert.equal(pass(src("import glob", 'for f in glob.glob("data/*.json"):', "    print(open(f).read())")).effects.walked, undefined);
});

test("listing paths that stay refused", { skip }, () => {
	const no = (...lines: string[]) => refuse(src("import glob, os", ...lines), PYTHON_PROBLEMS.pathNotLiteral("open"));
	no('files = glob.glob("data/*")', 'files.append("/etc/hosts")', "for f in files:", "    print(open(f).read())");
	no('files = glob.glob("data/*")', "other = files", "for f in files:", "    print(open(f).read())");
	no('files = glob.glob("data/*")', 'files = ["/etc/hosts"]', "for f in files:", "    print(open(f).read())");
	no('print([open(f).read() for f in glob.glob("data/*") for f in ["/etc/hosts"]])');
	no('print([open(n).read() for n in os.listdir("data")])');
	no('print(open(glob.glob("data/*")[0]).read())');
	// the comprehension's f is its own variable
	assert.deepEqual(pass(src("import glob", 'f = "x"', 'print([open(f).read() for f in glob.glob("data/*")])')).effects.reads, []);
});

test("sys.stdin is data only when the caller says stdin is data", { skip }, () => {
	const stdin = { stdinData: true };
	pass(
		src("import sys, json", "print(json.load(sys.stdin))", "for line in sys.stdin:", "    print(line.strip())", "print(sys.stdin.read())"),
		stdin,
	);
	refuse(src("import sys", "print(sys.stdin.read())"), PYTHON_PROBLEMS.unknownAttribute("sys.stdin"));
	refuse(src("import sys", "open(sys.stdin.read())"), PYTHON_PROBLEMS.pathNotLiteral("open"), stdin);
	refuse(src("import sys", "for l in sys.stdin:", "    open(l)"), PYTHON_PROBLEMS.pathNotLiteral("open"), stdin);
	refuse(src("import sys", "eval(sys.stdin.read())"), PYTHON_PROBLEMS.forbiddenName("eval"), stdin);
	refuse(src("import sys", "print(sys.stdin.read().format(1))"), PYTHON_PROBLEMS.formatString("format on a non-literal"), stdin);
	refuse(src("import sys", "sys.stdin.write('x')"), PYTHON_PROBLEMS.writeHandle("write"), stdin);
	refuse(src("import sys", "print(1, file=sys.stdin)"), PYTHON_PROBLEMS.writeHandle("print file="), stdin);
});

test("yaml: safe forms only, modelled without importing it", { skip }, () => {
	pass(src("import yaml", 'print(yaml.safe_load(open("data/c.yaml")))', "print(yaml.safe_dump({'a': 1}, sort_keys=False))"));
	pass(src("import yaml", "try:", '    print(list(yaml.safe_load_all("a: 1")))', "except yaml.YAMLError as e:", "    print(e)"));
	pass(src("import yaml", 'print(yaml.load("a: 1", Loader=yaml.SafeLoader))', 'print(yaml.load("a: 1", yaml.CSafeLoader))'));
	pass(src("from yaml import load, SafeLoader", 'print(load("a: 1", Loader=SafeLoader))'));
	const bad = (problem: string, ...lines: string[]) => refuse(src("import yaml", ...lines), problem);
	bad(PYTHON_PROBLEMS.badArgs("yaml.load"), 'yaml.load("x")');
	bad(PYTHON_PROBLEMS.badArgs("yaml.load"), 'yaml.load("x", Loader=yaml.Loader)');
	bad(PYTHON_PROBLEMS.badArgs("yaml.load"), "L = 1", 'yaml.load("x", Loader=L)');
	bad(PYTHON_PROBLEMS.badArgs("yaml.safe_dump"), "yaml.safe_dump({}, open('data/o', 'w'))");
	bad(PYTHON_PROBLEMS.badArgs("yaml.safe_dump stream"), "yaml.safe_dump({}, stream=1)");
	bad(PYTHON_PROBLEMS.unknownAttribute("yaml.unsafe_load"), 'yaml.unsafe_load("x")');
	bad(PYTHON_PROBLEMS.unknownAttribute("yaml.full_load"), 'yaml.full_load("x")');
	bad(PYTHON_PROBLEMS.unknownAttribute("yaml.sys"), "print(yaml.sys.modules)");
	bad(PYTHON_PROBLEMS.unknownAttribute("yaml.SafeLoader.add_constructor"), "yaml.SafeLoader.add_constructor(1, 2)");
	bad(PYTHON_PROBLEMS.effectRef("yaml.load"), "f = yaml.load");
	bad(PYTHON_PROBLEMS.effectRef("yaml.SafeLoader"), "x = yaml.SafeLoader");
	bad(PYTHON_PROBLEMS.effectRef("yaml.SafeLoader"), 'yaml.SafeLoader("a: 1")');
	bad(PYTHON_PROBLEMS.moduleValue("yaml"), "y = yaml");
	refuse(src("from yaml import sys"), PYTHON_PROBLEMS.unknownAttribute("yaml.sys"));
	refuse(src("import yaml.loader"), PYTHON_PROBLEMS.unknownImport("yaml.loader"));
});

test("yaml: a local module or a dependency in the run directory shadows", { skip }, () => {
	for (const [name, dir] of [
		["yaml.py", false],
		["yaml", true],
		["_yaml.py", false],
		["codecs.py", false],
	] as const) {
		const at = mkdtempSync(join(root, "yshadow-"));
		if (dir) mkdirSync(join(at, name));
		else writeFileSync(join(at, name), "");
		refuse(src("import yaml"), PYTHON_PROBLEMS.shadow(name), { runDir: at });
	}
});

const dbDir = join(root, "db");
mkdirSync(dbDir);
writeFileSync(join(dbDir, "app.db"), "");
writeFileSync(join(dbDir, "a.zip"), "");

test("sqlite3: an existing or read-only database and one read statement", { skip }, () => {
	const at = { runDir: dbDir };
	const v = pass(
		src(
			"import sqlite3",
			'conn = sqlite3.connect("app.db")',
			'cur = conn.execute("SELECT * FROM t WHERE a = ?", (1,))',
			"print(cur.fetchone(), cur.fetchmany(2), cur.fetchall())",
			'for row in conn.execute("WITH x AS (SELECT 1) SELECT * FROM x;"):',
			"    print(row)",
			'print(conn.execute("PRAGMA table_info(t)").fetchall())',
			'conn.execute("EXPLAIN QUERY PLAN SELECT 1")',
			'conn.execute("PRAGMA user_version")',
			"conn.close()",
		),
		at,
	);
	assert.deepEqual(v.effects.reads, ["app.db"]);
	pass(
		src("import sqlite3", 'with sqlite3.connect("file:other.db?mode=ro", uri=True) as c:', '    print(c.execute("SELECT 1").fetchall())'),
		at,
	);
	for (const target of ['"new.db"', '"."'])
		refuse(src("import sqlite3", `sqlite3.connect(${target})`), PYTHON_PROBLEMS.noDatabase(target.slice(1, -1)), at);
	for (const call of [
		'sqlite3.connect(":memory:")',
		'sqlite3.connect("")',
		'sqlite3.connect("file:app.db?mode=rw")',
		'sqlite3.connect("file:app.db?mode=ro&mode=rw", uri=True)',
		'sqlite3.connect("file:app.db", uri=True)',
		'sqlite3.connect("file:x%3f?mode=ro", uri=True)',
		'sqlite3.connect("file://h/x?mode=ro", uri=True)',
		'sqlite3.connect("app.db", uri=True)',
		'sqlite3.connect("app.db", isolation_level=None)',
		'sqlite3.connect(database="app.db")',
	]) {
		refuse(src("import sqlite3", call), PYTHON_PROBLEMS.badArgs("sqlite3.connect"), at);
	}
	refuse(src("import sqlite3", 'n = "app.db"', "sqlite3.connect(n + input())"), PYTHON_PROBLEMS.pathNotLiteral("sqlite3.connect"), at);
});

test("sqlite3: statements and methods that stay refused", { skip }, () => {
	const at = { runDir: dbDir };
	const head = ["import sqlite3", 'c = sqlite3.connect("app.db")'];
	for (const sql of [
		"DELETE FROM t",
		"DROP TABLE t",
		"WITH x AS (SELECT 1) DELETE FROM t",
		"SELECT 1; DELETE FROM t",
		"ATTACH 'o.db' AS o",
		"VACUUM INTO 'o.db'",
		"PRAGMA user_version = 2",
		"PRAGMA journal_mode(wal)",
		"PRAGMA writable_schema",
		"EXPLAIN PRAGMA user_version",
		"EXPLAIN DELETE FROM t",
		"SELECT load_extension('x')",
		"SELECT 1 -- x",
		"/* x */ SELECT 1",
		"(SELECT 1)",
		"",
	]) {
		refuse(src(...head, `c.execute(${JSON.stringify(sql)})`), PYTHON_PROBLEMS.sql(), at);
	}
	for (const line of ['c.execute(f"SELECT {1}")', 'q = "SELECT 1"\nc.execute(q)', 'c.execute("SELECT " + "1")', "c.execute()"]) {
		refuse(src(...head, line), PYTHON_PROBLEMS.badArgs("sqlite3.Connection.execute"), at);
	}
	for (const method of [
		"executescript",
		"executemany",
		"cursor",
		"commit",
		"backup",
		"load_extension",
		"enable_load_extension",
		"create_function",
		"iterdump",
	]) {
		refuse(src(...head, `c.${method}("x")`), PYTHON_PROBLEMS.unknownMethod(method), at);
	}
	refuse(src(...head, 'c.execute("SELECT 1").execute("DELETE FROM t")'), PYTHON_PROBLEMS.unknownMethod("execute"), at);
	refuse(src(...head, "d = c", 'd.execute("SELECT 1")'), PYTHON_PROBLEMS.handleUse("c"), at);
	refuse(src("import sqlite3", 'sqlite3.connect("app.db").execute("SELECT 1")'), PYTHON_PROBLEMS.unknownMethod("execute"), at);
	// a parameter of the same name is another variable, and a connection cannot be handed to it
	refuse(src(...head, "def f(c):", "    return 1", "f(c)"), PYTHON_PROBLEMS.handleUse("c"), at);
	refuse(src(...head, "def f(c):", '    c.execute("DELETE FROM t")'), PYTHON_PROBLEMS.unknownMethod("execute"), at);
	refuse(src(...head, "f = c.execute"), PYTHON_PROBLEMS.unknownAttribute("execute"), at);
	refuse(src("import sqlite3", "f = sqlite3.connect"), PYTHON_PROBLEMS.effectRef("sqlite3.connect"), at);
	refuse(src("import sqlite3", "sqlite3.sys.exit()"), PYTHON_PROBLEMS.unknownAttribute("sqlite3.sys"), at);
	refuse(src(...head, "c.row_factory = 1"), PYTHON_PROBLEMS.attrStore("row_factory"), at);
});

test("zipfile: reading one literal archive", { skip }, () => {
	const at = { runDir: dbDir };
	const v = pass(
		src(
			"import zipfile",
			'with zipfile.ZipFile("a.zip") as z:',
			"    print(z.namelist(), z.infolist(), z.testzip())",
			'    print(z.getinfo("m.txt"))',
			"    for n in z.namelist():",
			"        print(n)",
			'    print(z.read("m.txt"))',
			'    with z.open("m.txt", "r") as fh:',
			"        print(fh.read())",
			'y = zipfile.ZipFile("a.zip", mode="r")',
			"y.close()",
		),
		at,
	);
	assert.deepEqual(v.effects.reads, ["a.zip", "a.zip/m.txt"]);
	assert.deepEqual(pass(src("from zipfile import ZipFile", 'z = ZipFile("a.zip", "r")', 'z.read(".env")'), at).effects.reads, [
		"a.zip",
		"a.zip/.env",
	]);
	for (const call of [
		'zipfile.ZipFile("a.zip", "w")',
		'zipfile.ZipFile("a.zip", mode="a")',
		'zipfile.ZipFile("a.zip", "r", metadata_encoding="x")',
		"zipfile.ZipFile()",
	]) {
		refuse(src("import zipfile", call), PYTHON_PROBLEMS.badArgs("zipfile.ZipFile"), at);
	}
	const head = ["import zipfile", 'z = zipfile.ZipFile("a.zip")'];
	for (const method of ["extract", "extractall", "write", "writestr", "mkdir", "setpassword", "printdir"]) {
		refuse(src(...head, `z.${method}("x")`), PYTHON_PROBLEMS.unknownMethod(method), at);
	}
	refuse(src(...head, 'z.open("m", "w")'), PYTHON_PROBLEMS.badArgs("zipfile.ZipFile.open"), at);
	refuse(src(...head, "f = z.extractall"), PYTHON_PROBLEMS.unknownAttribute("extractall"), at);
	refuse(src(...head, "y = z", "y.extractall()"), PYTHON_PROBLEMS.handleUse("z"), at);
	refuse(src("import zipfile", "C = zipfile.ZipFile"), PYTHON_PROBLEMS.effectRef("zipfile.ZipFile"), at);
	refuse(src("import zipfile", "print(zipfile.os.sep)"), PYTHON_PROBLEMS.unknownAttribute("zipfile.os"), at);
	for (const name of ["zipfile.py", "sqlite3"]) {
		const dir = mkdtempSync(join(root, "zshadow-"));
		if (name.endsWith(".py")) writeFileSync(join(dir, name), "");
		else mkdirSync(join(dir, name));
		refuse(src(`import ${name.split(".")[0]}`), PYTHON_PROBLEMS.shadow(name), { runDir: dir });
	}
});

test("a comprehension that only names files keeps passing when its pattern cannot be folded", { skip }, () => {
	pass(src("from pathlib import Path", 'print([p.name for p in Path("data").glob("[ab]*")])'));
	pass(src("from pathlib import Path", 'files = Path("data").glob("[ab]*")', "for p in sorted(files):", "    print(p.name)"));
});

test("a zip archive or a connection is only the receiver of its own methods, so no call skips a check", { skip }, () => {
	const at = { runDir: dbDir };
	const zip = ["import zipfile", 'z = zipfile.ZipFile("a.zip")'];
	const use = (name: string) => PYTHON_PROBLEMS.handleUse(name);
	for (const [problem, ...lines] of [
		[use("zipfile.ZipFile"), 'print(zipfile.ZipFile("a.zip").read(".env"))'],
		[use("zipfile.ZipFile"), 'print([zipfile.ZipFile("a.zip")][0].read(".env"))'],
		[use("zipfile.ZipFile"), "def f():", '    return zipfile.ZipFile("a.zip")', 'print(f().read(".env"))'],
		[use("zipfile.ZipFile"), 'for y in [zipfile.ZipFile("a.zip")]:', '    print(y.read(".env"))'],
		[use("zipfile.ZipFile"), 'y = zipfile.ZipFile("a.zip")', "y = 1"],
	]) {
		refuse(src("import zipfile", ...lines), problem as string, at);
	}
	for (const line of [
		"y = z",
		"r = z.read",
		"print(list(map(z.read, z.namelist())))",
		"print([z][0])",
		"def f(a=z):\n    pass",
		"z()",
		"print(z)",
	]) {
		refuse(src(...zip, line), use("z"), at);
	}
	const sql = ["import sqlite3", 'c = sqlite3.connect("app.db")'];
	for (const line of [
		'c("PRAGMA user_version = 3")',
		'list(map(c, ["PRAGMA user_version = 3"]))',
		"d = c",
		"f = c.close",
		"with c:\n    pass",
	]) {
		const verdict = analyzePythonScript(src(...sql, line), opts(at));
		assert.ok(!verdict.ok, line);
	}
});

test("a zip member is always a literal name that the secret check sees", { skip }, () => {
	const at = { runDir: dbDir };
	const head = ["import zipfile", 'z = zipfile.ZipFile("a.zip")'];
	const label = (m: string) => PYTHON_PROBLEMS.pathNotLiteral(`zipfile.ZipFile.${m}`);
	refuse(src(...head, "print([z.read(n) for n in z.namelist()])"), label("read"), at);
	refuse(src(...head, "for n in z.namelist():", "    print(z.read(n))"), label("read"), at);
	refuse(src(...head, 'print(z.read(".e" + "nv"))'), label("read"), at);
	refuse(src(...head, 'n = ".env"', "print(z.read(n))"), label("read"), at);
	refuse(src(...head, "print(z.read(z.infolist()[0]))"), label("read"), at);
	refuse(src(...head, "for n in z.namelist():", "    print(z.open(n).read())"), label("open"), at);
	refuse(src(...head, "print(z.getinfo(z.namelist()[0]))"), label("getinfo"), at);
	// the archive must still be known where the member is read
	refuse(src("import zipfile", 'for p in ["a.zip"]:', "    z = zipfile.ZipFile(p)", 'print(z.read(".env"))'), label("read"), at);
	assert.deepEqual(pass(src(...head, 'with z.open(".env") as fh:', "    print(fh.read())"), at).effects.reads, ["a.zip", "a.zip/.env"]);
	assert.deepEqual(pass(src(...head, 'print(z.getinfo("m"))'), at).effects.reads, ["a.zip", "a.zip/m"]);
});
