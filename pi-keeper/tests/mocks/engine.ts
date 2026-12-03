/**
 * Asks the rule engine what it decides about a call, on a project and a neighbour that exist on disk.
 * Both sit outside the temp dir, so "outside the project" never looks like temp. Nothing is executed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { GLOBAL_RULES, MODES, type ModeName } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";

/** An inline python run, one script line per argument. */
export const py = (...lines: string[]): string => `python3 - <<'EOF'\n${lines.join("\n")}\nEOF`;

/** Call once per test file: the directories go when its tests are done. */
export function engineSandbox() {
	// a CI runner has no ~/.cache yet
	mkdirSync(join(homedir(), ".cache"), { recursive: true });
	const root = mkdtempSync(join(homedir(), ".cache", "pk-engine-"));
	/** The project: `src/`, `build/` and a `.env`. */
	const cwd = join(root, "project");
	/** A directory that is not the project, holding `keep.txt`. */
	const other = join(root, "other");
	for (const dir of [join(cwd, "src"), join(cwd, "build"), other]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(cwd, ".env"), "K=1\n");
	writeFileSync(join(other, "keep.txt"), "x");
	after(() => rmSync(root, { recursive: true, force: true }));

	const ctx: EvalContext = { cwd, remembered: [], agentDir: join(homedir(), ".pi", "agent") };
	const call = (mode: ModeName, toolName: string, input: Record<string, unknown>, extra: Partial<EvalContext> = {}) =>
		evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName, input }, { ...ctx, ...extra }).action;
	const bash = (mode: ModeName, command: string, extra: Partial<EvalContext> = {}) => call(mode, "bash", { command }, extra);
	const expectAuto = (action: "ask" | "allow", commands: string | readonly string[], extra: Partial<EvalContext>) => {
		for (const command of typeof commands === "string" ? [commands] : commands) assert.equal(bash("auto", command, extra), action, command);
	};
	/** Auto asks about each command. */
	const asks = (commands: string | readonly string[], extra: Partial<EvalContext> = {}) => expectAuto("ask", commands, extra);
	/** Auto runs each command unasked. */
	const runs = (commands: string | readonly string[], extra: Partial<EvalContext> = {}) => expectAuto("allow", commands, extra);
	return { root, cwd, other, ctx, call, bash, asks, runs };
}
