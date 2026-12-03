/**
 * Runs that must not hide: a script the check did not read, a danger beside one, text a command hands to a shell
 * (ADR 0001, 0006). Each group has its near miss. Synthetic commands only, and none is run.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { programOf } from "../../extensions/rules/evaluate.ts";
import { engineSandbox } from "../mocks/engine.ts";

const skip = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed";
const { bash, cwd, other, root, ctx } = engineSandbox();
const scratch = createScratchDir();
after(() => rmSync(scratch, { recursive: true, force: true }));
const own = { scratchDir: scratch };
const file = (name: string, text: string, dir = cwd): string => {
	writeFileSync(join(dir, name), text);
	return join(dir, name);
};
const write = (path: string, text = "print(1)"): string => `cat > ${path} <<'EOF'\n${text}\nEOF`;

describe("CODE-2: a script written in the command is read from the command only when that write happens", { skip }, () => {
	file("w.py", "open('src/new.py','w').write('x')\n", scratch);
	mkdirSync(join(scratch, "dir.py"));
	const path = join(scratch, "w.py");
	const fresh = join(scratch, "fresh.py");
	for (const mode of ["default", "plan"] as const) {
		for (const [name, command] of [
			["after a failed command", `false && ${write(path)}\npython3 ${path}`],
			["after one that may succeed", `test -f a.txt || ${write(path)}\npython3 ${path}`],
			["after a cd that fails", `cd ${join(scratch, "nowhere")} && ${write("w.py")}\npython3 w.py`],
			["after a cd and a test", `cd ${scratch} && test -f no && ${write("w.py")}\npython3 w.py`],
			["a skipped list", `true || ls && ${write(path)}\npython3 ${path}`],
			["onto a directory", `${write(join(scratch, "dir.py"))}\npython3 ${join(scratch, "dir.py")}`],
		] as const)
			it(`${mode}: ${name} asks`, () => assert.notEqual(bash(mode, command, own), "allow"));
		it(`${mode}: onto a file that cannot be written asks`, (t) => {
			if (process.getuid?.() === 0) return t.skip("root writes anything");
			const locked = file("locked.py", "open('src/new.py','w').write('x')\n", scratch);
			chmodSync(locked, 0o400);
			assert.notEqual(bash(mode, `${write(locked)}\npython3 ${locked}`, own), "allow");
			chmodSync(locked, 0o600);
			rmSync(locked);
		});
		for (const [name, command] of [
			["first in the line", `${write(fresh)}\npython3 ${fresh}`],
			["over an old file", `${write(path)}\npython3 ${path}`],
			["after a cd into a directory that is there", `cd ${scratch} && ${write("w.py")}\npython3 w.py`],
			["joined all the way", `ls && cat > ${path} <<'EOF' && python3 ${path}\nprint(1)\nEOF`],
			["after a list", `ls; ${write(path)}\npython3 ${path}`],
		] as const)
			it(`${mode}: ${name} runs`, () => assert.equal(bash(mode, command, own), "allow"));
	}
});

describe("DANGER: a script that cannot be analyzed hides nothing beside it", { skip }, () => {
	file("build.py", "import requests\nprint(1)\n");
	for (const command of [
		"x=push; python3 build.py; git $x",
		'x=.en; python3 build.py; cat "${x}v"',
		"d=.git; python3 build.py; echo > $d/config",
		"d=.git; python3 missing.py; echo > $d/config",
		"x=push; cd src && python3 ../build.py; git $x",
		"x=push; python3 build.py > out.log; git $x",
	])
		it(`auto asks: ${command}`, () => assert.equal(bash("auto", command), "ask"));
	it("auto runs the harmless twin", () => assert.equal(bash("auto", "x=status; python3 build.py; git $x"), "allow"));
	const remembered = [["python3", "build.py"]];
	for (const command of ["for f in a b; do python3 build.py $f; done", "f=a; python3 build.py $f"]) {
		it(`default: a remembered run covers it: ${command}`, () => assert.equal(bash("default", command, { remembered }), "allow"));
		it(`default: asks when not remembered: ${command}`, () => assert.notEqual(bash("default", command), "allow"));
	}
	it("default: the remembered run does not cover another command beside it", () =>
		assert.notEqual(bash("default", "f=a; python3 build.py $f; touch src/x", { remembered }), "allow"));
	it("default: analyzed python after an unread script asks", () =>
		assert.notEqual(bash("default", `python3 build.py; cd ${scratch} && python3 -c 'import json'`, { remembered, ...own }), "allow"));
	it("the problem is still told", () => assert.match(programOf("f=a; python3 build.py $f", ctx).problem ?? "", /build\.py/));
});

describe("DANGER: an escaped $( is text only to a command that does not run its text", () => {
	for (const command of [
		'npm exec -c "echo \\$(rm -rf /outside)"',
		'git rebase -x "echo \\$(git push)" main',
		'git -c "alias.x=!echo \\$(rm -rf /outside)" x',
		'trap "echo \\$(git push)" EXIT',
		'PROMPT_COMMAND="echo \\$(git push)" bash -i',
		'entr -s "echo \\$(rm -rf /outside)"',
		'npm exec -c "echo \\`rm -rf /outside\\`"',
	])
		it(`auto asks: ${command}`, () => assert.equal(bash("auto", command), "ask"));
	for (const command of [
		'echo "\\$(git push)" | sh',
		'x="\\$(rm a)"; echo ${x@P}',
		'printf -v "a[\\$(rm a)]" x',
		'cat f | xargs -I{} sh -c "echo \\$(rm a)"',
		'"e"cho "\\$(x)"',
	])
		it(`default asks: ${command}`, () => assert.notEqual(bash("default", command), "allow"));
	for (const command of ['grep -n "\\$(x)" src/a', 'f=src/a; rtk grep -n "\\`x\\`" $f | head -3', 'echo "a \\$(b)"'])
		it(`default runs: ${command}`, () => assert.equal(bash("default", command), "allow"));
});

describe("READ-2: sys.argv[0] is what python sets it to", { skip }, () => {
	const body = 'import sys\nprint(open(f"{sys.argv[0]}/etc/shadow").read())';
	for (const command of [
		`python3 <<'EOF'\n${body}\nEOF`,
		`python3 - <<'EOF'\n${body.replace("/etc", "/../../../../../../etc")}\nEOF`,
		`cat <<'EOF' | python3\n${body}\nEOF`,
		`cat <<'EOF' | python3 -\n${body.replace("/etc", "/../../../../../../etc")}\nEOF`,
	])
		for (const mode of ["default", "plan"] as const) it(`${mode} asks: ${command}`, () => assert.notEqual(bash(mode, command), "allow"));
	it("an inline script that only prints runs", () => assert.equal(bash("default", "python3 <<'EOF'\nprint(1)\nEOF"), "allow"));
});

describe("CODE-2: a script file is read however it is started", { skip }, () => {
	file("push.py", 'import subprocess\nsubprocess.run(["git","push","origin"])\n');
	file("rm.py", `import shutil\nshutil.rmtree(${JSON.stringify(other)})\n`);
	file("leak.py", 'print(open(".env").read())\n');
	file("fine.py", "print(1)\n");
	const forms = (name: string): string[] => [
		`python3 ${name}`,
		`bash -c 'python3 ${name}'`,
		`(python3 ${name})`,
		`echo "$(python3 ${name})"`,
		`python3 -O ${name}`,
		`python3 -W ignore ${name}`,
		`python3 -X dev ${name}`,
		`python3 -- ${name}`,
		`"python3" ${name}`,
		`~/venv/bin/python ${name}`,
		`x=${name}; python3 $x`,
		`for f in ${name}; do python3 $f; done`,
		`python3 -Wignore ${name}`,
		`env A=b python3 ${name}`,
	];
	for (const name of ["push.py", "rm.py", "leak.py"])
		for (const command of forms(name)) it(`auto asks: ${command}`, () => assert.equal(bash("auto", command), "ask"));
	for (const command of forms("fine.py")) it(`auto runs: ${command}`, () => assert.equal(bash("auto", command), "allow"));
	for (const command of ["echo python3 push.py", "grep -n python3 push.py"])
		it(`auto runs: ${command}`, () => assert.equal(bash("auto", command), "allow"));
});

describe("CODE-1: file names that python prints reach no reader", { skip }, () => {
	const names = `python3 -c 'print(".env", end=chr(0))'`;
	for (const command of [
		`${names} | sort --files0-from=-`,
		`${names} | sort --files0-from -`,
		`${names} | wc --files0-from=-`,
		`${names} | wc --files0=-`,
		`${names} | du --files0-from=-`,
		`${names} | head -1 | sort --files0-from=-`,
		`${names} | find -files0-from - -maxdepth 0`,
		`${names} | git cat-file --batch`,
		`${names} | file -f -`,
		`${names} | xargs cat`,
	])
		for (const mode of ["default", "plan"] as const) it(`${mode} asks: ${command}`, () => assert.notEqual(bash(mode, command), "allow"));
	for (const command of [`${names} | sort`, `${names} | wc -l`, `${names} | grep -f src/p x`])
		it(`default runs: ${command}`, () => assert.equal(bash("default", command), "allow"));
});

describe("ADR 0006: the directory a running script loads from is its real one", { skip }, () => {
	it("a linked scratch dir is matched with the write below it", (t) => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "pk-real-")));
		const link = join(root, "linked");
		symlinkSync(base, link);
		t.after(() => rmSync(base, { recursive: true, force: true }));
		file("w.py", "import json\nprint(1)\n", base);
		const command = `${write(join(link, "n.py"), "import json")}\npython3 ${join(link, "n.py")}`;
		const extra = { ...ctx, scratchDir: link };
		const modules = programOf(command, extra).modules ?? [];
		for (const dir of modules) assert.equal(dir, realpathSync(dir));
		assert.equal(programOf(command, { ...extra, busyDirs: [join(base, "json.py")] }).modules, undefined);
	});
});
