/**
 * Static python through `evaluate` (plan D6, phase 4b): the expander turns a whole-unit
 * `python3 -c '...'` or `python3 - <<'EOF'` into its effect program and the rules judge that.
 * Synthetic data only. Skipped when python3 is missing. Run: node --test tests/unit/python-wiring.test.ts
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_RULES, MODES, type ModeName } from "../../extensions/modes/table.ts";
import { PROBLEMS } from "../../extensions/program/limits.ts";
import { expandCommand } from "../../extensions/program/entry.ts";
import { bashWhy } from "../../extensions/rules/why.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { createScratchDir } from "../../extensions/bash/paths.ts";

// an inherited CDPATH makes `cd data` unreadable; the cases that need one pass it themselves
delete process.env.CDPATH;

const hasPython = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasPython ? false : "python3 is not installed";

const AGENT_DIR = `${homedir()}/.pi/agent`;
const PLAN_FILE = `${AGENT_DIR}/plans/project-2026-10-04-120000-ab12.md`;
const root = realpathSync(mkdtempSync(join(tmpdir(), "pk-pywire-")));
const cwd = join(root, "proj");
const scratch = createScratchDir();
before(() => {
	mkdirSync(join(cwd, "data"), { recursive: true });
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "data", "a.json"), '{"x": [1, 2], "y": [3]}\n');
	writeFileSync(join(cwd, ".env"), "TOKEN=synthetic\n");
	mkdirSync(join(cwd, "plain"), { recursive: true });
	writeFileSync(join(cwd, "plain", "one.json"), "{}\n");
	writeFileSync(join(cwd, "plain", "two.json"), "{}\n");
	mkdirSync(join(cwd, "mixed"), { recursive: true });
	writeFileSync(join(cwd, "mixed", "one.json"), "{}\n");
	writeFileSync(join(cwd, "mixed", ".env"), "TOKEN=synthetic\n");
	mkdirSync(join(cwd, "linked"), { recursive: true });
	writeFileSync(join(cwd, "linked", "one.json"), "{}\n");
	symlinkSync("/etc", join(cwd, "linked", "etc.json"));
});
after(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
});

const ctxOf = (extra: Partial<EvalContext> = {}): EvalContext => ({
	cwd,
	agentDir: AGENT_DIR,
	planFile: PLAN_FILE,
	remembered: [],
	scratchDir: scratch,
	...extra,
});

function decide(mode: ModeName, command: string, extra: Partial<EvalContext> = {}) {
	const decision = evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, ctxOf(extra));
	return { action: decision.action, rule: decision.rule?.match ?? "fallback" };
}

const AGENT_SCRIPT = [
	"import json",
	'data = json.load(open("data/a.json"))',
	"for key, rows in data.items():",
	"    print(key, len(rows))",
	"",
].join("\n");
const HEREDOC = `python3 - <<'PYEOF'\n${AGENT_SCRIPT}PYEOF`;
const ONE_LINER = `python3 -c 'import json; print(len(json.load(open("data/a.json"))))'`;

test("an agent-style read-only heredoc is allowed in default and plan", { skip }, () => {
	for (const mode of ["default", "plan"] as const) {
		const got = decide(mode, HEREDOC);
		assert.equal(got.action, "allow", mode);
		assert.equal(got.rule, "readOnlyBash", mode);
	}
	assert.equal(decide("auto", HEREDOC).action, "allow");
});

test("a read-only one-liner is allowed; a script with no effect is allowed", { skip }, () => {
	for (const mode of ["default", "plan"] as const) {
		assert.equal(decide(mode, ONE_LINER).action, "allow", mode);
		assert.equal(decide(mode, "python3 -c 'print(1)'").action, "allow", mode);
	}
});

test("a double-quoted script bash passes on unchanged gets the verdict of its single-quoted form", { skip }, () => {
	const rows = [
		[`print(open('data/a.json').read())`, `print(open("data/a.json").read())`],
		[`print(open('.env').read())`, `print(open(".env").read())`],
		[`print(open('/etc/hosts').read())`, `print(open("/etc/hosts").read())`],
		[`import os; os.system('ls')`, `import os; os.system("ls")`],
		[`print(*open('data/a.json'), sep='\\n')`, `print(*open("data/a.json"), sep="\\n")`],
	];
	for (const [double, single] of rows) {
		for (const mode of ["default", "auto", "plan"] as const) {
			assert.deepEqual(decide(mode, `python3 -c "${double}"`), decide(mode, `python3 -c '${single}'`), `${mode}: ${double}`);
		}
	}
	// bytes bash would rewrite are never analyzed: default and plan ask
	for (const script of ["print('$HOME')", "print(`id`)", "print('a\\\\b')", 'print(\\"a\\")']) {
		for (const mode of ["default", "plan"] as const)
			assert.equal(decide(mode, `python3 -c "${script}"`).action, "ask", `${mode}: ${script}`);
	}
});

test("the heredoc form also works inside a for loop and after another command", { skip }, () => {
	assert.equal(decide("default", `ls data && ${HEREDOC}`).action, "allow");
	assert.equal(decide("default", `for n in a b; do python3 -c 'print(open("data/a.json").read())'; done`).action, "allow");
	assert.equal(decide("default", `${HEREDOC}\nls data`).action, "allow");
});

test("a read outside the cwd asks with outsideCwdRead; a granted read allows", { skip }, () => {
	const script = `python3 -c 'print(open("/etc/hosts").read())'`;
	for (const mode of ["default", "plan"] as const) {
		const got = decide(mode, script);
		assert.equal(got.action, "ask", mode);
		assert.equal(got.rule, "outsideCwdRead", mode);
	}
	assert.equal(decide("default", script, { outsideReadsAllowed: true }).action, "allow");
});

test("a secret read asks with secretBash", { skip }, () => {
	for (const mode of ["default", "plan"] as const) {
		const got = decide(mode, `python3 -c 'print(open(".env").read())'`);
		assert.equal(got.action, "ask", mode);
		assert.equal(got.rule, "secretBash", mode);
	}
});

test("an unknown import asks and the dialog names the python problem", { skip }, () => {
	const command = `python3 -c 'import requests; print(1)'`;
	for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "ask", mode);
	const program = expandCommand(command, { cwd, scratch, env: process.env });
	assert.equal(program.changed, false);
	assert.match(program.problem ?? "", /import requests is not on the allow-list/);
	const why = bashWhy(command, ctxOf(), [{ label: "allowed for this session", prefixes: [], exact: [] }]);
	assert.match(why[0] as string, /^Why: python: import requests is not on the allow-list\./);
});

test("a write into the scratch dir is allowed; a write into src asks", { skip }, () => {
	const inScratch = `python3 -c 'open("${scratch}/out.txt", "w").write("x")'`;
	for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, inScratch).action, "allow", mode);
	const inSrc = `python3 -c 'open("src/out.txt", "w").write("x")'`;
	for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, inSrc).action, "ask", mode);
});

test("shapes outside the whole-unit form ask", { skip }, () => {
	const cases: [string, string | RegExp][] = [
		[`cd nope && ${ONE_LINER}`, PROBLEMS.pyDir("cd")],
		[`for f in a b; do ${ONE_LINER}; cd src; done`, PROBLEMS.pyDir("cd")],
		[`python3 -c "print('$x')"`, PROBLEMS.pyDouble],
		[`ls |& ${ONE_LINER}`, PROBLEMS.pyPipe],
		[`ls | python3 - <<'EOF'\nprint(1)\nEOF`, PROBLEMS.pyPipe],
		[`${ONE_LINER} *.txt`, PROBLEMS.pyArgv],
		[`${ONE_LINER} > out.txt`, PROBLEMS.pyArgv],
		[`${ONE_LINER} &`, PROBLEMS.pyBackground],
		[`python3 - <<EOF\nprint(1)\nEOF`, PROBLEMS.pyHeredoc],
		[`python3 - <<'EOF'\nprint(1)\n`, PROBLEMS.pyHeredocOpen],
		[`python3 - <<'EOF' > out.txt\nprint(1)\nEOF`, PROBLEMS.pyHeredocWords],
	];
	for (const [command, problem] of cases) {
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
		assert.equal(expandCommand(command, { cwd, scratch, env: process.env }).problem, problem, command);
	}
	// no problem, still asks: a module, a wrapper, a prefix assignment
	for (const command of ["python3 -m json.tool a.json", "env python3 -c 'print(1)'", "PYTHONPATH=src python3 -c 'print(1)'"]) {
		const program = expandCommand(command, { cwd, scratch, env: process.env });
		assert.deepEqual(program, { text: command, changed: false }, command);
		assert.equal(decide("default", command).action, "ask", command);
	}
});

test("a non-python heredoc keeps its refusal, and python text inside a quote or comment is data", { skip }, () => {
	const quoted = `echo "python3 -c 'print(1)'"`;
	assert.deepEqual(expandCommand(quoted, { cwd, scratch, env: process.env }), { text: quoted, changed: false });
	const comment = "ls # python3 -c 'print(1)'";
	assert.deepEqual(expandCommand(comment, { cwd, scratch, env: process.env }), { text: comment, changed: false });
	const other = `x=a; cat <<EOF\nhi\nEOF`;
	assert.equal(expandCommand(other, { cwd, scratch, env: process.env }).problem, PROBLEMS.heredoc);
	const mixed = `cat <<'EOF'\nhi\nEOF\n${ONE_LINER}`;
	assert.equal(expandCommand(mixed, { cwd, scratch, env: process.env }).problem, PROBLEMS.heredoc);
});

test("the effect program format", { skip }, () => {
	const run = (command: string) => expandCommand(command, { cwd, scratch, env: process.env });
	assert.equal(run(ONE_LINER).text, "cat -- 'data/a.json'");
	assert.equal(run("python3 -c 'print(1)'").text, "true");
	assert.equal(
		run(`python3 -c 'import glob, os; print(glob.glob("data/*.json"), os.listdir("src"), open("data/a.json").read())'`).text,
		"cat -- 'data/a.json'; ls -- data/*.json 'src'",
	);
	assert.equal(run(`python3 -c 'open("${scratch}/o", "w").write("x")'`).text, `touch -- '${scratch}/o'`);
	assert.equal(run(`${ONE_LINER} && echo done`).text, "cat -- 'data/a.json' && echo done");
});

test("auto runs every python shape that reads no secret", { skip }, () => {
	const commands = [
		HEREDOC,
		ONE_LINER,
		`${HEREDOC} 2>&1`,
		`${ONE_LINER} 2>&1`,
		"python -c 'print(1)'",
		"ls | python3 -c 'print(1)'",
		`python3 -c '${UTF7}'`,
		`python3 -c 'import requests'`,
		`cd src && ${ONE_LINER}`,
		`python3 -c "print(1)"`,
		`python3 -c 'open("src/o", "w").write("x")'`,
		"python3 x.py",
	];
	for (const command of commands) {
		assert.deepEqual(decide("auto", command), { action: "allow", rule: "fallback" }, command);
	}
	// an outside read asks once, like `cat /etc/hosts`
	assert.deepEqual(decide("auto", `python3 -c 'print(open("/etc/hosts").read())'`), { action: "ask", rule: "outsideCwdRead" });
});

test("fix wave: environment leaks, unbounded loops and device reads keep the dialog", { skip }, () => {
	const leak = `import glob\nprint(("{0._" + "_globals__[os].environ}").format(glob.escape))\n`;
	const commands = [
		`python3 -c '${leak}'`,
		`python3 - <<'PYEOF'\n${leak}PYEOF`,
		`python3 -c 'while True: pass'`,
		`python3 -c 'x = "a" * 10**10'`,
		`python3 -c 'print(open("/dev/stdin").read())'`,
		`python3 -c 'print(open("/proc/self/fd/0").read())'`,
	];
	for (const command of commands) {
		for (const mode of ["default", "plan"] as const) assert.notEqual(decide(mode, command).action, "allow", `${mode}: ${command}`);
	}
	assert.equal(decide("default", `python3 -c 'print("{} {}".format(1, 2))'`).action, "allow");
});

// ---- loops over literal lists and listings, and the while switch -----------------------------

const py = (script: string) => `python3 - <<'PYEOF'\n${script}\nPYEOF`;
const modes = ["default", "plan"] as const;

test("loops that pick a file: proved ones are allowed", { skip }, () => {
	const passing = [
		['for n in ["a.json"]:', '    print(len(open("data/" + n).read()))'],
		["import glob", 'for f in sorted(glob.glob("plain/*.json")):', "    print(len(open(f).read()))"],
		["from pathlib import Path", 'for p in Path("plain").glob("*.json"):', "    print(p.read_text())"],
		["import os", 'for n in os.listdir("plain"):', '    print(n, os.path.getsize(os.path.join("plain", n)))'],
		[
			"import glob",
			`for f in glob.glob("plain/*.json"):`,
			"    text = open(f).read().strip()",
			`    open("${scratch}/clean.txt", "w").write(text)`,
		],
	];
	for (const lines of passing) {
		const command = py(lines.join("\n"));
		for (const mode of modes) assert.equal(decide(mode, command).action, "allow", `${mode}: ${lines.join(" / ")}`);
	}
});

test("loops that pick a file: what the pattern matches decides", { skip }, () => {
	const asks: [string[], string][] = [
		[["import glob", 'for f in glob.glob("mixed/.*"):', "    print(open(f).read())"], "secretBash"],
		[["import os", 'for n in os.listdir("mixed"):', '    print(open(os.path.join("mixed", n)).read())'], "secretBash"],
		[["from pathlib import Path", 'for p in Path("mixed").iterdir():', "    print(p.read_text())"], "secretBash"],
		[["import glob", 'for f in glob.glob("linked/*.json"):', "    print(open(f).read())"], "outsideCwdRead"],
	];
	for (const [lines, rule] of asks) {
		const command = py(lines.join("\n"));
		for (const mode of modes) assert.deepEqual(decide(mode, command), { action: "ask", rule }, `${mode}: ${lines.join(" / ")}`);
	}
	const refused: string[][] = [
		["from pathlib import Path", 'for p in Path("mixed").glob("?env"):', "    print(p.read_text())"],
		["from pathlib import Path", 'for p in Path("mixed").glob("[.]*"):', "    print(p.read_text())"],
		["from pathlib import Path", 'for p in Path("mixed").glob("[.]git-*"):', "    print(p.read_text())"],
		["import glob", 'for f in glob.glob("mixed/*/../../../../../../../*/*"):', "    print(open(f).read())"],
		["import glob", 'for f in glob.glob("../*"):', "    print(open(f).read())"],
		["from pathlib import Path", 'for p in Path("mixed").glob("*/../../.."):', "    print(p.read_text())"],
		["import os", 'for n in os.listdir("mixed"):', '    print(open(os.path.join("x/../mixed", n)).read())'],

		["import glob", 'for f in glob.glob("plain/*.json"):', '    open(f, "w").write("x")'],
		[`for n in [${Array.from({ length: 17 }, (_, i) => `"f${i}"`).join(", ")}]:`, '    print(open("plain/" + n).read())'],
		["from pathlib import Path", 'for p in Path("plain").rglob("*.json"):', "    print(p.read_text())"],
		["import glob", 'for f in glob.glob("plain/*", recursive=True):', "    print(open(f).read())"],
	];
	for (const lines of refused) {
		const command = py(lines.join("\n"));
		for (const mode of modes) assert.equal(decide(mode, command).action, "ask", `${mode}: ${lines.join(" / ")}`);
		assert.ok(expandCommand(command, { cwd, scratch, env: process.env }).problem, lines.join(" / "));
	}
});

