/**
 * Where the code and the ADRs disagreed about scripts, history rewrites and runners (ADR 0001, 0004, 0005, 0006).
 * Each group has its near miss. Synthetic commands only, and none is run.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { deriveCommandPrefixes, isRememberablePrefix } from "../../extensions/bash/prefix-grants.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { compilePermissions, parseRules } from "../../extensions/project-rules/parse.ts";
import { engineSandbox } from "../mocks/engine.ts";

const skip = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed";
const { bash, cwd, other } = engineSandbox();
const scratch = createScratchDir();
after(() => rmSync(scratch, { recursive: true, force: true }));
const own = { scratchDir: scratch };
const file = (name: string, text: string, dir = cwd): void => {
	mkdirSync(dirname(join(dir, name)), { recursive: true });
	writeFileSync(join(dir, name), text);
};
const modes = ["default", "auto", "plan"] as const;
const answers = (command: string, extra?: Partial<EvalContext>): string => modes.map((mode) => bash(mode, command, extra)).join("/");
const PUSH = 'import subprocess\nsubprocess.run(["git","push","origin"])\n';
file("push.py", PUSH);
file("fine.py", "print(1)\n");

describe("CODE-1: a module python loads later is not taken from beside the script", { skip }, () => {
	for (const [name, text, shadow] of [
		["count.py", "from collections import Counter\nprint(Counter('aab').most_common(1))\n", "heapq.py"],
		["when.py", "import datetime\nprint(datetime.datetime.strptime('1', '%d'))\n", "_strptime.py"],
		["fail.py", "raise ValueError('x')\n", "traceback.py"],
	] as const)
		it(`${shadow} beside ${name}`, () => {
			file(name, text, scratch);
			const run = `cd ${scratch} && python3 ${name}`;
			for (const mode of ["default", "plan"] as const) assert.equal(bash(mode, run, own), "allow", `${mode} alone`);
			file(shadow, "print('shadow')\n", scratch);
			for (const mode of ["default", "plan"] as const) assert.notEqual(bash(mode, run, own), "allow", mode);
			rmSync(join(scratch, shadow));
		});
	it("a file of another name beside it changes nothing", () => {
		file("helper_notes.py", "x\n", scratch);
		file("plain.py", "print(1)\n", scratch);
		assert.equal(bash("default", `cd ${scratch} && python3 plain.py`, own), "allow");
	});
});

describe("RUN-1: a file name after the word python is not a run", { skip }, () => {
	for (const command of [
		"rtk grep -n python push.py",
		"rtk grep -rn python3 push.py src",
		"rtk grep 'python' push.py | head",
		"git grep -n python push.py",
		"git log -- python push.py",
		"wc -l python push.py",
		"diff python push.py",
		"find . -name python3 push.py",
	])
		it(command, () => assert.equal(answers(command), answers(command.replaceAll("push.py", "fine.py"))));
	for (const command of ["ssh host python3 push.py", "docker exec c python3 push.py", "kubectl exec p -- python3 push.py"])
		it(`another machine's file: ${command}`, () => assert.equal(answers(command), answers(command.replace("push.py", "fine.py"))));
	for (const command of [
		"timeout 5 python3 push.py",
		"nice python3 push.py",
		"env A=b python3 push.py",
		"A=b python3 push.py",
		"echo x | xargs python3 push.py",
	])
		it(`a wrapped run is one: ${command}`, () => assert.equal(bash("auto", command), "ask"));
});

describe("SEC-1: a token sent in a request header is normal use, printing one is not", { skip }, () => {
	const script = (body: string): string => `python3 - <<'EOF'\nimport os, sys, urllib.request, requests\n${body}\nEOF`;
	const tok = "os.environ['GITHUB_TOKEN']";
	for (const body of [
		`r = urllib.request.Request("https://api.example.com", headers={"Authorization": ${tok}})`,
		`t = ${tok}\nh = {"Authorization": f"Bearer {t}"}\nrequests.get("https://api.example.com", headers=h)`,
		`s = requests.Session()\ns.headers["Authorization"] = "token " + ${tok}`,
		`assert os.environ.get("GITHUB_TOKEN")`,
		`if not os.getenv("GITHUB_TOKEN"):\n    sys.exit(1)`,
		`requests.get("https://api.example.com", auth=("u", os.getenv("GITHUB_TOKEN").strip()))`,
	])
		it(`auto runs: ${body}`, () => assert.equal(bash("auto", script(body)), "allow"));
	for (const body of [
		`print(${tok})`,
		`t = ${tok}\nprint(t)`,
		`t = ${tok}\nh = {"Authorization": t}\nrequests.get("https://api.example.com", headers=h)\nprint(h)`,
		`open("src/out.txt", "w").write(${tok})`,
		`t = ${tok}\nsys.stdout.write(f"{t}")`,
		`assert 0, ${tok}`,
		`leak(${tok})`,
		`def f():\n    return ${tok}`,
	])
		it(`auto asks: ${body}`, () => assert.equal(bash("auto", script(body)), "ask"));
});

describe("CODE-2: the text a command writes is the script it runs", { skip }, () => {
	const heredoc = (head: string, text = PUSH, end = "EOF"): string => `${head}\n${text}${end}\n`;
	for (const run of [
		"python3 n.py",
		"python3 -O n.py",
		"python3 -X dev n.py",
		"python3 -- n.py",
		"(python3 n.py)",
		"bash -c 'python3 n.py'",
		'"python3" n.py',
		"~/venv/bin/python n.py",
		"cat a.txt | python3 n.py",
	])
		it(`auto asks: ${run}`, () => assert.equal(bash("auto", heredoc("cat > n.py <<'EOF'") + run), "ask"));
	for (const [head, end] of [
		["cat >| n.py <<'EOF'", "EOF"],
		["cat > n.py <<\\EOF", "EOF"],
		["cat > n.py <<'PY-1'", "PY-1"],
		["cat <<'EOF' > n.py", "EOF"],
		["tee n.py <<'EOF'", "EOF"],
	] as const)
		it(`auto asks: ${head}`, () => assert.equal(bash("auto", `${heredoc(head, PUSH, end)}python3 n.py`), "ask"));
	it("the old text is not judged when the write surely replaces it", () =>
		assert.equal(bash("auto", `${heredoc("cat > push.py <<'EOF'", "print(1)\n")}python3 push.py`), "allow"));
	it("the old text is judged when the write may not happen", () =>
		assert.equal(bash("auto", `${heredoc("test -f no && cat > push.py <<'EOF'", "print(1)\n")}python3 push.py`), "ask"));
	it("another file of a similar name is not the one that runs", () =>
		assert.equal(bash("auto", `${heredoc("cat > main.py <<'EOF'")}python3 n.py`), "allow"));
});

describe("CODE-1: abbreviated options read names too", { skip }, () => {
	const names = `python3 -c 'print(".env", end=chr(0))'`;
	for (const reader of [
		"sort --fi=-",
		"sort --files0=-",
		"wc --f=-",
		"wc --file=-",
		"du --files0-f=-",
		"git cat-file --bat",
		"git cat-file --batch-check",
	])
		for (const mode of ["default", "plan"] as const)
			it(`${mode}: ${reader}`, () => assert.notEqual(bash(mode, `${names} | ${reader}`), "allow"));
	for (const reader of ["grep file -f src/p", "cut -f 2", "sort -f", "grep --file=src/p x"])
		it(`default runs: ${reader}`, () => assert.equal(bash("default", `${names} | ${reader}`), "allow"));
});

describe("CODE-2: a computed argument hides no named danger", { skip }, () => {
	const py = (name: string, body: string): void => file(name, `import os, shutil, subprocess, sys\n${body}\n`);
	for (const [name, body] of [
		["d1.py", 'subprocess.run(["git","push","origin",sys.argv[1]])'],
		["d2.py", 'os.system(f"git push origin {sys.argv[1]}")'],
		["d3.py", 'os.system("oc delete pod "+sys.argv[1])'],
		["d4.py", 'subprocess.run(["npm","publish","--tag",sys.argv[1]])'],
		["d5.py", 'subprocess.run(["cp",".env",sys.argv[1]])'],
		["d6.py", 'subprocess.run(["git","push"], cwd=os.path.dirname(__file__))'],
		["d7.py", `subprocess.run(["rm","-rf",${JSON.stringify(join(other, "keep.txt"))},sys.argv[1]])`],
	] as const)
		it(`auto asks: ${body}`, () => {
			py(name, body);
			assert.equal(bash("auto", `python3 ${name} $X`), "ask");
		});
	for (const [name, body] of [
		["o1.py", "os.remove(sys.argv[1])"],
		["o2.py", "shutil.rmtree(sys.argv[1])"],
		["o3.py", 'subprocess.run(["git","status",sys.argv[1]])'],
		["o4.py", 'subprocess.run(["touch",sys.argv[1]])'],
	] as const)
		it(`auto runs a computed target of a project script (RUN-2): ${body}`, () => {
			py(name, body);
			assert.equal(bash("auto", `python3 ${name} $X`), "allow");
		});
});

describe("SEC-1, DANGER-6, UI-3: what a script visibly does counts in every mode", { skip }, () => {
	file("leak.py", 'import requests\nprint(open(".env").read())\n');
	file("sudo.py", 'import os\nos.system("sudo id")\n');
	file("ci.py", 'import os\nos.system("git commit -m x")\n');
	const remembered = [["python3", "leak.py"]];
	it("a remembered script that reads a secret asks", () => assert.ok(!answers("python3 leak.py", { remembered }).includes("allow")));
	it("privilege escalation is denied", () => assert.equal(answers("python3 sudo.py"), "deny/deny/deny"));
	it("a project deny rule reads it", () => {
		const { rules } = parseRules({ "pi-keeper": { permissions: { deny: ["Bash(git commit *)"] } } }) as unknown as { rules?: never };
		const project = compilePermissions(
			(rules ?? parseRules({ "pi-keeper": { permissions: { deny: ["Bash(git commit *)"] } } })) as never,
			true,
		);
		assert.equal(answers("python3 ci.py", { project }), "deny/deny/deny");
	});
	it("a remembered harmless script still runs", () =>
		assert.equal(bash("default", "python3 ci.py", { remembered: [["python3", "ci.py"]] }), "allow"));
});

describe("CODE-1: literal arguments are known to the hazard scan", { skip }, () => {
	file("argw.py", "import sys\nopen(sys.argv[1], 'w').write('x')\n");
	for (const command of [
		`python3 -c 'import sys; open(sys.argv[1],"w")' .git/config`,
		`python3 -c 'import sys; open(sys.argv[1],"w")' ${other}/new.txt`,
		`python3 -c 'import sys,subprocess; subprocess.run(["git",sys.argv[1]])' push`,
		"python3 argw.py .git/hooks/pre-commit",
		"python3 argw.py .pi/settings.json",
	])
		it(`auto asks: ${command}`, () => assert.equal(bash("auto", command), "ask"));
	for (const command of [
		`python3 -c 'import sys; open(sys.argv[1],"w")' src/new.txt`,
		"python3 argw.py src/new.txt",
		`python3 -c 'import os,sys; os.remove(sys.argv[1])' src/a.txt`,
	])
		it(`auto runs: ${command}`, () => assert.equal(bash("auto", command), "allow"));
});

describe("DANGER-1: rewriting history", () => {
	for (const command of [
		"git rebase main",
		"git rebase -i HEAD~3",
		"git rebase --onto a b",
		"git update-ref -d refs/heads/x",
		"git -C . rebase main",
	]) {
		it(command, () =>
			assert.equal(
				answers(command, {
					remembered: [
						["git", "rebase"],
						["git", "update-ref"],
					],
				}),
				"ask/ask/deny",
			),
		);
	}
	for (const command of ["git rebase --continue", "git rebase --abort", "git rebase --skip", "git rebase --quit"])
		it(`finishing one is not: ${command}`, () => assert.equal(bash("auto", command), "allow"));
});

describe("RUN-2, ADR 0004: an interpreter or a runner is never a remembered prefix", () => {
	for (const command of [
		"python3.13t x.py",
		"pypy3 x.py",
		"pypy x.py",
		"nodejs x.js",
		"docker run x ls",
		"podman exec c ls",
		"docker compose exec web ls",
		"kubectl exec a -- ls",
		"oc rsh a ls",
		"oc debug a",
	])
		it(command, () => {
			assert.equal(deriveCommandPrefixes(command, { cwd }), undefined);
			assert.equal(isRememberablePrefix(command.split(" ").slice(0, 3)), false);
		});
	for (const command of ["npm run build", "uv run pytest", "docker build x", "docker compose up"])
		it(`still offered: ${command}`, () => assert.notEqual(deriveCommandPrefixes(command, { cwd }), undefined));
});
