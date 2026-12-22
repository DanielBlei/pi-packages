/** BLOCK-1 to BLOCK-4: an `if` is judged as all its parts, and a `while read` that only prints as its input. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { GLOBAL_RULES, MODES, type ModeName } from "../../extensions/modes/table.ts";
import { expandCommand } from "../../extensions/program/entry.ts";
import { PROBLEMS } from "../../extensions/program/limits.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { bashWhy } from "../../extensions/rules/why.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pk-blocks-")));
const scratch = createScratchDir();
before(() => {
	mkdirSync(join(cwd, "src"));
	spawnSync("git", ["init", "-q", cwd]);
	for (const file of ["notes.txt", "a.txt", "src/a.ts", ".env"]) writeFileSync(join(cwd, file), "x\n");
	writeFileSync(join(cwd, "show.py"), 'print(open("notes.txt").read())\n');
});
after(() => {
	rmSync(cwd, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
});

const context = (extra: Partial<EvalContext> = {}): EvalContext =>
	({ cwd, scratchDir: scratch, agentDir: `${homedir()}/.pi/agent`, planFile: undefined, remembered: [], ...extra }) as EvalContext;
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
const program = (command: string) => expandCommand(command, { cwd, scratch, env: process.env });

test("BLOCK-1: an `if` whose parts may all run", () => {
	runs(
		"if [ -f notes.txt ]; then cat notes.txt; fi",
		"if [ -f notes.txt ]\nthen\n  # why\n  cat notes.txt\nelse\n  echo none\nfi",
		"if test -f b; then cat a.txt; elif [ -d src ]; then ls src; else echo none; fi",
		"if ! grep -q x notes.txt; then echo no; fi; wc -l a.txt",
		"if [ -d src ]; then if [ -f a.txt ]; then cat a.txt; fi; else ls; fi",
		"if [ -d src ]; then ls; else if [ -f a.txt ]; then cat a.txt; fi; fi",
		"for f in notes.txt a.txt; do if [ -f $f ]; then wc -l $f; fi; done",
		"if [ -d src ]; then for f in notes.txt a.txt; do wc -l $f; done; fi",
		"f=notes.txt; if [ -f $f ]; then cat $f; fi",
		'if [ -f a.txt ]; then echo "$(wc -l < a.txt) lines"; fi',
		"if [ -f a.txt ]; then cat a.txt; else ls; fi 2>/dev/null | head -5",
		"git status --short && if [ -f a.txt ]; then cat a.txt; fi && ls",
		"if [ -f a.txt ]; then wc -l < a.txt; fi",
	);
	assert.equal(
		program("if [ -f a ]; then wc a; elif [ -f b ]; then wc b; else ls; fi; pwd").text,
		"[ -f a ]; wc a; [ -f b ]; wc b; ls; pwd",
	);
	assert.equal(decide("default", "if [ -f a.txt ]; then npm test; fi", { remembered: [["npm", "test"]] }), "allow");
});

test("BLOCK-1: one part that may not run decides", () => {
	held(
		"if [ -f a.txt ]; then cat .env; fi",
		"if [ -f a.txt ]; then ls; else cat .env; fi",
		"if cat .env; then ls; fi",
		"if false; then ls; elif cat .env; then ls; fi",
		"f=.env; if [ -f a.txt ]; then cat $f; fi",
		"if [ -f a.txt ]; then rm a.txt; fi",
		"if [ -f a.txt ]; then npm test; fi",
		"if touch x; then ls; fi",
		"if [ -f a.txt ]; then cat /etc/hosts; fi",
		"if [ -f a.txt ]; then ls; fi > notes.txt",
		"if [ -f a.txt ]; then echo .env; else echo a.txt; fi | xargs cat",
		"if [ -f a.txt ]; then echo .env; else echo a.txt; fi | wc --files0-from=-",
		"if [ -f a.txt ]; then echo id; else ls; fi | sh",
		"echo .env | if [ -f a.txt ]; then xargs cat; fi",
		"if xargs cat; then ls; fi < notes.txt",
		'if [ -n "$(ls)" ]; then ls; fi',
		"if [ -f a.txt ]; then ls; fi &",
	);
	assert.equal(decide("plan", "if [ -f a.txt ]; then git push; fi"), "deny");
	assert.equal(decide("auto", "f=.env; if [ -f a.txt ]; then cat $f; fi"), "ask");
	assert.equal(decide("auto", "x=push; if [ -f a.txt ]; then git $x --force; fi"), decide("auto", "git push --force"));
});

test("BLOCK-1: where the output of a block may go, and what may feed it", () => {
	const refused = (command: string, problem: string) => {
		assert.equal(program(command).changed, false, command);
		assert.equal(program(command).problem, problem, command);
	};
	// the shell opens the file before the branch moves
	held(`if [ -d src ]; then cd ${scratch} && echo x; fi > out.txt`);
	refused("if ls; then ls; fi > out.txt", PROBLEMS.blockTrailer("fi"));
	refused('ls | while read -r l; do echo "$l"; done < a.txt', PROBLEMS.whileForm);
	refused("if ls; then ls; fi | xargs cat", PROBLEMS.blockTrailer("fi"));
	refused("if ls; then ls; fi | sort | sh", PROBLEMS.blockTrailer("fi"));
	refused("if ls; then ls; fi | wc $KEEPER_FLAGS", PROBLEMS.blockTrailer("fi"));
	refused("ls | if true; then cat; fi", PROBLEMS.ifPosition);
	assert.equal(program("n=1; if ls; then ls; fi | head -$n").text, "ls; ls | head -1");
});

test("BLOCK-2: what a branch sets is not known after it", () => {
	held(
		"if [ -f a.txt ]; then f=a.txt; else f=.env; fi; cat $f",
		"if [ -f a.txt ]; then f=a.txt; fi; cat $f",
		"f=a.txt; if [ -f b ]; then f=.env; fi; cat $f",
		"if [ -f b ]; then cd src; fi; cat a.ts",
		"if [ -f b ]; then cd src; fi && cat a.ts",
		"if [ -f b ]; then cd src; else cat a.ts; fi",
		"if ! cd src; then cat a.ts; fi",
		"if [ -d src ]; then if [ -f b ]; then cd src; fi; cat a.ts; fi",
		"for f in a.txt b.txt; do if [ -f b ]; then cd src; fi; cat $f; done",
		"for f in a b; do if [ -f b ]; then break; fi; ls; done",
		`if [ -f b ]; then cat > ${scratch}/s.py <<'EOF'\nprint(1)\nEOF\nfi\npython3 ${scratch}/s.py`,
	);
	// deletes are judged on the expanded text alone, so a skipped `cd` must not stand in it as done
	assert.equal(decide("auto", `if [ -f b ]; then cd ${scratch}; fi; rm -rf *`), "ask");
	assert.equal(decide("auto", `if [ -f b ]; then pushd ${scratch}; fi; rm -rf *`), "ask");
	runs(
		"if [ -d src ]; then cd src && cat a.ts; fi",
		"if [ -f b ]; then ls; else cd src; cat a.ts; fi",
		"cd src && if [ -f a.ts ]; then cat a.ts; fi",
	);
	// the file on disk is what runs when the branch is skipped
	writeFileSync(join(scratch, "job.py"), 'open("out.txt", "w").write("x")\n');
	held(`if [ -f b ]; then\ncat > ${scratch}/job.py <<'EOF'\nprint(1)\nEOF\nfi\npython3 ${scratch}/job.py`);
	runs(`cat > ${scratch}/job.py <<'EOF'\nprint(1)\nEOF\npython3 ${scratch}/job.py`);
	runs("if [ -f show.py ]; then python3 show.py; fi");
	held("if [ -d src ]; then cd src && python3 ../show.py; fi");
});

test("a block that is not well formed is not read", () => {
	for (const command of [
		"if ls; then cat a; done",
		"if ls; then fi",
		"if ls; fi",
		"if ls; else ls; fi",
		"if ls; then ls; else ls; else ls; fi",
		"if ls; then ls; else ls; elif ls; then ls; fi",
		"if ls; then ls",
		"if ls; then; ls; fi",
		"if ls && then ls; fi",
		"for f in a; do if ls; then ls; done; fi",
		"if ls; then for f in a; do ls; fi; done",
		"for f in a; then ls; done",
	]) {
		const { changed, problem } = program(command);
		assert.equal(changed, false, command);
		assert.ok(problem, command);
	}
	held("then ls; fi", "! if ls; then ls; fi");
});

test("BLOCK-3: a `while read` that only prints what it reads", () => {
	runs(
		'git ls-files | while read -r f; do echo "$f"; done',
		'ls src | while IFS= read -r f; do echo "- $f"; done',
		"cat notes.txt | head -3 | while read line\ndo\n  printf '%s\\n' \"$line\"\ndone",
		'while IFS= read -r line; do echo "$line"; done < notes.txt',
		'ls | while read -r f; do echo "$f" | tr a b; done | sort | head -5',
		'ls | while read -r f; do for x in 1 2; do echo "$x $f"; done; done',
		'if [ -d src ]; then ls src | while read -r f; do echo "$f"; done; fi',
	);
	assert.equal(program('ls | while read -r f; do echo "$f"; done').text, 'ls | cat; echo "COMMAND_OUTPUT"');
	held(
		'ls -a | while read -r f; do cat "$f"; done',
		'ls -a | while read -r f; do echo "$f"; wc -l "$f"; done',
		'ls -a | while read -r f; do echo "$f" | xargs cat; done',
		"ls -a | while read -r f; do xargs cat; done",
		"ls -a | while read -r f; do sh; done",
		'ls -a | while read -r f; do echo "$f"; done | xargs cat',
		'ls -a | while read -r f; do echo "$f"; done > notes.txt',
		'ls -a | while read -r f; do echo "$f" > "$f"; done',
		'ls -a | while read -r f; do echo x < "$f"; done',
		'ls -a | while read -r f; do printf "$f" x; done',
		'ls -a | while read -r f; do "$f"; done',
		'ls -a | while read -r f; do g=$f; echo "$g"; done',
		'cat .env | while read -r l; do echo "$l"; done',
		'while read -r l; do echo "$l"; done < .env',
		'f=.env; while read -r l; do echo "$l"; done < $f',
		'while read -r l; do echo "$l"; done < /etc/hosts',
		// a last line without a newline stays in the name
		'f=a.txt; while read -r f; do echo "$f"; done < notes.txt; cat "$f"',
		'ls | while read -r l; do echo "$l"; done < .env',
		'ls | while read -r l; do echo "$l"; done < /etc/hosts',
		"ls -a | while read -r f; do echo; done; cat $f",
		"while read -r f; do echo; done < notes.txt; cat $f",
		'ls | while read -r PATH; do echo "$PATH"; done',
		"ls | while read -r a b; do echo $a; done",
		"ls | while read -a f; do echo $f; done",
		"ls | while IFS=/ read -r f; do echo $f; done",
		"IFS= ; ls | while read -r f; do echo $f; done",
		'ls | while read -r f; do echo "$(cat $f)"; done',
		'npm test | while read -r l; do echo "$l"; done',
	);
	assert.equal(decide("auto", 'f=.env; cat $f | while read -r l; do echo "$l"; done'), "ask");
});

test("BLOCK-3: a move in the producer stays in its subshell", () => {
	held('cd src | while read -r f; do echo "$f"; done; cat ../../etc/hosts');
	assert.match(program('cd src | while read -r f; do echo "$f"; done; ls').text, /^cd src \| cat;/);
});

test("BLOCK-4: any other loop or block asks", () => {
	held(
		"while true; do ls; done",
		"while ! ls b; do ls; done",
		"while read -r f; do echo $f; done",
		"while [ -f a.txt ] && read -r f; do echo $f; done < notes.txt",
		"until [ -f b ]; do ls; done",
		"case a in a) ls;; esac",
		"f() { ls; }; f",
		"select x in a b; do ls; done",
	);
});

test("the dialog names the part that asks", () => {
	const why = (command: string) => bashWhy(command, context(), []).join("\n");
	assert.match(why("if [ -f a.txt ]; then npm test; fi"), /`npm test`/);
	assert.doesNotMatch(why("if [ -f a.txt ]; then npm test; fi"), /can't be checked/);
	assert.match(why('ls | while read -r f; do wc -l "$f"; done'), /^Why: `wc` in a `while read` loop/);
	assert.match(why("while true; do ls; done"), /^Why: .*may never end/);
	assert.match(why("if ls; then f=a; fi"), /^Why: .*branch/);
});