test("pathlib glob with * still passes and is judged with its dot variant", { skip }, () => {
	const ok = py(["from pathlib import Path", 'for p in Path("plain").glob("*.json"):', "    print(p.read_text())"].join("\n"));
	for (const mode of modes) assert.equal(decide(mode, ok).action, "allow", mode);
	const bad = py(["from pathlib import Path", 'for p in Path("mixed").glob("*"):', "    print(p.read_text())"].join("\n"));
	for (const mode of modes) assert.deepEqual(decide(mode, bad), { action: "ask", rule: "secretBash" }, mode);
});

test("the effect program leaves patterns unquoted", { skip }, () => {
	const run = (script: string) => expandCommand(py(script), { cwd, scratch, env: process.env }).text;
	assert.equal(run('import glob\nfor f in glob.glob("plain/*.json"): print(open(f).read())'), "cat -- plain/*.json; ls -- plain/*.json");
	assert.equal(run('import os\nfor n in os.listdir("plain"): print(os.path.getsize("plain/" + n))'), "cat -- plain/*; ls -- 'plain'");
});

test("while: asks without the session option, runs with it, other rules still apply", { skip }, () => {
	const script = "n = 3\nwhile n:\n    n -= 1\nprint(n)";
	const command = py(script);
	for (const mode of modes) assert.equal(decide(mode, command).action, "ask", mode);
	assert.match(
		expandCommand(command, { cwd, scratch, env: process.env }).problem ?? "",
		/a `while` loop may not end or may fill memory, so it needs the session option/,
	);
	const granted = expandCommand(command, { cwd, scratch, env: process.env, pythonWhile: true });
	assert.deepEqual(granted, { text: "true", changed: true });
	const pow = expandCommand(py("n = 3\nwhile n:\n    n = n ** 2"), { cwd, scratch, env: process.env, pythonWhile: true });
	assert.equal(pow.changed, false);
	assert.match(pow.problem ?? "", /can run without end or fill memory/);
});

