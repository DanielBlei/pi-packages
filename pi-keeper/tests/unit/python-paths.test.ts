/** CODE-2: literal paths followed through locals, helper parameters, str() and Path.open. Synthetic scripts only. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzePythonScript, PYTHON_PROBLEMS } from "../../extensions/python.ts";

const skip = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0 ? false : "python3 is not installed";
const root = mkdtempSync(join(tmpdir(), "pk-pypaths-"));
const runDir = join(root, "run");
const scratch = join(root, "scratch");
mkdirSync(runDir);
mkdirSync(scratch);
after(() => rmSync(root, { recursive: true, force: true }));

const analyze = (lines: string[]) =>
	analyzePythonScript(`${lines.join("\n")}\n`, { runDir, scratch, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });

function reads(expected: string[], ...lines: string[]) {
	const verdict = analyze(lines);
	assert.ok(verdict.ok, `${verdict.ok ? "" : verdict.problem}\n${lines.join("\n")}`);
	assert.deepEqual([...verdict.effects.reads].sort(), [...expected].sort(), lines.join("\n"));
	return verdict.effects;
}
function refused(problem: string, ...lines: string[]) {
	const verdict = analyze(lines);
	assert.equal(verdict.ok ? `ok ${JSON.stringify(verdict.effects)}` : verdict.problem, problem, lines.join("\n"));
}
const COMPUTED = PYTHON_PROBLEMS.pathNotLiteral("open");
const HELPER = ["def load(p):", "    with open(p) as fh:", "        return fh.read()"];
const PATHLIB = "from pathlib import Path";

test("a literal assigned inside a function or a main guard", { skip }, () => {
	reads(["a.json"], "def main():", '    p = "a.json"', "    print(open(p).read())", "main()");
	reads(["d/a.json"], "def main():", '    base: str = "d"', '    p = base + "/a.json"', "    print(open(p).read())", "main()");
	reads(["a.json"], 'if __name__ == "__main__":', '    p = "a.json"', "    print(open(p).read())");
	reads(["a", "b"], "def main():", '    names = ["a", "b"]', "    for n in names:", "        print(open(n).read())", "main()");
});

test("a helper reads what each call names", { skip }, () => {
	reads(["a", "b"], ...HELPER, 'print(load("a"), load("b"))');
	reads(["a"], ...HELPER, 'print(load(p="a"))');
	reads(["a"], "def load(p='a'):", "    return open(p).read()", "print(load())");
	reads(["a", "b"], ...HELPER, 'for n in ["a", "b"]:', "    print(load(n))");
	reads(["d/a.txt"], "def load(p):", '    q = "d/" + p + ".txt"', "    return open(q).read()", 'print(load("a"))');
	reads(["a"], ...HELPER, "def show(q):", "    print(load(q))", 'show("a")');
	reads([".env"], ...HELPER, 'print(load(".env"))');
	reads(["a.json"], PATHLIB, "def load(p):", "    return p.read_text()", 'print(load(Path("a.json")))');
});

test("a helper whose parameter may hold something else stays refused", { skip }, () => {
	refused(COMPUTED, "def f(p):", '    p = [".env"][0]', "    return open(p).read()", 'f("a")');
	refused(COMPUTED, "def f(p):", '    return [open(p).read() for p in [str(1)]]', 'f("a")');
	refused(COMPUTED, "def f(p):", "    g = lambda p: open(p).read()", '    return g(".env")', 'f("a")');
	refused(COMPUTED, ...HELPER, 'print(load("a"))', 'print(load("".join([".e", "nv"])))');
	refused(COMPUTED, ...HELPER, 'print(list(map(load, [".env"])))');
	refused(COMPUTED, ...HELPER, 'args = [".env"]', "print(load(*args))");
	refused(COMPUTED, "def f(p, n):", "    print(open(p).read())", '    if n: f("".join([".e", "nv"]), 0)', 'f("a", 1)');
	refused(COMPUTED, ...HELPER, "print(1)");
	refused(COMPUTED, "def f(p):", "    return open(q).read()", 'q = "a"', 'q = ".env"', 'f("a")');
});

test("a derived local does not outlive its call or its loop", { skip }, () => {
	refused(COMPUTED, "def f(p):", '    q = p + "x"', "    return q", 'f("a")', "print(open(q).read())");
	refused(COMPUTED, 'for n in ["a", "b"]:', '    if n == "b":', "        print(open(q).read())", '    q = n + "x"');
});

test("recursion and many calls keep today's answer", { skip }, () => {
	reads([], "def depth(n):", "    return 1 + max([depth(c) for c in n] or [0])", "print(depth([[], [[]]]))");
	const chain = ["def f0(a0):", "    return a0"];
	for (let i = 1; i < 30; i++) chain.push(`def f${i}(a${i}):`, `    return f${i - 1}(a${i}) + f${i - 1}(a${i})`);
	const started = Date.now();
	reads([], ...chain, 'print(len(f29("a")))');
	assert.ok(Date.now() - started < 5000, "chained helpers are bounded");
	// past the bound no helper is followed, so a path in one is computed again, nested or not
	refused(COMPUTED, ...chain, "def outer(p):", "    def inner(k):", "        return open(p).read()", "    return inner(1)", 'f29("a")', 'outer("a")');
});

test("str() of a path and Path.open", { skip }, () => {
	reads(["d/a"], PATHLIB, 'p = Path("d") / "a"', "print(open(str(p)).read())");
	reads(["a"], PATHLIB, 'print(Path("a").open().read())');
	reads(["a"], PATHLIB, 'with Path("a").open("r", encoding="utf-8") as fh:', "    print(fh.read())");
	const out = join(scratch, "out.txt");
	assert.deepEqual(reads([], PATHLIB, `with Path("${out}").open("w") as fh:`, '    fh.write("x")').writes, [out]);
});

test("Path.open is judged by its own arguments", { skip }, () => {
	refused(PYTHON_PROBLEMS.writeOutsideScratch("x.txt"), PATHLIB, 'Path("x.txt").open("w").write("a")');
	refused(PYTHON_PROBLEMS.writeOutsideScratch("x.txt"), PATHLIB, 'with Path("x.txt").open(mode="a") as fh:', '    fh.write("a")');
	refused(PYTHON_PROBLEMS.openMode("(not a literal)"), PATHLIB, "import json", 'm = json.loads("1")', 'Path("x.txt").open(m)');
	refused(PYTHON_PROBLEMS.openMode("r+"), PATHLIB, 'Path("x.txt").open("r+")');
	refused(PYTHON_PROBLEMS.unknownAttribute("open"), PATHLIB, 'f = Path("a").open', 'f("w")');
	refused(PYTHON_PROBLEMS.writeHandle("write"), PATHLIB, 'fh = Path("a").open()', 'fh.write("x")');
	refused(PYTHON_PROBLEMS.unknownAttribute("os.open"), "import os", 'os.open("a", 1)');
});

test("% formatting with a format kept in a name", { skip }, () => {
	reads([], "def main():", '    fmt = "%5d"', "    print(fmt % 3)", "main()");
	refused(PYTHON_PROBLEMS.formatString("% formatting"), "def main():", '    fmt = "%(a.b)s"', "    print(fmt % {})", "main()");
});

test("what stays computed", { skip }, () => {
	refused(COMPUTED, "import os", 'for r, d, fs in os.walk("src"):', "    for f in fs:", "        print(open(os.path.join(r, f)).read())");
	refused(COMPUTED, "import json", 'p = json.load(open("c.json"))["path"]', "print(open(p).read())");
});
