/**
 * Where auto writes without asking: the project and its repository, temp and the scratch dir, never a
 * protected path (ADR 0003).
 * Run: node --test tests/unit/writing.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { tempDir } from "../mocks/temp.ts";
import { join } from "node:path";
import { GLOBAL_RULES, MODES } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { newTempEntries } from "../../extensions/bash/write-judge.ts";
import { tempIdentity } from "../../extensions/bash/places.ts";
import { after, test } from "node:test";
import { engineSandbox } from "../mocks/engine.ts";

const { root, other, ctx, bash, asks, runs } = engineSandbox();
const temp = mkdtempSync(join(tmpdir(), "pk-own-"));
after(() => rmSync(temp, { recursive: true, force: true }));

test("writers reach .git and .pi only after asking", () => {
	asks(["mkdir -p .git/hooks", "touch .pi/settings.json", "cp a .git/config"]);
	runs(["mkdir -p src/new", "touch src/a", "cp a src/b"]);
});

test("writers outside the tables ask when they write outside, and a rule covers them only inside", () => {
	const writes = (path: string) => [
		`shuf -o ${path} src/a`,
		`split src/a ${path}`,
		`echo x | sponge ${path}`,
		`openssl rand -out ${path} 8`,
		`gzip ${path}`,
		`perl -i -pe s/a/b/ ${path}`,
		`yq -i .a=1 ${path}`,
		`git init ${path}`,
		`git clone . ${path}`,
		`git worktree add ${path}`,
		`git archive -o ${path} HEAD`,
		`git format-patch -o ${path} -1`,
		`git bundle create ${path} HEAD`,
		`find . -fprint ${path}`,
		`patch ${path} p.diff`,
	];
	asks(writes(join(other, "f")));
	runs(writes("src/f"));
	const remembered = { remembered: [["git", "init"], ["gzip"], ["git", "format-patch"]] };
	for (const command of [`git init ${other}/f`, `gzip ${other}/f`, `git format-patch -o ${other} -1`])
		assert.equal(bash("default", command, remembered), "ask", command);
	for (const command of ["git init src/f", "gzip src/f"]) assert.equal(bash("default", command, remembered), "allow", command);
});

test("a git flag that runs programs does not hide the directory it writes, nor the other way round", () => {
	asks(`git -c core.hooksPath=x init ${join(other, "repo")}`);
	// a remembered `git` prefix covers writes in the project, never a flag that runs programs
	const remembered = [["git"]];
	assert.equal(bash("default", "git init sub", { remembered }), "allow");
	assert.equal(bash("default", "git -c core.fsmonitor=x init sub", { remembered }), "ask");
});

test("a git flag's value is not taken for the directory the command creates", () => {
	asks("git worktree add -b feature ../wt");
	asks(`git clone https://example.com/r.git ${other}/c --depth 1`);
	asks(`git init ${other}/i -b main`);
	runs("git worktree add -b feature build/wt");
	runs("git clone --depth 1 https://example.com/r.git build/c");
	runs("git init -b main build/i");
});

test("the cwd's own repository is this project for running; node -e writes ask only when they may leave it", () => {
	const repoDir = mkdtempSync(join(homedir(), ".cache", "pk-repo-"));
	try {
		mkdirSync(join(repoDir, ".git"));
		mkdirSync(join(repoDir, "pkg"));
		runs([`cd ${repoDir} && make`, "cd .. && npm test"], { cwd: join(repoDir, "pkg"), outsideReadsAllowed: true });
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
	runs([`node -e 'require("fs").writeFileSync("package-lock.json", "x")'`]);
	asks([`node -e 'require("fs").writeFileSync("/etc/x", "x")'`, `node -e 'require("fs").appendFileSync(".git/config", "x")'`]);
});

test("a loop that removes inside the scratch dir runs; one that leaves it asks", () => {
	const scratch = tempDir("pi-keeper-holes-");
	const extra = { scratchDir: scratch };
	runs([`cd ${scratch} && for n in 1 2; do rm -rf cw$n; cp -r cw cw$n; done`], extra);
	asks(
		[`for n in 1 2; do rm -rf ${other}/cw$n; done`, `x=${other}; rm -rf "$x"`, `d=${scratch}; for n in a; do rm -rf $d/../../$n; done`],
		extra,
	);
});

test("auto writes new temp entries and what the session created; the rest of temp asks", () => {
	// the project must be outside the temp dir for the allowance to apply
	const home = mkdtempSync(join(homedir(), ".cache", "pk-temp-"));
	const taken = mkdtempSync(join(tmpdir(), "pk-taken-"));
	const fresh = join(tmpdir(), `pk-fresh-${process.pid}`);
	const inHome: Partial<EvalContext> = { cwd: home };
	try {
		runs([`mkdir ${fresh}`, `mkdir -p ${fresh}/a && echo x > ${fresh}/a/f`, `cp a ${fresh}`], inHome);
		assert.equal(
			evaluate(MODES.auto.permissions, GLOBAL_RULES, { toolName: "write", input: { path: `${fresh}/f` } }, { ...ctx, ...inHome }).action,
			"allow",
		);
		asks(
			[
				`echo x > ${taken}/f`,
				`touch ${taken}`,
				`echo x > ${join(tmpdir(), "jiti", "pk-new.mjs")}`,
				`mkdir ${join(tmpdir(), "claude-0-pk-new")}`,
				`ln -s ${home} ${fresh}`,
				`cp -a . ${fresh} && echo x > ${fresh}/link/f`,
				`rm -rf ${taken}`,
			],
			inHome,
		);
		runs([`echo x > ${taken}/f`], { ...inHome, tempEntries: [taken.slice(tmpdir().length + 1)] });
		for (const mode of ["default", "plan"] as const) assert.notEqual(bash(mode, `mkdir ${fresh}`, inHome), "allow", mode);
		const plan = join(homedir(), ".pi", "agent", "plans", "pk-session.md");
		runs([`echo x >> ${plan}`], { ...inHome, planFile: plan });
		asks([`echo x >> ${plan}.other`], { ...inHome, planFile: plan });
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(taken, { recursive: true, force: true });
	}
});

test("a temp entry replaced by another file is no longer the session's", () => {
	const name = temp.slice(tmpdir().length + 1);
	const inTemp = (entry: string) => ({ cwd: join(root, "project"), tempEntries: [entry] });
	runs(`rm -rf ${temp}`, inTemp(`${name}\0${tempIdentity(name)}`));
	asks(`rm -rf ${temp}`, inTemp(`${name}\0${tempIdentity(name)}0`));
});

test("a new temp entry named relatively is recorded", () => {
	const name = `pk-review-new-${process.pid}`;
	for (const command of [`cd ${tmpdir()} && mkdir ${name}`, `cd ${tmpdir()} && echo x > ${name}`]) {
		assert.deepEqual(newTempEntries(command, undefined, { ...ctx, tempEntries: [] }), [name], command);
	}
});

test("a write through a new temp link is seen when the path is in a variable", () => {
	const link = join(tmpdir(), `pk-review-link-${process.pid}`);
	for (const make of [`tar -xf a.tar -C ${link}`, `mv build/x ${link}`]) {
		asks(`${make}; d=${link}; echo x > $d/todo.md`, { tempEntries: [] });
	}
});