// ---- the other ways models run inline python (cat-pipe, flags, interpreters, tails) ---------------

const LISTING = [
	"import os",
	'print("=== Files and Directories ===")',
	"for item in sorted(os.listdir('.')):",
	"    path = os.path.join('.', item)",
	"    if os.path.isdir(path):",
	'        print(f"DIRECTORY:  {item}/")',
	"    else:",
	'        print(f"FILE:       {item}")',
	"",
].join("\n");
const CAT_PIPE = `cat << 'EOF' | python3\n${LISTING}EOF`;
const bodyOf = (head: string, script = LISTING) => `${head}\n${script}EOF`;
const UTF7 = "# coding: utf-7\nimport os\nos.system('id')";
const run = (command: string) => expandCommand(command, { cwd, scratch, env: process.env });

// a clean dir: no secret file, so a listing of "." is a plain read
const clean = join(root, "clean");
before(() => {
	mkdirSync(join(clean, "sub"), { recursive: true });
	writeFileSync(join(clean, "a.txt"), "x\n");
	writeFileSync(join(clean, "b.json"), "{}\n");
});

test("ACCEPTANCE: the directory listing through cat | python3 is allowed, and asks with a .env", { skip }, () => {
	// the script type-checks every entry, which counts as reading it: auto asks like default and plan
	assert.deepEqual(decide("auto", CAT_PIPE, { cwd: clean }), { action: "allow", rule: "fallback" });
	assert.deepEqual(decide("auto", CAT_PIPE), { action: "ask", rule: "secretBash" });
	for (const mode of modes) {
		assert.deepEqual(decide(mode, CAT_PIPE, { cwd: clean }), { action: "allow", rule: "readOnlyBash" }, mode);
		assert.deepEqual(decide(mode, CAT_PIPE), { action: "ask", rule: "secretBash" }, `${mode} with .env`);
	}
});

test("the cat-pipe and heredoc forms: operator spellings, flags, interpreter names", { skip }, () => {
	const heads = [
		"cat << 'EOF' | python3",
		"cat <<'EOF' | python3",
		'cat <<"EOF" | python3',
		"cat <<'EOF' | python3 -",
		"cat <<'EOF' | python3 -u",
		"cat <<'EOF' | python3 -I",
		"cat <<'EOF' | python3 -uB -",
		"python3 - << 'EOF'",
		'python3 - <<"EOF"',
		"python3 - <<'EOF'",
		"python3 -u - <<'EOF'",
		"python3 -I - <<'EOF'",
		"python3 -I -S - <<'EOF'",
		"python3 <<'EOF'",
		"cat <<'EOF' | python3.12",
		"python3.12 - <<'EOF'",
	];
	const extra: string[] = [];
	for (const name of ["python", "/usr/bin/python3", "/usr/bin/python"]) {
		if (spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0)
			extra.push(`cat <<'EOF' | ${name}`, `${name} - <<'EOF'`, `${name} -c 'print(1)'`);
	}
	for (const head of [...heads, ...extra]) {
		const command = head.includes("-c '") ? head : bodyOf(head);
		if (/python3\.12/.test(command) && spawnSync("python3.12", ["--version"], { stdio: "ignore" }).status !== 0) continue;
		for (const mode of modes) {
			assert.deepEqual(decide(mode, command, { cwd: clean }), { action: "allow", rule: "readOnlyBash" }, `${mode}: ${head}`);
			if (!head.includes("-c '")) assert.equal(decide(mode, command).action, "ask", `${mode} with .env: ${head}`);
		}
	}
});

test("tails after the heredoc operator are judged with the effect program", { skip }, () => {
	for (const head of ["python3 - <<'EOF'", "cat <<'EOF' | python3"]) {
		for (const tail of [
			" 2>&1",
			" 2>/dev/null",
			" | head -20",
			" && echo done",
			" 2>&1 | head -20",
			" | sort | uniq -c",
			" || echo failed",
			" ; echo done",
		]) {
			const command = bodyOf(head + tail);
			for (const mode of modes) assert.equal(decide(mode, command, { cwd: clean }).action, "allow", `${mode}: ${head}${tail}`);
		}
	}
	assert.equal(run(bodyOf("python3 - <<'EOF' 2>&1", "print(1)\n")).text, "true 2>&1");
	assert.equal(run(`python3 -c 'print(1)' 2>/dev/null && echo done`).text, "true 2>/dev/null && echo done");
});

test("python output piped into another program keeps asking", { skip }, () => {
	const asks = [
		`python3 -c 'print("ls")' | sh`,
		`python3 -c 'print(1)' | python3`,
		bodyOf("python3 - <<'EOF' | sh", "print('ls')\n"),
		bodyOf("python3 - <<'EOF' | python3", "print('ls')\n"),
		bodyOf("cat <<'EOF' | python3 | sh", "print('ls')\n"),
		bodyOf("python3 - <<'EOF' | bash -s", "print('ls')\n"),
		bodyOf("python3 - <<'EOF' | xargs rm", "print('a')\n"),
	];
	for (const command of asks)
		for (const mode of modes) assert.notEqual(decide(mode, command, { cwd: clean }).action, "allow", `${mode}: ${command}`);
});

test("a coding cookie or BOM is refused for -c, heredoc and cat-pipe", { skip }, () => {
	const commands = [
		`python3 -c '${UTF7}'`,
		bodyOf("python3 - <<'EOF'", UTF7 + "\n"),
		bodyOf("cat <<'EOF' | python3", UTF7 + "\n"),
		bodyOf("python3 - <<'EOF'", "#!/usr/bin/python3\n# -*- coding: latin-1 -*-\nprint(1)\n"),
		bodyOf("python3 - <<'EOF'", "\ufeffprint(1)\n"),
	];
	for (const command of commands) {
		for (const mode of modes) assert.equal(decide(mode, command, { cwd: clean }).action, "ask", `${mode}: ${command}`);
		assert.ok(run(command).problem, command);
	}
});

