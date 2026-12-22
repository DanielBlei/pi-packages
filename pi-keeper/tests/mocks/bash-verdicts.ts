/**
 * "This command runs" and "this command does not", in default and plan, for the tests that judge bash
 * commands over a real folder.
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { GLOBAL_RULES, MODES, type ModeName } from "../../extensions/modes/table.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { Action, EvalContext } from "../../extensions/rules/types.ts";

export function bashVerdicts({ cwd, scratch }: { cwd: string; scratch: string }) {
	const context = (extra: Partial<EvalContext> = {}): EvalContext => ({
		cwd,
		scratchDir: scratch,
		agentDir: `${homedir()}/.pi/agent`,
		planFile: undefined,
		remembered: [],
		...extra,
	});
	const decide = (mode: ModeName, command: string, extra: Partial<EvalContext> = {}): Action =>
		evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, context(extra)).action;
	const runs = (...commands: string[]): void => {
		for (const command of commands)
			for (const mode of ["default", "plan"] as const) assert.equal(decide(mode, command), "allow", `${mode}: ${command}`);
	};
	const held = (...commands: string[]): void => {
		for (const command of commands)
			for (const mode of ["default", "plan"] as const) assert.notEqual(decide(mode, command), "allow", `${mode}: ${command}`);
	};
	return { context, decide, runs, held };
}
