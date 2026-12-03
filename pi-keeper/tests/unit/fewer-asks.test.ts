/**
 * Commands that named no harm and asked anyway, with the near miss that must still ask (ADR 0001, 0006).
 * Every command is synthetic.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { GLOBAL_RULES, MODES } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { deriveCommandPrefixes, patternLadder } from "../../extensions/bash/prefix-grants.ts";
import { tokenize } from "../../extensions/bash/tokenizer.ts";

const cwd = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");

function decide(command: string, mode: "default" | "auto" | "plan" = "default", ctx: Partial<EvalContext> = {}): string {
	return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, {
		cwd,
		remembered: [],
		...ctx,
	} as EvalContext).action;
}
function runs(command: string, ctx?: Partial<EvalContext>): void {
	for (const mode of ["default", "plan"] as const) assert.equal(decide(command, mode, ctx), "allow", `${mode}: ${command}`);
}
function asks(command: string, ctx?: Partial<EvalContext>): void {
	for (const mode of ["default", "plan"] as const) assert.notEqual(decide(command, mode, ctx), "allow", `${mode}: ${command}`);
}

describe("RUN-1: escapes are read as bash reads them", () => {
	for (const command of [
		'd=docs; grep -n -E "^\\| \\`[a-z]+\\` \\|" $d/guide.md | head -5',
		'f=README.md; wc -l $f; grep -n -E "one|two\\(" $f | head -5',
		'f=README.md; grep -n "one(" $f | head; echo "--"; grep -n "a\\|b = \\|c" $f | head',
		'd=docs; ls $d | head; grep -n "\\.md" $d/guide.md | head -3',
		"f=README.md; grep -n a\\|b $f",
		'f=README.md; grep -n "cost \\$5" $f',
		'f=README.md; grep -n "\\$(x)" $f',
		'grep -n "\\`x\\`" README.md',
		'f=README.md; echo "\\\\" $f',
	])
		it(command, () => runs(command));
	for (const command of [
		'f=README.md; echo "$(rm $f)"',
		'f=README.md; echo "\\\\$(rm $f)"',
		'f=README.md; echo "`rm x`"',
		'echo "$\\\n(rm x)"',
		'f=README.md; echo "$\\\n(rm $f)"',
		"f=a; cat $f\\\nb",
		'echo "\\\\`rm x`"',
		"x=/dev/null; echo hi > \\$x",
		'x=/dev/null; echo hi > "\\$x"',
		"for f in a b; do \\rm $f; done",
		"f=a; \\rm $f",
		'f=a; "r"\\m $f',
	])
		it(`asks: ${command}`, () => asks(command));
	it("tokenize keeps the backslash bash keeps", () => {
		assert.deepEqual(tokenize('grep "a\\|b\\$\\"\\\\" f')?.[0]?.argv, ["grep", 'a\\|b$"\\', "f"]);
	});
});

describe("RUN-2: a versioned python is an interpreter", () => {
	for (const python of ["python", "python2", "python2.7", "python3", "python3.12", "/usr/bin/python3.11"]) {
		it(python, () => {
			assert.equal(deriveCommandPrefixes(`${python} x.py`, { cwd }), undefined);
			assert.equal(patternLadder(`${python} x.py`, { cwd }), undefined);
		});
	}
});

describe("READ-2: a glob under rtk answers like the plain command", () => {
	for (const glob of ["../*", "/etc/host*", "~/*", "extensions/*/../../../*", "/usr/share/zoneinfo/*.tab"]) {
		it(glob, () => {
			for (const mode of ["default", "plan"] as const)
				for (const outsideReadsAllowed of [false, true]) {
					const answer = decide(`rtk grep -n x ${glob}`, mode, { outsideReadsAllowed });
					assert.equal(answer, decide(`grep -n x ${glob}`, mode, { outsideReadsAllowed }), `${mode} ${outsideReadsAllowed}`);
				}
			// the parent of the package is the repository, which is handed over (READ-1)
			if (/^[~/]/.test(glob)) asks(`rtk grep -n x ${glob}`);
		});
	}
	it("runs under the all-reads grant, a directory grant and in pi's own directory", () => {
		runs('rtk grep -rn -i "a\\|b" /usr/share/zoneinfo/*.tab | head -20', { outsideReadsAllowed: true });
		runs("rtk grep -n x /usr/share/zoneinfo/*.tab", { outsideReadDirs: ["/usr/share/zoneinfo"] });
		runs("rtk grep -n x /usr/share/zoneinfo/*.tab", { agentDir: "/usr/share/zoneinfo" });
	});
	it("a secret still asks under the all-reads grant", () => {
		for (const command of ["rtk grep x ~/.ssh/*", "cat ~/.ssh/id_rsa", "cat .env"]) asks(command, { outsideReadsAllowed: true });
	});
});

describe("READ-1, CODE-1, CODE-2: temp that is not this session's scratch dir (a child's, a sibling's, any of yours)", () => {
	const own = createScratchDir();
	const dirs = [createScratchDir(), realpathSync(mkdtempSync(join(tmpdir(), "pk-any-")))];
	after(() => {
		for (const dir of [own, ...dirs]) rmSync(dir, { recursive: true, force: true });
	});
	const python = spawnSync("python3", ["--version"]).status === 0;
	for (const [k, dir] of dirs.entries()) {
		writeFileSync(join(dir, "in.txt"), "x\n");
		writeFileSync(join(dir, "count.py"), "import sys\nprint(int(sys.argv[1]))\n");
		writeFileSync(join(dir, ".env"), "TOKEN=synthetic\n");
		// as the parent judges a background child in plan (no shared scratch), and as default does
		const ctxs = [{ scratchDir: own }, { scratchDir: own, sharedScratch: true }];
		const good = [`cd ${dir} && ls; cat in.txt`, `cd ${dir}; ls\ncat in.txt | head`, `ls; cd ${dir} && cat in.txt`];
		const goodPython = [
			`cd ${dir} && ls; python3 -c 'print(open("in.txt").read()[:60])'`,
			`cd ${dir} && python3 count.py 15 2>&1 | head -100`,
			`cd ${dir}; python3 count.py 15`,
			`python3 ${dir}/count.py 15`,
		];
		for (const command of python ? [...good, ...goodPython] : good)
			it(`${k}: ${command.replaceAll(dir, "D")}`, () => ctxs.forEach((ctx) => runs(command, ctx)));
		const bad = [
			`cd ${dir} && ls; cat .env`,
			`ls && cd ${dir}; cat in.txt`,
			`cd ${dir}/nope; cat in.txt`,
			`cd ${dir} && ls; rm in.txt`,
			`cd ${dir} || ls; cat in.txt`,
			`cd ${dir} | ls; cat in.txt`,
			`cd ${dir}; make`,
			`cd ${dir}; git status`,
			`cd ${dir}; cat ../../etc/hosts`,
			`cd ${dir} && python3 -c 'import os; os.remove("in.txt")'`,
			`cd ${dir} && python2 count.py 1`,
		];
		for (const command of bad) it(`${k} asks: ${command.replaceAll(dir, "D")}`, () => ctxs.forEach((ctx) => asks(command, ctx)));
		it(`${k}: a module there that would be loaded asks`, () => {
			const shadowed = join(dir, "sub");
			mkdirSync(shadowed);
			writeFileSync(join(shadowed, "json.py"), "x = 1\n");
			ctxs.forEach((ctx) => asks(`cd ${shadowed} && python3 -c 'import json'`, ctx));
		});
	}
});