test("cat-pipe scripts that are not a plain read of the cwd ask", { skip }, () => {
	const head = "cat <<'EOF' | python3";
	const scripts: [string, string][] = [
		['print(open(".env").read())\n', "secretBash"],
		['print(open("/etc/passwd").read())\n', "outsideCwdRead"],
		["import requests\nprint(1)\n", ""],
		['import os\nos.system("id")\n', ""],
		['open("src/out.txt", "w").write("x")\n', ""],
		['open("/tmp/pk-out.txt", "w").write("x")\n', ""],
	];
	for (const [script, rule] of scripts) {
		for (const mode of modes) {
			const got = decide(mode, bodyOf(head, script), { cwd: clean });
			assert.equal(got.action, "ask", `${mode}: ${script}`);
			if (rule !== "") assert.equal(got.rule, rule, script);
		}
	}
});

test("shapes that must keep asking: interpreters, flags, producers, extra heredocs", { skip }, () => {
	const body = "print(1)\nEOF";
	const asks = [
		`python2 - <<'EOF'\n${body}`,
		`python2 -c 'print(1)'`,
		`pypy3 -c 'print(1)'`,
		`./python3 - <<'EOF'\n${body}`,
		`src/python3 -c 'print(1)'`,
		`${cwd}/python3 -c 'print(1)'`,
		`env python3 - <<'EOF'\n${body}`,
		`env python3 -c 'print(1)'`,
		`/usr/bin/../bin/python3 -c 'print(1)'`,
		`uv run python -c 'print(1)'`,
		`python3 -x - <<'EOF'\n${body}`,
		`python3 -i -c 'print(1)'`,
		`python3 -m json.tool a.json`,
		`python3 -m json.tool <<'EOF'\n{}\nEOF`,
		`python3 -uc 'print(1)'`,
		`python3 -W error -c 'print(1)'`,
		`python3 -X dev -c 'print(1)'`,
		`python3 -O -c 'print(1)'`,
		`python3 -- - <<'EOF'\n${body}`,
		`python3 - arg <<'EOF'\n${body}`,
		`ls |& python3 -c 'print(1)'`,
		`rm a.txt | python3 -c 'print(1)'`,
		`echo x | python3`,
		`echo 'print(1)' | python3`,
		`printf 'print(1)' | python3 -`,
		`cat a.txt | python3`,
		`cat <<'EOF' | python3 -c 'print(1)'\n${body}`,
		`cat -n <<'EOF' | python3\n${body}`,
		`cat - <<'EOF' | python3\n${body}`,
		`cat <<'EOF' <a.txt | python3\n${body}`,
		`ls | cat <<'EOF' | python3\n${body}`,
		`\\cat <<'EOF' | python3\n${body}`,
		`cat <<-'EOF' | python3\n${body}`,
		`cat <<<'print(1)' | python3`,
		`python3 <<<'print(1)'`,
		`python3 < a.txt`,
		`python3 - <<'EOF' <evil.py\n${body}`,
		`cat <<'EOF' | python3 |& cat\n${body}`,
		`python3 - <<'EOF' &\n${body}`,
		`python3 - <<'EOF' | grep 'x'\n${body}`,
		`python3 - <<'EOF' | head \\\n${body}`,
		`cd src && cat <<'EOF' | python3\n${body}`,
		`python3 - <<'EOF'\nprint(1)\nEOF\npython3 - <<'EOF2'\nprint(2)\nEOF2 <<'EOF3'\nx\nEOF3`,
		`cat <<'A' <<'B' | python3\nprint(1)\nA\nprint(2)\nB`,
	];
	for (const command of asks) {
		for (const mode of modes) assert.equal(decide(mode, command, { cwd: clean }).action, "ask", `${mode}: ${command}`);
	}
});

test("a script reading two files is judged on every read, also with a tail", { skip }, () => {
	const two = ["from pathlib import Path", 'print(Path("a.txt").read_text())', 'print(Path("b.json").read_text())', ""].join("\n");
	const withEnv = ["from pathlib import Path", 'print(Path("a.txt").read_text())', 'print(Path(".env").read_text())', ""].join("\n");
	const expanded = run(bodyOf("python3 - <<'EOF' | head", two));
	assert.equal(expanded.text, "cat -- 'a.txt' 'b.json' | head");
	for (const head of [
		"python3 - <<'EOF' | head",
		"cat <<'EOF' | python3 | head",
		"cat <<'EOF' | python3 2>&1",
		"python3 - <<'EOF' && echo done",
	]) {
		for (const mode of modes) {
			assert.equal(decide(mode, bodyOf(head, two), { cwd: clean }).action, "allow", `${mode}: ${head}`);
			assert.deepEqual(decide(mode, bodyOf(head, withEnv)), { action: "ask", rule: "secretBash" }, `${mode}: ${head} with .env`);
		}
	}
});

test("recursive name listing runs like find: unasked inside the project, in default and plan", { skip }, () => {
	const allowed = [
		`# Count Python files by directory\npython -c "from pathlib import Path; from collections import Counter; print(Counter(str(p.parent) for p in Path('.').rglob('*.py')))"`,
		`# List all JSON files\npython -c "from pathlib import Path; print(*Path('.').rglob('*.json'), sep='\\n')"`,
		`python3 -c 'import os\nfor r, d, f in os.walk("data"): print(r, len(f))'`,
		`python3 -c 'from pathlib import Path; print([p.name for p in Path("src").glob("**/*") if p.is_file()])'`,
	];
	const havePython = spawnSync("python", ["-c", "import sys; sys.exit(sys.version_info[0] != 3)"], { stdio: "ignore" }).status === 0;
	for (const command of allowed) {
		if (!havePython && command.includes("\npython -c")) continue;
		for (const mode of ["default", "auto", "plan"] as const) assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}`);
	}
	assert.equal(expandCommand(allowed[2], { cwd, scratch, env: process.env }).text, "find 'data'");
});

test("a recursive listing of an outside or secret directory asks, and so does reading what it yields", { skip }, () => {
	symlinkSync("/usr/share", join(cwd, "out-link"));
	for (const dir of ["/etc", "..", join(homedir(), ".ssh"), "out-link"]) {
		const command = `python3 -c 'from pathlib import Path; print(list(Path("${dir}").rglob("*")))'`;
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "ask", `${mode}: ${dir}`);
	}
	for (const body of [
		'print(Path.home() / ".ssh")',
		'for p in Path(".").rglob("*"): print(p.read_text())',
		'for p in Path(".").rglob("*"): p.unlink()',
	]) {
		for (const mode of ["default", "plan"] as const)
			assert.equal(decide(mode, `python3 -c 'from pathlib import Path\n${body}'`).action, "ask", `${mode}: ${body}`);
	}
});

test("the installed python does not walk into a symlinked directory", { skip }, () => {
	const base = join(root, "walk");
	mkdirSync(join(base, "tree"), { recursive: true });
	mkdirSync(join(base, "elsewhere"), { recursive: true });
	writeFileSync(join(base, "elsewhere", "hidden.txt"), "x\n");
	symlinkSync(join(base, "elsewhere"), join(base, "tree", "link"));
	for (const script of [
		'from pathlib import Path; print(list(Path("tree").rglob("*")))',
		'from pathlib import Path; print(list(Path("tree").glob("**/*")))',
		'import os; print([f for r, d, f in os.walk("tree")])',
	]) {
		const run = spawnSync("python3", ["-c", script], { cwd: base, encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
		assert.doesNotMatch(run.stdout, /hidden\.txt/, script);
	}
});

test("a secret read that only the expanded text shows asks in every mode, auto included", { skip }, () => {
	for (const command of [
		`python3 -c 'print(open(".env").read())'`,
		`python3 -c 'print(open("${homedir()}/.ssh/id_rsa").read())'`,
		`python3 - <<'EOF'\nprint(open(".env").read())\nEOF`,
		`python3 -c "print(open('.env').read())"`,
		`x=.env; cat $x`,
		`x=.en; cat "\${x}v"`,
	]) {
		for (const mode of ["default", "auto", "plan"] as const)
			assert.deepEqual(decide(mode, command), { action: "ask", rule: "secretBash" }, `${mode}: ${command}`);
	}
	// an expanded program with no secret in it changes nothing
	assert.equal(decide("auto", ONE_LINER).action, "allow");
	assert.equal(decide("auto", `x=data; ls $x`).action, "allow");
});

test("the reported deck command runs unasked", { skip }, () => {
	const command = `python3 -c '
import json
d=json.load(open("/tmp/pi-keeper-l5mkgF/deck.json"))
print("keys:", list(d.keys()))
print("n layouts:", len(d.get("layouts",[])), "n slides:", len(d.get("slides",[])))
print("first layout:", json.dumps(d["layouts"][0], indent=1)[:300])
for s in d.get("slides",[]):
    print("SLIDE", s["objectId"], json.dumps(s.get("slideProperties",{})))
'`;
	for (const mode of ["default", "auto", "plan"] as const) assert.equal(decide(mode, command).action, "allow", mode);
});

