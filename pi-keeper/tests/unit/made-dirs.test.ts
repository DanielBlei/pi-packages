/** A folder counts as there only when the line surely made it: else its `cd` fails and what follows runs where the shell already was. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createScratchDir } from "../../extensions/bash/paths.ts";
import { xargsFed } from "../../extensions/bash/places.ts";
import { GLOBAL_RULES, MODES } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pk-made-")));
const S = createScratchDir();
mkdirSync(join(S, "sub/deep"), { recursive: true });
mkdirSync(join(S, "locked"), { mode: 0o555 });
mkdirSync(join(cwd, "src"));
writeFileSync(join(S, "file"), "x");
after(() => {
	rmSync(cwd, { recursive: true, force: true });
	rmSync(S, { recursive: true, force: true });
});

const auto = (command: string) =>
	evaluate(MODES.auto.permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, {
		cwd,
		scratchDir: S,
		agentDir: `${homedir()}/.pi/agent`,
		planFile: undefined,
		remembered: [],
	} as EvalContext).action;
const asks = (...commands: string[]) => {
	for (const command of commands) assert.equal(auto(command), "ask", command);
};
const runs = (...commands: string[]) => {
	for (const command of commands) assert.equal(auto(command), "allow", command);
};
const CLEAR = `cd ${S}/n; rm -rf *`;

test("a mkdir that may be skipped made nothing", () => {
	asks(
		`false && mkdir ${S}/n; ${CLEAR}`,
		`true || mkdir ${S}/n; ${CLEAR}`,
		`if false; then mkdir ${S}/n; fi; ${CLEAR}`,
		`if false; then rtk mkdir ${S}/n; fi; ${CLEAR}`,
		`m=mkdir; if false; then $m ${S}/n; fi; ${CLEAR}`,
		`c=cd; if false; then mkdir ${S}/n; fi; $c ${S}/n; rm -rf *`,
		`if false; then for f in n m; do mkdir ${S}/$f; done | cat; fi; ${CLEAR}`,
		`case a in b) mkdir ${S}/n;; esac; ${CLEAR}`,
		`for f in $X; do mkdir ${S}/n; done; ${CLEAR}`,
		`false && (mkdir ${S}/n); ${CLEAR}`,
		`false && sh -c 'mkdir ${S}/n'; ${CLEAR}`,
		`false && eval 'mkdir ${S}/n'; ${CLEAR}`,
		`false && bash <<'E'\nmkdir ${S}/n\nE\n${CLEAR}`,
	);
});

test("a mkdir in the background may not be done yet", () => {
	asks(`mkdir ${S}/n & ${CLEAR}`, `mkdir ${S}/n && ls & ${CLEAR}`);
});

test("a mkdir that fails made nothing", () => {
	asks(
		`mkdir ${S}/no/n; cd ${S}/no/n; rm -rf *`,
		`mkdir ${S}/file; cd ${S}/file; rm -rf *`,
		`mkdir -p ${S}/file/n; cd ${S}/file/n; rm -rf *`,
		`mkdir --help ${S}/n; ${CLEAR}`,
		`mkdir -p ${S}/locked/n; cd ${S}/locked/n; rm -rf *`,
	);
});

test("a folder the line removed is gone", () => {
	asks(
		`mkdir ${S}/n; rm -rf ${S}/n; ${CLEAR}`,
		`mkdir ${S}/n; rmdir ${S}/n; ${CLEAR}`,
		`mkdir ${S}/n; mv ${S}/n ${S}/m; ${CLEAR}`,
		`rm -rf ${S}/sub; cd ${S}/sub; rm -rf *`,
		`rm -rf ${S}/sub/*; cd ${S}/sub/deep; rm -rf *`,
		`cd ${S}/sub; rm -rf *; cd ${cwd}; cd ${S}/sub/deep; rm -rf *`,
		`rm -rf ${S}/sub; mkdir ${S}/sub/n; cd ${S}/sub/n; rm -rf *`,
		`false || rm -rf ${S}/sub; cd ${S}/sub; rm -rf *`,
	);
});

test("a cd in the background, or in front of a subshell that runs anyway, does not move what follows", () => {
	asks(`cd ${S}/sub && ls & rm -rf *`, `true && cd ${S}/sub && ls; (rm -rf *)`);
});

test("a folder that is surely there is trusted", () => {
	runs(
		`cd ${S}/sub; rm -rf *`,
		`mkdir ${S}/n; ${CLEAR}`,
		`mkdir -m 700 ${S}/n; ${CLEAR}`,
		`mkdir -p ${S}/a/b; cd ${S}/a/b; rm -rf *`,
		`mkdir ${S}/a; mkdir ${S}/a/b; cd ${S}/a/b; rm -rf *`,
		`rm -rf ${S}/sub; mkdir ${S}/sub; cd ${S}/sub; rm -rf *`,
		`rm -rf ${S}/sub/*; cd ${S}/sub; rm -rf *`,
		`rm -rf ${S}/other; cd ${S}/sub; rm -rf *`,
		`cd ${S}; mkdir n; cd n; rm -rf *`,
		`ls | wc -l; mkdir -p ${S}/n; ${CLEAR}`,
		`mkdir -p ${S}/n 2>/dev/null || true; ${CLEAR}`,
		`sh -c 'mkdir -p ${S}/n'; ${CLEAR}`,
		`rtk mkdir -p ${S}/n; ${CLEAR}`,
		`if [ -d ${S} ]; then mkdir -p ${S}/n; ${CLEAR}; fi`,
	);
});

test("a chain of `&&` stops when its mkdir or cd fails, so nothing after it can go wrong", () => {
	runs(
		`mkdir ${S}/no/n && cd ${S}/no/n && rm -rf *`,
		`ls && mkdir -p ${S}/n && cd ${S}/n && rm -rf *`,
		`cd ${S} && mkdir -p n && cd n && rm -rf *`,
		`rm -rf ${S}/sub && cd ${S}/sub && rm -rf *`,
		`rm -rf ${S}/n && mkdir ${S}/n && cd ${S}/n && rm -rf * && ls`,
	);
});

test("the names an xargs delete is fed are read from every place it may run in", () => {
	const places = (command: string) => [
		...new Set(xargsFed(command, { cwd, scratchDir: S }, (name) => name === "rm").map(({ dir }) => dir)),
	];
	const list = `cd ${S}/n; ls | xargs rm`;
	assert.deepEqual(places(`mkdir ${S}/n; ${list}`), [`${S}/n`]);
	assert.deepEqual(places(`mkdir ${S}/n && ${list}`), [`${S}/n`]);
	assert.deepEqual(places(`false && mkdir ${S}/n; ${list}`), [`${S}/n`, cwd]);
	assert.deepEqual(places(`true || mkdir ${S}/n; ${list}`), [`${S}/n`, cwd]);
});
