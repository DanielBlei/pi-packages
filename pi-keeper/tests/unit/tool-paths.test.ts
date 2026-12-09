import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { tempDir } from "../mocks/temp.ts";
import { join } from "node:path";
import { test } from "node:test";
import { MODES, GLOBAL_RULES, type ModeName } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { pathOf } from "../../extensions/rules/calls.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";

const cwd = tempDir("pk-tool-paths-");
const ctx: EvalContext = { cwd, remembered: [], agentDir: join(homedir(), ".pi", "agent") };
const judge = (mode: ModeName, toolName: string, path: string) =>
	evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName, input: { path } }, ctx).action;

test("a file-tool path is read the way pi reads it", () => {
	assert.equal(pathOf({ path: "@src/a" }), "src/a");
	assert.equal(pathOf({ path: "file:///home/u/%2Essh/id" }), "/home/u/.ssh/id");
	assert.equal(pathOf({ path: "a b" }), "a b");
	assert.equal(pathOf({ path: "@@a" }), "@a");
});

test("`@` and file:// spellings meet the same checks as the plain path", () => {
	for (const path of ["@/etc/x", "file:///etc/x", "@~/x", "@.git/config", "file://%zz"])
		assert.equal(judge("auto", "write", path), "ask", path);
	for (const path of ["@.env", "file:///etc/hosts", "@~/.npmrc"]) assert.equal(judge("auto", "read", path), "ask", path);
	for (const path of ["@src/a", "src/a"]) {
		assert.equal(judge("auto", "write", path), "allow", path);
		assert.equal(judge("auto", "read", path), "allow", path);
	}
});

test("the read tool's curly-quote retry is judged by the file it opens", () => {
	// neither spelling looks secret by name: only the file the retry finds does
	writeFileSync(join(cwd, ".env"), "K=1\n");
	assert.equal(judge("auto", "read", "kim's notes"), "allow", "nothing to retry into yet");
	symlinkSync(join(cwd, ".env"), join(cwd, "kim’s notes"));
	assert.equal(judge("auto", "read", "kim's notes"), "ask");
});