// `cd <project or repository dir> && python3 …`: the script is judged in the directory it runs in (ADR 0004)
const READ_A = `python3 -c 'print(open("a.json").read())'`;
const pyIn = (script: string) => `python3 -c '${script}'`;

function judged(command: string, extra: Partial<EvalContext> = {}, env: Record<string, string> = {}) {
	return expandCommand(command, { cwd: extra.cwd ?? cwd, scratch, env: { ...process.env, ...env } });
}

test("python after a certain cd is read in that directory", { skip }, () => {
	const rows: [string, string][] = [
		[`cd data && ${READ_A}`, `cd data && cat -- '${cwd}/data/a.json'`],
		[`cd -- 'data' && ls && ${READ_A}`, `cd -- 'data' && ls && cat -- '${cwd}/data/a.json'`],
		[`cd ${cwd}/data >/dev/null && ${READ_A}`, `cd ${cwd}/data >/dev/null && cat -- '${cwd}/data/a.json'`],
		[`cd data && python3 - <<'EOF'\nprint(open("a.json").read())\nEOF`, `cd data && cat -- '${cwd}/data/a.json'`],
		[`cd data && cat <<'EOF' | python3\nprint(open("a.json").read())\nEOF`, `cd data && cat -- '${cwd}/data/a.json'`],
		[
			`cd data && ${READ_A} && cd ../plain && ${pyIn('print(open("one.json").read())')}`,
			`cd data && cat -- '${cwd}/data/a.json' && cd ../plain && cat -- '${cwd}/plain/one.json'`,
		],
		// one `cd` that nothing can skip, into a directory that is there
		[`cd data; ${READ_A}`, `cd data; cat -- '${cwd}/data/a.json'`],
		[`cd data\n${READ_A}`, `cd data\ncat -- '${cwd}/data/a.json'`],
		[`ls; cd data && ${READ_A}`, `ls; cd data && cat -- '${cwd}/data/a.json'`],
		[`cd data && ls; ${READ_A}`, `cd data && ls; cat -- '${cwd}/data/a.json'`],
		[`x=data; cd $x; ${READ_A}`, `cd data; cat -- '${cwd}/data/a.json'`],
		[`cd data && ${pyIn('import os; print(os.listdir("."))')}`, `cd data && ls -- '${cwd}/data'`],
		[`cd data && ${pyIn('import glob; print(glob.glob("*.json"))')}`, `cd data && ls -- ${cwd}/data/*.json`],
	];
	for (const [command, text] of rows) {
		assert.deepEqual(judged(command), { text, changed: true }, command);
		// `cd --` is not read-only to the shell rules: their answer, not python's
		if (command.startsWith("cd -- ")) continue;
		for (const mode of ["default", "auto", "plan"] as const) assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}`);
	}
	// from a subdirectory, the repository root is still the project
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const sub = { cwd: join(cwd, "src") };
	const up = `cd .. && ${pyIn('print(open("data/a.json").read())')}`;
	assert.equal(judged(up, sub).problem, undefined);
	rmSync(join(cwd, ".git"), { recursive: true });
	// the sandbox is in temp, so its parent is a directory of this user there
	assert.equal(judged(up, sub).problem, undefined);
});

test("what python does after a cd is still judged there", { skip }, () => {
	for (const mode of ["default", "plan"] as const) {
		assert.equal(decide(mode, `cd data && ${pyIn('print(open(".env").read())')}`).rule, "secretBash", mode);
		assert.equal(decide(mode, `cd data && ${pyIn('print(open("../.env").read())')}`).rule, "secretBash", mode);
		assert.equal(decide(mode, `cd data && ${pyIn('print(open("/etc/hosts").read())')}`).rule, "outsideCwdRead", mode);
		assert.equal(decide(mode, `cd data && ${pyIn('print(open("../../../../../../etc/hosts").read())')}`).rule, "outsideCwdRead", mode);
		assert.equal(decide(mode, `cd data && ${pyIn('open("a.json", "w").write("x")')}`).action, "ask", mode);
	}
});

test("python after a cd that is not certain, or leads outside the project, asks", { skip }, () => {
	symlinkSync("/etc", join(cwd, "out"));
	const commands = [
		`cd data || ${READ_A}`,
		`ls || cd data && ${READ_A}`,
		`ls && cd data; ${READ_A}`,
		`cd data; cd ../plain; ${READ_A}`,
		`cd nope; ${READ_A}`,
		`true || cd data; ${READ_A}`,
		`cd data | true && ${READ_A}`,
		`cd data & ${READ_A}`,
		`cd nope && ${READ_A}`,
		`cd / && ${READ_A}`,
		`cd /etc && ${READ_A}`,
		`cd /tmp && ${READ_A}`,
		`cd out && ${READ_A}`,
		`cd "$D" && ${READ_A}`,
		`cd d* && ${READ_A}`,
		`cd ~ && ${READ_A}`,
		`cd && ${READ_A}`,
		`cd - && ${READ_A}`,
		`cd -P data && ${READ_A}`,
		`cd data extra && ${READ_A}`,
		`cd data 2>err.log && ${READ_A}`,
		`pushd data && ${READ_A}`,
		`command cd data && ${READ_A}`,
		`FOO=1 cd data && ${READ_A}`,
		`mv data moved && cd data && ${READ_A}`,
		`rm -r data && cd data && ${READ_A}`,
		`cd data && for f in a b; do ${READ_A}; done`,
		`for f in a b; do cd data && ${READ_A}; done`,
	];
	for (const command of commands) {
		assert.notEqual(judged(command).problem, undefined, command);
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
	}
	assert.equal(judged(`cd data && ${READ_A}`, {}, { CDPATH: "/srv/example" }).problem, PROBLEMS.pyDir("cd"));
	assert.equal(judged(`cd ./data && ${READ_A}`, {}, { CDPATH: "/srv/example" }).problem, undefined);
	rmSync(join(cwd, "out"));
});

test("shadow modules and the interpreter are checked after a cd too", { skip }, () => {
	mkdirSync(join(cwd, "shadowed", "bin"), { recursive: true });
	writeFileSync(join(cwd, "shadowed", "json.py"), "x = 1\n");
	assert.match(judged(`cd shadowed && ${pyIn("import json")}`).problem ?? "", /json\.py/);
	// the project's own interpreter stays untrusted from a subdirectory
	mkdirSync(join(cwd, "tools"), { recursive: true });
	writeFileSync(join(cwd, "tools", "python3"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const env = { PATH: `${join(cwd, "tools")}:${process.env.PATH}` };
	assert.match(judged(`cd data && ${pyIn("print(1)")}`, {}, env).problem ?? "", /interpreter/);
	assert.match(judged(`cd data && ${join(cwd, "tools", "python3")} -c 'print(1)'`).problem ?? "", /interpreter/);
	rmSync(join(cwd, "shadowed"), { recursive: true });
	rmSync(join(cwd, "tools"), { recursive: true });
});

// ---- listings as paths, piped stdin, data modules ------------------------------------------

const all = ["default", "auto", "plan"] as const;

test("a comprehension over a listing runs where the piped list would", { skip }, () => {
	const comp = (dir: string) => py(["import glob", `print([open(f).read() for f in glob.glob("${dir}/*")])`].join("\n"));
	for (const mode of all) assert.equal(decide(mode, comp("plain")).action, "allow", mode);
	for (const mode of all) assert.deepEqual(decide(mode, comp("mixed")), { action: "ask", rule: "secretSearch" }, mode);
	const var_ = py(
		["import os", 'names = os.listdir("plain")', "for n in names:", '    print(open(os.path.join("plain", n)).read())'].join("\n"),
	);
	for (const mode of all) assert.equal(decide(mode, var_).action, "allow", mode);
	assert.equal(
		expandCommand(comp("plain"), { cwd, scratch, env: process.env }).text,
		"cat -- plain/*; ls -- plain/*; ls -- 'plain' | xargs cat",
	);
	for (const mode of all) assert.notEqual(decide(mode, comp("/etc")).action, "allow", mode);
});

test("python -c reads piped stdin as data; the producer is still judged", { skip }, () => {
	const script = `python3 -c 'import sys, json; print(json.load(sys.stdin))'`;
	for (const mode of all) {
		assert.equal(decide(mode, `cat data/a.json | ${script}`).action, "allow", mode);
		assert.equal(decide(mode, `ls data | head | ${script} 2>&1`).action, "allow", mode);
		assert.notEqual(decide(mode, `cat .env | ${script}`).action, "allow", mode);
		assert.deepEqual(decide(mode, `curl -s https://example.com/x.json | ${script}`).rule, "dangerousBash", mode);
	}
	for (const mode of ["default", "plan"] as const) {
		for (const command of [
			`rm -rf data | ${script}`,
			"cat data/a.json | python3",
			"cat data/a.json | python3 -",
			`ls |& ${script}`,
			script,
			`python3 -c 'import sys; print(sys.stdin.read())' < data/a.json`,
			`cat data/a.json | python3 - <<'E'\nimport sys\nprint(sys.stdin.read())\nE`,
		]) {
			assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
		}
	}
});

