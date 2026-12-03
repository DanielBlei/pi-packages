/**
 * Inline python, node, perl and ruby are judged by what they visibly do, like the shell command (ADR 0006,
 * CODE-1).
 * Run: node --test tests/unit/inline-code.test.ts
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pythonHazardLines } from "../../extensions/program/python-place.ts";
import { scriptHazardLines } from "../../extensions/script-hazard.ts";
import { hazardInterpreter } from "../../extensions/python.ts";
import { test } from "node:test";
import { engineSandbox, py } from "../mocks/engine.ts";

const { cwd, other, bash, asks, runs } = engineSandbox();
const RM_OUT = `import shutil; shutil.rmtree("/home/nobody/x")`;

test("inline python with no visible danger runs in auto", () => {
	runs([py(`import subprocess`, `subprocess.run(cmd, shell=True)`), py(`exec(payload)`), py(`import os`, `getattr(os, name)("x")`)]);
});

test("inline python is judged by what it visibly does", () => {
	asks([
		py(`open("${other}/f", "w").write("x")`),
		py(`open("${join(homedir(), ".bashrc")}", "a").write("x")`),
		py(`open(".git/hooks/pre-commit", "w").write("x")`),
		py(`from pathlib import Path`, `(Path.home() / ".ssh" / "authorized_keys").write_text("x")`),
		py(`import shutil`, `shutil.rmtree("${other}")`),
		py(`import os as o`, `o.remove("${other}/f")`),
		py(`from os import remove as r`, `r("${other}/f")`),
		py(`import os`, `for n in names: os.remove(n)`),
		py(`import os`, `os.system("git push")`),
		py(`import subprocess`, `subprocess.run(["git", "push", "origin"])`),
		py(`import os`, `print(os.environ)`),
		py(`import os`, `print(os.getenv("GITHUB_TOKEN"))`),
		py(`for k, v in __import__("os").environ.items(): print(k, v)`),
		py(`d = open("${join(homedir(), ".netrc")}").read()`, `open("src/x", "w").write(d)`),
		`cd ${other} && ${py(`open("f", "w").write("x")`)}`,
	]);
	runs([
		py(`open("src/a", "w").write("x")`),
		py(`p = "src/a"`, `s = open(p).read()`, `open(p, "w").write(s.replace("a", "b"))`),
		py(`import os, shutil`, `os.remove("src/a")`, `shutil.rmtree("src/build")`),
		py(`import subprocess`, `subprocess.run(["git", "status"])`),
		py(`import requests, pandas as pd`, `print(pd.DataFrame().to_csv())`),
		py(`import os, subprocess`, `env = dict(os.environ)`, `subprocess.run(["ls"], env=env)`),
		py(`import os`, `print(os.environ.get("HOME"), os.environ["PWD"])`),
		py(`names = ["a"]`, `names.remove("a")`, `print("x".replace("x", "y"))`),
	]);
});

test("inline python is judged in every directory it runs in", () => {
	const lines = (command: string) => pythonHazardLines(command, { cwd, env: process.env });
	// a loose shape right after `cd x;` still carries the cd
	assert.deepEqual(lines(`cd a; python3 -c 'open("f")' extra`), ["cd a && cat -- 'f'"]);
});

test("python the strict analyzer refuses is still read", () => {
	asks([
		`python3 -c '${RM_OUT}' > /tmp/log`,
		`python3 -c '${RM_OUT}' x &`,
		`env python3 -c '${RM_OUT}'`,
		`timeout 10 python3 -c '${RM_OUT}'`,
		`rtk python3 -c '${RM_OUT}'`,
		`x=$(python3 -c '${RM_OUT}')`,
		`bash -c "python3 -c 'import os; os.remove(n)'"`,
		`echo '${RM_OUT}' | python3`,
		`python3 <<EOF\n${RM_OUT}\nEOF`,
		`python3 <<-'EOF'\n\t${RM_OUT}\n\tEOF`,
		`python3 <<<'${RM_OUT}'`,
		`python3 -W ignore -c '${RM_OUT}'`,
	]);
	runs([
		`python3 -c 'print(1)' > out.log`,
		`env python3 -c 'print(1)'`,
		`echo 'print(1)' | python3`,
		`python3 <<EOF\nprint(1)\nEOF`,
		"git commit -m 'use python3 -c for it'",
	]);
});

test("a project venv's python is read by a python outside the project", () => {
	const project = mkdtempSync(join(tmpdir(), "pk-venv-"));
	mkdirSync(join(project, ".venv", "bin"), { recursive: true });
	writeFileSync(join(project, ".venv", "bin", "python3"), "#!/bin/sh\n", { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${join(project, ".venv", "bin")}:${path}`;
	try {
		asks([`python3 -c '${RM_OUT}'`, `.venv/bin/python3 -c '${RM_OUT}'`], { cwd: project });
		runs([`python3 -c 'print(1)'`], { cwd: project });
	} finally {
		process.env.PATH = path;
		rmSync(project, { recursive: true, force: true });
	}
});

test("an interpreter in a project directory whose name starts with two dots is the project's", () => {
	const bin = join(cwd, "..venv", "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(bin, "python3"), 0o755);
	assert.notEqual(hazardInterpreter(`${bin}:/usr/bin`, cwd), join(bin, "python3"));
});

test("python constants and glob loops are resolved", () => {
	asks([
		py(`p = "${join(homedir(), ".bashrc")}"`, `open(p, "a").write("x")`),
		py(`import glob, os`, `for f in glob.glob("${other}/*"): os.remove(f)`),
	]);
	runs([
		py(`import glob, os`, `[os.remove(f) for f in glob.glob("build/*.o")]`),
		py(`from pathlib import Path`, `[p.unlink() for p in Path("build").glob("*.o")]`),
		py(`import os`, `p = "build/x"`, `os.remove(p)`),
	]);
});

test("each python run keeps its own directory", () => {
	const lines = pythonHazardLines(`cd a && python3 -c 'open("f")' && cd ../b && python3 -c 'open("f")'`, { cwd, env: process.env });
	assert.deepEqual(lines, ["cd a && cat -- 'f'", "cd a && cd ../b && cat -- 'f'"]);
});

test("Path() starts over at an absolute part", () => {
	const lines = (script: string) => pythonHazardLines(py(`from pathlib import Path\n${script}`), { cwd, env: process.env });
	assert.deepEqual(lines('Path("src", "/etc/hostname").read_text()'), ["cat -- '/etc/hostname'"]);
	assert.deepEqual(lines('Path("src", "a.txt").read_text()'), ["cat -- 'src/a.txt'"]);
});

test("a script with more effects than the scan lists asks", () => {
	const reads = Array.from({ length: 70 }, (_, k) => `open("f${k}")`).join("\n");
	const lines = pythonHazardLines(py(`import os\n${reads}\nos.remove("${other}/keep.txt")`), { cwd, env: process.env });
	assert.ok(lines.includes('rm -- "$PK_UNRESOLVED"'), "the effects past the limit are not dropped silently");
});

test("subprocess cwd and chdir move where the effects are judged", () => {
	asks(py(`import subprocess\nsubprocess.run(["rm", "-rf", "build"], cwd="${other}")`));
	asks(py(`import os\nos.chdir("${other}")\nos.remove("keep.txt")`));
	asks(`node -e 'require("child_process").execSync("rm -rf build", {cwd: "${other}"})'`);
	asks(`node -e 'process.chdir("${other}"); require("fs").rmSync("keep.txt")'`);
	runs(py(`import subprocess\nsubprocess.run(["rm", "-rf", "build"])`));
});

test("a secret name after a chdir to an unknown place asks", () => {
	const gone = (...lines: string[]) => py(`import os, subprocess`, `d = input()`, `os.chdir(d)`, ...lines);
	asks([
		gone(`print(open(".netrc").read())`),
		gone(`subprocess.run(["cat", ".netrc"])`),
		gone(`subprocess.run(["cat", ".netrc"], cwd="src")`),
		py(`from os import *`, `chdir(input())`, `print(open(".netrc").read())`),
		py(`import os`, `os.fchdir(int(input()))`, `print(open(".netrc").read())`),
		py(`from os import *`, `fchdir(int(input()))`, `print(open(".netrc").read())`),
	]);
	runs([
		gone(`print(open("netrc.md").read())`),
		gone(`subprocess.run(["cat", "netrc.md"], cwd="src")`),
		py(`from os import *`, `chdir(input())`, `print(open("notes.txt").read())`),
		py(`import os`, `os.chdir("src")`, `print(open(".netrc").read())`),
	]);
});

test("a secret name in python after a cd to an unknown place asks", () => {
	const read = (name: string) => `python3 -c 'print(open("${name}").read())'`;
	const moves = [
		`cd "$X" &&`,
		`cd $X &&`,
		`cd "$X";`,
		`cd \${X}\n`,
		`pushd "$X" &&`,
		`popd &&`,
		`cd "$(pwd)/x" &&`,
		`cd \`pwd\` &&`,
		`cd - &&`,
		`cd -P -- "$X" &&`,
		`cd "$X" || exit 1;`,
		`cd /srv/example* &&`,
		`cd "$X" && cd src &&`,
		`eval "cd $X" &&`,
		`FOO=1 cd "$X" &&`,
		`\\cd "$X" &&`,
		`if cd "$X"; then`,
	];
	asks([
		...moves.map((move) => `${move} ${read(".netrc")}`),
		`bash -c 'cd $X && python3 -c "open(\\".netrc\\")"'`,
		`cd "$X" && ${py(`import subprocess`, `subprocess.run(["cat", ".netrc"])`)}`,
		`cd "$HOME/.pi/agent" && ${read("auth.json")}`,
		`pushd ~/.pi/agent && ${read("auth.json")}`,
		// a delete in an unknown place asks, as `rm` there does (CODE-1, UNKNOWN-1)
		`cd "$X" && ${py(`import os`, `os.remove("keep.txt")`)}`,
	]);
	runs([
		...moves.map((move) => `${move} ${read("netrc.md")}`),
		`cd "$X" && ${py(`open("f", "w").write("x")`)}`,
		`echo 'cd $X' && ${read("netrc.md")}`,
		`cd src && ${read(".netrc")}`,
		`${read(".netrc.md")} && cd "$X"`,
	]);
});

test("node code attached to --eval is read", () => {
	asks(`node --eval='require("fs").rmSync("${other}", {recursive: true})'`);
});

test("an inline command with a known program and unknown parts is judged like the shell's", () => {
	asks(`node -e 'require("child_process").execSync("rm -rf $HOME/data")'`);
	asks("node -e 'require(\"child_process\").execSync(`rm -rf ${d}`)'");
	asks(`node -e 'require("child_process").execSync("rm -rf " + d)'`);
	asks(py(`import os\nd = input()\nos.system(f"rm -rf {d}")`));
	asks(py(`import os\nd = input()\nos.system(f"rm -rf '{d}'")`));
	asks(py(`import os\nd = input()\nos.system("rm -rf " + d)`));
	asks(py(`import os\nd = input()\nos.system("rm -rf %s" % d)`));
	asks(py(`import os\nd = input()\nos.system("rm -rf {}".format(d))`));
	asks(py(`import os\nos.system("rm -rf " ${'+ "x" '.repeat(2000)})\nos.remove("${other}/keep.txt")`));
	asks(py(`import subprocess\nsubprocess.run(["bash", "-c", "true\\ngit push --force"])`));
	asks(`node -e 'require("child_process").spawnSync("rm", ["-rf", d])'`);
	asks(`ruby -e 'system("rm", "-rf", d)'`);
	// nothing names a danger when the program itself is unknown (UNKNOWN-2)
	runs(py(`import os\nt = input()\nos.system(f"{t} --version")`));
	runs(py(`import os\nr = input()\nos.system(f"git log {r}")`));
	runs(`node -e 'require("child_process").execSync(cmd)'`);
});

test("every line of a multi-line inline command is judged", () => {
	asks(py(`import os\nos.system("git push --force\\n")`));
	asks(py(`import os\nos.system("cd /srv/app\\ngit push --force")`));
	asks(`node -e 'require("child_process").execSync("true\\ngit push --force")'`);
	asks("node -e 'require(\"child_process\").execSync(`true\ngit push --force`)'");
	runs(py(`import os\nos.system("echo a\\necho b")`));
});

test("`env -C` moves inline python like it moves a shell command", () => {
	const read = (name: string) => `python3 -c 'print(open("${name}").read())'`;
	const secret = read(".netrc");
	const body = 'print(open(".netrc").read())';
	asks([
		`env -C "$X" cat .netrc`,
		`env -C "$X" ${secret}`,
		`env -C"$X" ${secret}`,
		`env -C $X ${secret}`,
		`env --chdir="$X" ${secret}`,
		`env --chdir "$X" ${secret}`,
		`env -u FOO -C "$X" LANG=C ${secret}`,
		`env -C "$X" -- ${secret}`,
		`/usr/bin/env -C "$X" ${secret}`,
		`timeout 5 env -C "$X" ${secret}`,
		`nice env -C "$X" ${secret}`,
		`rtk env -C "$X" ${secret}`,
		`env -C "$X" timeout 5 ${secret}`,
		`ls && env -C "$X" ${secret}`,
		`env -C "$X" sh -c 'python3 -c "print(open(\\".netrc\\").read())"'`,
		`env -C "$X" python3 <<'EOF'\n${body}\nEOF`,
		`env -C "$X" python3 <<<'${body}'`,
		`echo '${body}' | env -C "$X" python3`,
		`env -C ~ ${secret}`,
	]);
	// a known directory is where every effect is judged
	asks([
		`env -C ${other} python3 -c 'open("keep.txt", "w").write("x")'`,
		`env -C ${other} python3 -c 'import os; os.remove("keep.txt")'`,
		`cd -P ${other} && python3 -c 'import os; os.remove("keep.txt")'`,
	]);
	runs([
		`env -C "$X" ${read("netrc.md")}`,
		`env -C src ${secret.replace(".netrc", "notes.txt")}`,
		`env -C src python3 -c 'open("a.txt", "w").write("x")'`,
		`env -C "$X" python3 -c 'print(1)'`,
		`python3 -c 'open("src/a.txt", "w").write("x")' && env -C build ls`,
	]);
});

test("a one-liner only the walker reads whole is still judged by its effects", () => {
	const out = "/srv/example/old";
	const rm = `node -e 'const f=require("fs"); f.rmSync("${out}")'`;
	asks([
		`echo $(date); ${rm}`,
		`echo \`date\`; ${rm}`,
		`cat <<EOF\nhi\nEOF\n${rm}`,
		`node -e 'const p=\`x\`; require("fs").rmSync("${out}")'`,
		`echo $(date); timeout 5 ${rm}`,
		`echo $(date); node -e 'const f=require("fs"); f.writeFileSync("${out}", "x")'`,
		`echo $(date); perl -e 'my $x=1; unlink("${out}");'`,
		`echo $(date); ruby -e 'x=1; File.delete("${out}")'`,
		`echo $(date); ruby -e 'x=1; File.write("${out}", "x")'`,
		`echo $(date); deno eval 'const x=1; Deno.removeSync("${out}")'`,
		`echo $(date) && cd ${other} && node -e 'const f=require("fs"); f.rmSync("keep.txt")'`,
	]);
	runs([
		`echo $(date); node -e 'const f=require("fs"); f.rmSync("build")'`,
		`echo $(date) && cd src && node -e 'const f=require("fs"); f.writeFileSync("a", "x")'`,
	]);
	// the walker's directory is put in front once
	const lines = scriptHazardLines([], [{ unit: ["node", "-e", 'require("fs").rmSync("a")'], dir: "/srv/example" }], cwd);
	assert.deepEqual(lines, ["cd '/srv/example' && rm -r -- 'a'"]);
});

test("a bracket inside a quoted array element doesn't end the array", () => {
	const spawn = (program: string, list: string) => `node -e 'require("child_process").spawnSync("${program}", ${list})'`;
	asks([spawn("git", '["-C", "a[0]", "push"]'), spawn("git", '["-c", "x=]", "push"]'), spawn("git", '["-C", a[0], "push"]')]);
	runs([spawn("git", '["-C", "a[0]", "status"]'), spawn("rm", '["-rf", "build[1]"]')]);
	const lines = (list: string) => scriptHazardLines([["node", "-e", `spawnSync("rm", ${list})`]]);
	assert.deepEqual(lines('["-rf", "build[1]", "/"]'), ["rm '-rf' 'build[1]' '/'"]);
	// a shape the element pattern can't follow keeps what it read before
	assert.deepEqual(lines('["-rf", a[b[0]], "/"]'), [`rm '-rf' ${'"$PK_UNRESOLVED"'}`]);
});

test("literal `%s` and `{}` arguments are part of the command line", () => {
	const system = (expression: string) => py(`import os`, `os.system(${expression})`);
	asks([
		system(`"git {}".format("push")`),
		system(`"git %s" % "push"`),
		system(`"git %s" % ("push",)`),
		system(`"{} {}".format("git", "push")`),
		system(`"git log HEAD@{{1}}; git {}".format("push")`),
		system(`"date +%%s; git %s" % "push"`),
		system(`"cat {}".format(".env")`),
	]);
	const lines = (expression: string) => pythonHazardLines(system(expression), { cwd, env: process.env });
	assert.deepEqual(lines(`"git {} {}".format("log", "-1")`), ["git log -1"]);
	assert.deepEqual(lines(`"x {{}} {}".format("a")`), ["x {} a"]);
	// named, indexed, formatted and non-literal fields stay unknown
	for (const expression of [
		`"git {0}".format("push")`,
		`"git {x}".format(x="push")`,
		`"git {!r}".format("push")`,
		`"git {}".format(name)`,
		`"git {}".format(*names, "push")`,
		`"git %r" % "push"`,
		`"git %(x)s" % {"x": "push"}`,
		`"git %s" % name`,
	]) {
		assert.deepEqual(lines(expression), ['git "$PK_UNRESOLVED"'], expression);
	}
	// an automatic field with a spec still takes its argument
	assert.deepEqual(lines(`"echo {:>5} {}".format("a", "b")`), ['echo "$PK_UNRESOLVED" b']);
});

test("opening an archive to write it is a write", () => {
	const zip = (path: string, rest = ', "w"') => py(`import zipfile`, `zipfile.ZipFile("${path}"${rest})`);
	const tar = (call: string) => py(`import tarfile`, call);
	asks([
		zip("/srv/example/a.zip"),
		zip("/srv/example/a.zip", ', "x"'),
		zip("/srv/example/a.zip", ', mode="a"'),
		zip(".git/hooks/pre-commit"),
		zip(".env"),
		tar(`tarfile.open("/srv/example/a.tgz", "w:gz")`),
		tar(`tarfile.TarFile(name="/srv/example/a.tar", mode="a")`),
		tar(`tarfile.TarFile.open("/srv/example/a.tar", "x|bz2")`),
	]);
	runs([zip("out.zip"), zip("out.zip", ', "a"'), tar(`tarfile.open("out.tgz", "w:gz")`)]);
	const lines = (script: string) => pythonHazardLines(script, { cwd, env: process.env });
	assert.deepEqual(lines(zip("a.zip", "")), ["cat -- 'a.zip'"]);
	assert.deepEqual(lines(zip("a.zip", ', "r"')), ["cat -- 'a.zip'"]);
	assert.deepEqual(lines(tar(`tarfile.open("a.tgz", "r:gz")`)), []);
	assert.deepEqual(lines(tar(`tarfile.open("a.tgz")`)), []);
});

test("a newline after `|` is the same pipeline for piped python", () => {
	const count = `python3 -c 'import sys; print(len(sys.stdin.read()))'`;
	for (const command of [`ls | ${count}`, `ls |\n${count}`, `ls |\n\n  ${count}`]) assert.equal(bash("default", command), "allow", command);
	// as on one line: stdin from a terminal is not data, and piped python as a heredoc or into a shell asks
	for (const command of [
		`ls # a |\n${count}`,
		`# don't |\n${count}`,
		`ls |\n${count} | sh`,
		`ls |\npython3 - <<'EOF'\nprint(1)\nEOF`,
		`ls |&\npython3 - <<'EOF'\nprint(1)\nEOF`,
	])
		assert.equal(bash("default", command), "ask", command);
});
