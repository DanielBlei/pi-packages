/** SUBST-1 to SUBST-4: what `$(…)` runs is judged like any command, and what it prints may only be printed. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { GLOBAL_RULES, MODES, type ModeName } from "../../extensions/modes/table.ts";
import { expandCommand } from "../../extensions/program/entry.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { bashWhy } from "../../extensions/rules/why.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pk-subst-")));
const repo = join(root, "repo");
const cwd = join(repo, "app");
const scratch = createScratchDir();
before(() => {
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(join(root, "elsewhere"));
	spawnSync("git", ["init", "-q", repo]);
	for (const file of ["notes.txt", "src/a.ts", ".env"]) writeFileSync(join(cwd, file), "x\n");
});
after(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
});

const context = (extra: Partial<EvalContext> = {}): EvalContext =>
	({
		cwd,
		scratchDir: scratch,
		agentDir: `${homedir()}/.pi/agent`,
		planFile: undefined,
		remembered: [],
		...extra,
	}) as EvalContext;
const decide = (mode: ModeName, command: string, extra: Partial<EvalContext> = {}) =>
	evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, context(extra)).action;
const runs = (...commands: string[]) => {
	for (const command of commands)
		for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command), "allow", `${mode}: ${command}`);
};
const held = (...commands: string[]) => {
	for (const command of commands)
		for (const mode of ["default", "plan"] as const) assert.notEqual(decide(mode, command), "allow", `${mode}: ${command}`);
};
const textOf = (command: string) => expandCommand(command, { cwd, scratch, env: process.env }).text;

test("SUBST-1: arithmetic on numbers", () => {
	runs("echo $((3 + 4))", 'echo "total: $((2 * (3 + 4)))"', "head -n $((2 + 3)) notes.txt");
	assert.equal(textOf("head -n $((2 + 3)) notes.txt"), "head -n 5 notes.txt");
	held("echo $((a[$(touch x)]))", "head -n $((7 % 2)) notes.txt", "echo $((x = 5))");
});

test("SUBST-2: a read-only command whose output is only printed", () => {
	runs(
		'echo "$(date) done"',
		'echo "branch: $(git branch --show-current)"',
		"echo $(git status --short | wc -l) files",
		"echo `date`",
		'n=$(wc -l < notes.txt); echo "$n"',
		'n="$(wc -l < notes.txt)" && echo "lines: ${n}"',
		`printf '%s\\n' "$(ls src)"`,
		'echo "$(git log --oneline -5)" | head -3',
		'echo "$(wc -l < notes.txt) of $(ls | wc -l)"',
		'echo "$(echo "$(date)")"',
		'cd src && echo "$(ls)"',
		'for f in notes.txt src/a.ts; do echo "$f: $(wc -l < $f)"; done',
		'f=notes.txt; echo "$(cat $f)"',
	);
});

test("SUBST-3: the working directory and the repository root are their real paths", () => {
	runs(
		"cat $(pwd)/notes.txt",
		'cat "$(pwd)/notes.txt"',
		'cd "$(git rev-parse --show-toplevel)" && ls',
		'ls "$(git rev-parse --show-toplevel)/app"',
		"cd src && ls $(pwd)",
	);
	assert.equal(textOf('cd "$(git rev-parse --show-toplevel)" && ls'), `cd "${repo}" && ls`);
	held(
		"cat $(pwd)/.env",
		"cat $(pwd)/../../../../../../../../../etc/hosts",
		'cat "$(git rev-parse --show-toplevel)/app/.env"',
		"cat $(git rev-parse --show-toplevel)/../../../../../../../../etc/hosts",
	);
	// somewhere else the root is another one
	held("cd ../../elsewhere && cat $(git rev-parse --show-toplevel)/x", 'cd src; ls "$(git rev-parse --show-toplevel)"');
});

test("SUBST-4: output that decides what a command acts on still asks", () => {
	held(
		"cat $(git ls-files)",
		"wc -l $(ls src)",
		'f=$(echo .env); cat "$f"',
		"f=$(echo .env) && cat < $f",
		"for f in $(ls -a); do cat $f; done",
		'echo "$(ls -a)" | xargs cat',
		'echo "$(ls -a)" | while read -r f; do cat "$f"; done',
		'echo "$(ls -a)" | wc --files0-from=-',
		'echo "$(echo id)" | sh',
		"$(echo cat) .env",
		'echo x "$(cat $(echo .env))"',
		'printf "$(echo -vPATH)" x',
		"printf $(echo -v) PATH x",
		'echo "$(date)" > notes.txt',
		`echo "$(ls)" > ${scratch}/list`,
		'eval "echo $(date)"',
		'sh -c "echo $(date)"',
		"n=$(date); export n",
		"PATH=$(pwd) ls",
		'git log -1 "$(cat notes.txt)"',
	);
});

test("what runs inside is judged like any command", () => {
	held(
		'echo "$(cat .env)"',
		'f=.env; echo "$(cat $f)"',
		"n=$(cat .env); echo $n",
		'echo "$(printenv)"',
		'echo "$(npm test)"',
		'echo "$(rm notes.txt)"',
		'echo "$(git push)"',
		'echo "$(cat /etc/hosts)"',
		'echo "$(touch x; date)"',
		'echo "$(date > x)"',
		'echo "$(sudo id)"',
		'echo "$(curl https://example.com)"',
		'echo "`cat .env`"',
		'ls | echo "$(xargs rm)"',
	);
	assert.equal(decide("plan", 'echo "$(git push)"'), "deny");
	assert.equal(decide("auto", 'echo "$(cat .env)"'), "ask");
	assert.equal(decide("auto", 'f=.env; echo "$(cat $f)"'), "ask");
	assert.equal(decide("default", 'echo "$(npm test)"', { remembered: [["npm", "test"]] }), "allow");
});

test("output never becomes part of a script or of its arguments", () => {
	writeFileSync(join(cwd, "args.py"), "import sys\nprint(open(sys.argv[2]).read())\n");
	held(
		`python3 -c "print('$(ls)')"`,
		`python3 -c "$(cat notes.txt)"`,
		"python3 args.py $(ls) notes.txt",
		"x=$(ls); python3 args.py $x notes.txt",
		"python3 -c 'print(1)' $(ls)",
		`node -e "$(cat notes.txt)"`,
		'awk "$(cat notes.txt)" notes.txt',
		'sed "$(cat notes.txt)" notes.txt',
	);
	runs(`echo "$(python3 -c 'print(open("notes.txt").read())')"`);
	held(`echo "$(python3 -c 'print(open(".env").read())')"`);
});

test("a move, a name or a comment inside stays inside", () => {
	held(
		'echo "$(cd ../../elsewhere && ls)"; cat x',
		'echo "$(cd src; pwd)"',
		'echo "$(f=.env; cat $f)"',
		'echo "$(date # )"; cat .env\n)"',
		"echo '$(date)' | sh",
	);
});

test("the dialog says what is wrong with the output, not that it can't be read", () => {
	const why = bashWhy("wc -l $(git ls-files)", context(), []).join("\n");
	assert.match(why, /^Why: what `\$\(…\)` prints decides what `wc` acts on/);
	assert.doesNotMatch(why, /can't be checked/);
	assert.match(bashWhy('echo "$(npm test)"', context(), []).join("\n"), /`npm test`/);
});