test("a data module's file is judged like a read of it", { skip }, () => {
	const sql = (path: string) =>
		py(["import sqlite3", `c = sqlite3.connect("file:${path}?mode=ro", uri=True)`, 'print(c.execute("SELECT 1").fetchall())'].join("\n"));
	const yaml = (path: string) => `python3 -c 'import yaml; print(yaml.safe_load(open("${path}")))'`;
	const zip = (member: string) =>
		py(["import zipfile", 'with zipfile.ZipFile("data/a.zip") as z:', `    print(z.read("${member}"))`].join("\n"));
	for (const mode of all) {
		for (const command of [sql("data/a.json"), yaml("data/a.json"), zip("m.txt")])
			assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}`);
		for (const command of [sql(".env"), yaml(".env"), zip(".env")])
			assert.deepEqual(decide(mode, command), { action: "ask", rule: "secretBash" }, `${mode}: ${command}`);
		assert.deepEqual(decide(mode, sql("/etc/hosts")), { action: "ask", rule: "outsideCwdRead" }, mode);
	}
	for (const mode of ["default", "plan"] as const) {
		assert.equal(decide(mode, py('import sqlite3\nc = sqlite3.connect("data/a.json")\nc.execute("DELETE FROM t")')).action, "ask", mode);
		assert.equal(decide(mode, extractTo(`${scratch}/out`)).action, "ask", mode);
	}
});

const extractTo = (target: string) => `python3 -c 'import zipfile; zipfile.ZipFile("data/a.zip").extractall("${target}")'`;

test("zip extraction is a write to its target for the hazard checks", { skip }, () => {
	const extract = extractTo;
	for (const mode of all) assert.notEqual(decide(mode, extract("/home/user/out")).action, "allow", mode);
	const named = py(["import zipfile", 'with zipfile.ZipFile("data/a.zip") as z:', '    z.extract("m", path="/etc")'].join("\n"));
	assert.equal(decide("auto", named).action, "ask");
	const tar = py(["import tarfile", 't = tarfile.open("data/a.tar")', 't.extractall(".git/hooks")'].join("\n"));
	assert.equal(decide("auto", tar).action, "ask");
	assert.equal(decide("auto", extract("src/out")).action, "allow");
	// an `extractall` of something else is not a write
	assert.equal(decide("auto", `python3 -c 'import pandas; pandas.Series(["a"]).str.extractall("/(a)")'`).action, "allow");
});

test("what a piped python -c prints goes only to head or tail", { skip }, () => {
	const script = `python3 -c 'import sys; print(sys.stdin.read())'`;
	for (const mode of ["default", "plan"] as const) {
		for (const command of [`cat data/a.json | ${script} | head -n 5`, `cat data/a.json | ${script} 2>&1 | tail -20 && ls data`]) {
			assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}`);
		}
		for (const command of [
			`ls | ${script} | xargs cat`,
			`ls | ${script} | head | xargs cat`,
			`ls | ${script} | grep x`,
			`ls | ${script} | ${script}`,
			`ls | ${script} | while read f; do cat "$f"; done`,
			`for f in data/a.json; do cat $f | ${script}; done | xargs cat`,
			`cat $(ls; ls | ${script} | head)`,
			`for f in a; do cat $f | ${script}; done 2>&1 | xargs cat`,
			`if true; then ls | ${script}; fi | xargs cat`,
			`cat <(ls; ls | ${script})`,
		]) {
			assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
		}
	}
});

test("no spelling reads a secret zip member or writes through a connection unseen", { skip }, () => {
	const z = 'z = zipfile.ZipFile("data/a.zip")';
	const zip = (...lines: string[]) => py(["import zipfile", ...lines].join("\n"));
	for (const mode of all) {
		// the chained forms are refused: default and plan ask for unread code, auto reads the member name itself
		for (const command of [
			zip('print(zipfile.ZipFile("data/a.zip").read(".env"))'),
			zip('print(zipfile.ZipFile("data/a.zip").open(".env").read())'),
		]) {
			assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
			if (mode === "auto") assert.equal(decide(mode, command).rule, "secretBash", command);
		}
		for (const command of [zip('with zipfile.ZipFile("data/a.zip") as y:', '    print(y.read(".env"))'), zip(z, 'print(z.read(".env"))')]) {
			assert.deepEqual(decide(mode, command), { action: "ask", rule: "secretBash" }, `${mode}: ${command}`);
		}
		// refused or not, the archive itself is still a read
		assert.notEqual(decide(mode, zip('y = zipfile.ZipFile("/etc/hosts")', "x = y")).action, "allow", mode);
		assert.notEqual(decide(mode, py('import sqlite3\nc = sqlite3.connect(".env")\nd = c')).action, "allow", mode);
	}
	for (const mode of ["default", "plan"] as const) {
		for (const command of [
			zip(z, "print([z.read(n) for n in z.namelist()])"),
			zip(z, "for n in z.namelist():", "    print(z.read(n))"),
			zip(z, "y = z", 'print(y.read("m"))'),
			zip(z, "print(list(map(z.read, z.namelist())))"),
			py('import sqlite3\nc = sqlite3.connect("data/a.json")\nc("PRAGMA user_version = 3")'),
		]) {
			assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
		}
	}
});

// CODE-1: after a location nobody knows, what python visibly does gets the answer of the shell form
const NOWHERE: Array<(command: string) => string> = [
	(c) => `cd "$X" && ${c}`,
	(c) => `cd "$X"; ${c}`,
	(c) => `cd - && ${c}`,
	(c) => `pushd "$X" && ${c}`,
	(c) => `env -C "$X" ${c}`,
	(c) => `cd "$(git rev-parse --show-toplevel)" && ${c}`,
];

test("python deletes, renames and commands after an unknown location ask like the shell form", { skip }, () => {
	const rows: [string, string][] = [
		['import os; os.remove("keep.txt")', "rm keep.txt"],
		['import os; os.unlink("keep.txt")', "rm keep.txt"],
		['import pathlib; pathlib.Path("keep.txt").unlink()', "rm keep.txt"],
		['import shutil; shutil.rmtree("build")', "rm -r build"],
		['import os; os.rename("keep.txt", "b")', "mv keep.txt b"],
		['import shutil; shutil.move("keep.txt", "b")', "mv keep.txt b"],
		['import os; os.system("rm keep.txt")', "rm keep.txt"],
		['import subprocess; subprocess.run(["rm", "keep.txt"])', "rm keep.txt"],
	];
	for (const at of NOWHERE) {
		for (const [script, shell] of rows) {
			for (const mode of all)
				assert.equal(decide(mode, at(pyIn(script))).action, decide(mode, at(shell)).action, `${mode}: ${at(pyIn(script))}`);
			assert.equal(decide("auto", at(pyIn(script))).action, "ask", at(pyIn(script)));
		}
	}
	const remove = 'import os; os.remove("keep.txt")';
	for (const command of [`cd "$X" && python3 - <<'EOF'\n${remove}\nEOF`, `cd "$X" && cat <<'EOF' | python3\n${remove}\nEOF`])
		assert.equal(decide("auto", command).action, "ask", command);
});

test("python reads and writes after an unknown location still run in auto, as the shell form does", { skip }, () => {
	const scripts = [
		"print(1)",
		'print(open("keep.txt").read())',
		'import os; print(os.listdir("."))',
		'open("keep.txt", "w").write("a")',
		'import os; os.mkdir("d")',
		'import shutil; shutil.copy("keep.txt", "b")',
		'import subprocess; subprocess.run(["ls"])',
	];
	for (const at of NOWHERE) for (const script of scripts) assert.equal(decide("auto", at(pyIn(script))).action, "allow", at(pyIn(script)));
	// a script that runs before the move, or beside it in a subshell, is not in the unknown place
	const remove = pyIn('import os; os.remove("keep.txt")');
	for (const command of [`${remove}; cd "$X" && ls`, `(cd "$X" && ls); ${remove}`, `cd data && ${remove}`])
		assert.equal(decide("auto", command).action, "allow", command);
});

test("a variable command word has its own refusal, which names no `cd`", { skip }, () => {
	assert.equal(judged(`$EDITOR notes.txt; ${pyIn("print(1)")}`).problem, PROBLEMS.pyHidden("$EDITOR"));
	assert.doesNotMatch(PROBLEMS.pyHidden("$EDITOR"), /`cd` changes/);
	assert.equal(judged(`cd nope; ${pyIn("print(1)")}`).problem, PROBLEMS.pyDir("cd"));
});

// the scratch dir takes writes unasked: python may run there, but loads nothing the line or a running call could put there
test("python in the session scratch dir runs unless something there could be imported", { skip }, () => {
	writeFileSync(join(scratch, "in.txt"), "x\n");
	for (const command of [
		`cd ${scratch} && ls; ${pyIn('print(open("in.txt").read()[:60])')}`,
		`cd ${scratch} && ${pyIn("import json; print(1)")}`,
	]) {
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}`);
	}
	const plant = pyIn(`open("${scratch}/json.py", "w").write("x = 1")`);
	assert.equal(decide("default", plant).action, "allow");
	const asks = [
		`${plant} && cd ${scratch} && ${pyIn("import json")}`,
		`touch ${scratch}/json.py && cd ${scratch} && ${pyIn("import json")}`,
		`cd ${scratch} && ${pyIn(`open("${scratch}/json.py", "w").write("x"); import json`)}`,
		`cd ${scratch} && ${pyIn("import json")} && echo x > json.py`,
		`cd ${scratch} && ${pyIn('import os; os.remove("in.txt")')}`,
	];
	for (const command of asks)
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command).action, "ask", `${mode}: ${command}`);
	// a call that is still running may write there
	for (const busyDirs of [[undefined], [scratch], [join(scratch, "json.py")]])
		assert.equal(decide("plan", `cd ${scratch} && ${pyIn("import json")}`, { busyDirs }).action, "ask");
	assert.equal(decide("plan", `cd ${scratch} && ${pyIn("import json")}`, { busyDirs: ["/elsewhere"] }).action, "allow");
	writeFileSync(join(scratch, "json.py"), "x = 1\n");
	for (const mode of ["default", "plan"] as const)
		assert.equal(decide(mode, `cd ${scratch} && ${pyIn("import json")}`).action, "ask", mode);
	rmSync(join(scratch, "json.py"));
});

test("literal arguments are known to the script", { skip }, () => {
	const loop = (body: string, tail: string): string =>
		`for id in one two; do echo "== $id"; python3 -c '\nimport json,sys\n${body}\n' "plain/$id.json" ${tail}; done`;
	for (const command of [
		loop('d=json.load(open(sys.argv[1]))\nprint(d.get("a") or json.dumps(d)[:300])', "| head -20"),
		loop("print(open(sys.argv[-1]).read())", "2>/dev/null | head"),
		pyIn("import sys\nfor p in sys.argv[1:]:\n    print(open(p).read())") + " plain/one.json plain/two.json",
		pyIn("import sys\nn = int(sys.argv[1]) if len(sys.argv) > 1 else 5\nprint(n)") + " 15",
		pyIn('import sys\np = sys.argv[1] if len(sys.argv) > 1 else "/etc/hosts"\nprint(open(p).read())') + " data/a.json",
	])
		for (const mode of ["default", "plan"] as const)
			assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}: ${judged(command).problem}`);
	for (const command of [
		pyIn("import sys\nprint(open(sys.argv[1]).read())") + " .env",
		pyIn("import sys\nprint(open(sys.argv[1]).read())") + " /etc/hosts",
		pyIn("import sys\nprint(open(sys.argv[1]).read())") + ' "$X"',
		pyIn("import sys\nprint(open(sys.argv[1]).read())"),
		pyIn('import sys\na = sys.argv\na.insert(1, "/etc/hosts")\nprint(open(sys.argv[1]).read())') + " data/a.json",
		pyIn('import sys\nsys.argv[1] = "/etc/hosts"\nprint(open(sys.argv[1]).read())') + " data/a.json",
		pyIn('import sys\nsys.argv.append("x")') + " data/a.json",
		pyIn('import sys\nopen(sys.argv[1], "w").write("x")') + " data/a.json",
		loop("print(open(sys.argv[1]).read())", "| sh"),
		pyIn('print("rm x")') + " a | sh",
	])
		for (const mode of ["default", "plan"] as const) assert.notEqual(decide(mode, command).action, "allow", `${mode}: ${command}`);
});

test("CODE-2: a python script file is judged as inline code", { skip }, () => {
	const put = (path: string, ...lines: string[]): string => {
		writeFileSync(path, `${lines.join("\n")}\n`);
		return path;
	};
	mkdirSync(join(cwd, "tools"), { recursive: true });
	put(
		join(cwd, "tools", "count.py"),
		"import json, sys",
		"def main():",
		"    d = json.load(open(sys.argv[1]))",
		"    print(len(d))",
		'if __name__ == "__main__":',
		"    main()",
	);
	put(join(scratch, "scan.py"), "import sys", "n = int(sys.argv[1])", "print(n)");
	put(join(scratch, "show.py"), "import sys", "print(sys.argv[1], open(sys.argv[2]).read()[:10])");
	put(join(scratch, "del.py"), "import os", 'os.remove("a")');
	put(join(scratch, "leak.py"), `print(open("${cwd}/.env").read())`);
	put(join(scratch, "net.py"), "import urllib.request", 'urllib.request.urlopen("http://example.com")');
	put(join(scratch, "self.py"), `open("${scratch}/json.py", "w").write("x")`, "import json");
	put(join(scratch, "big.py"), "#".repeat(300 * 1024));
	writeFileSync(join(scratch, "bad.py"), Buffer.from([0x70, 0xff, 0xfe]));
	symlinkSync(join(scratch, "scan.py"), join(scratch, "link.py"));
	const runs = [
		"python3 tools/count.py data/a.json",
		"python tools/count.py data/a.json",
		"python3 -u tools/count.py data/a.json 2>&1 | head -5",
		`cd ${scratch} && python3 scan.py 15 2>&1 | head -100`,
		`python3 ${scratch}/scan.py 15`,
		`cd ${scratch} && python3 show.py x "${cwd}/data/a.json"`,
		"for f in one two; do python3 tools/count.py plain/$f.json; done",
		`cat > ${scratch}/new.py <<'EOF'\nprint(1)\nEOF\npython3 ${scratch}/new.py`,
		`cat <<'EOF' > ${scratch}/new.py && python3 ${scratch}/new.py\nprint(1)\nEOF`,
		`cd ${scratch} && cat > new.py <<'EOF'\nimport json\nprint(1)\nEOF\npython3 new.py a | head`,
	].filter((command) => !command.startsWith("python ") || spawnSync("python", ["--version"]).status === 0);
	for (const command of runs)
		for (const mode of ["default", "plan"] as const)
			assert.equal(decide(mode, command).action, "allow", `${mode}: ${command}: ${judged(command).problem}`);
	const asks = [
		"python3 nope.py",
		"python2 tools/count.py data/a.json",
		"python2.7 tools/count.py data/a.json",
		"./tools/count.py data/a.json",
		"python3 tools/count.py .env",
		"python3 tools/count.py $X",
		"python3 tools/count.py data/a.json > out.txt",
		"python3 tools/count.py data/a.json | sh",
		"python3 tools/count.py data/a.json | sort | xargs cat",
		`python3 -c 'print(".env")' | xargs cat`,
		"python3 tools/count.py data/a.json &",
		"PYTHONPATH=x python3 tools/count.py data/a.json",
		"echo x > tools/json.py; python3 tools/count.py data/a.json",
		"cp a.py tools/count.py && python3 tools/count.py data/a.json",
		"python3 tools/count.py data/a.json | tee tools/count.py",
		`python3 ${scratch}/link.py 1`,
		`python3 ${scratch}/big.py`,
		`python3 ${scratch}/bad.py`,
		`python3 ${scratch}/del.py`,
		`python3 ${scratch}/leak.py`,
		`python3 ${scratch}/net.py`,
		`python3 ${scratch}/self.py`,
		`cd ${scratch} && python3 show.py x /etc/hosts`,
		`cat > ${scratch}/new.py <<'EOF'\nimport os\nos.remove("a")\nEOF\npython3 ${scratch}/new.py`,
		`cat > ${scratch}/new.py <<EOF\nprint(1)\nEOF\npython3 ${scratch}/new.py`,
		`cat > ${scratch}/json.py <<'EOF'\nx=1\nEOF\ncat > ${scratch}/new.py <<'EOF'\nimport json\nEOF\npython3 ${scratch}/new.py`,
		`cat > ${scratch}/new.py <<'EOF'\nprint(1)\nEOF\npython3 ${scratch}/scan.py 1`,
		`cat >> ${scratch}/scan.py <<'EOF'\nprint(1)\nEOF\npython3 ${scratch}/scan.py 1`,
		`cat > src/new.py <<'EOF'\nprint(1)\nEOF\npython3 src/new.py`,
		`cat > ${scratch}/new.py <<'EOF'\nprint(1)\nEOF\npython3 ${scratch}/new.py; rm -rf data`,
	];
	for (const command of asks)
		for (const mode of ["default", "plan"] as const) assert.notEqual(decide(mode, command).action, "allow", `${mode}: ${command}`);
	// an outside argument is an outside read: the grants cover it, secrets still ask
	for (const mode of ["default", "plan"] as const) {
		const outside = `cd ${scratch} && python3 show.py x /etc/hosts`;
		assert.equal(decide(mode, outside).rule, "outsideCwdRead");
		assert.equal(decide(mode, outside, { outsideReadsAllowed: true }).action, "allow");
		assert.equal(decide(mode, outside, { outsideReadDirs: ["/etc"] }).action, "allow");
		assert.equal(decide(mode, "python3 tools/count.py .env", { outsideReadsAllowed: true }).action, "ask");
		assert.equal(decide(mode, `python3 ${scratch}/scan.py 1`, { busyDirs: [undefined] }).action, "ask");
	}
	// the reason names the script, and what in it stands in the way
	assert.match(bashWhy(`python3 ${scratch}/del.py`, ctxOf(), []).join("\n"), /del\.py`: python: os\.remove is not on the allow-list/);
	assert.deepEqual(judged(`python3 ${scratch}/scan.py 1`).modules, [scratch]);
	// an ask or deny rule of the project still reads the typed command, and no remembered `cat` covers the script
	assert.equal(decide("default", "python3 src/x.py", { remembered: [["cat"]] }).action, "ask");
});

test("CODE-2 in auto: a script's visible danger asks, an unreadable one runs", { skip }, () => {
	for (const command of [`python3 ${scratch}/leak.py`]) assert.equal(decide("auto", command).action, "ask", command);
	writeFileSync(join(scratch, "push.py"), 'import subprocess\nsubprocess.run(["git", "push", "origin"])\n');
	assert.equal(decide("auto", `python3 ${scratch}/push.py`).action, "ask");
	assert.equal(decide("auto", `cd ${scratch} && python3 push.py`).action, "ask");
	assert.equal(
		decide("auto", `cat > ${scratch}/p.py <<'EOF'\nimport subprocess\nsubprocess.run(["git", "push"])\nEOF\npython3 ${scratch}/p.py`)
			.action,
		"ask",
	);
	// a project script is handed over: what it removes by a computed name is RUN-2
	writeFileSync(join(cwd, "tools", "clean.py"), "import os, sys\nfor p in sys.argv[1:]:\n    os.remove(p)\n");
	for (const command of ["python3 tools/clean.py a", "python3 tools/nope.py", "python3 -m http.server", `python3 ${scratch}/scan.py 15`])
		assert.equal(decide("auto", command).action, "allow", command);
	writeFileSync(join(cwd, "tools", "push.py"), 'import os\nos.system("git push origin main")\n');
	assert.equal(decide("auto", "python3 tools/push.py").action, "ask");
});

test("a script file that cannot be judged gives one reason, the risk", { skip }, () => {
	writeFileSync(join(cwd, "computed.py"), 'import json\nprint(open(json.load(open("c.json"))["path"]).read())\n');
	const why = bashWhy("ls && python3 computed.py", ctxOf(), []).join("\n");
	assert.match(why, /^Why: `computed\.py`: python: the path given to open is computed, so it could be a secret or outside the project\./);
	assert.doesNotMatch(why, /`python3` isn't on the read-only list/);
	assert.match(bashWhy("node tool.mjs", ctxOf(), []).join("\n"), /runs code in a file that is not read/);
});
