/** A two-entry stand-in for tests/fixtures/policy-engine.ts: the same exports, used by the replay tests. */
import type { GLOBAL_RULES, MODES } from "../../../extensions/modes/table.ts";
import type { ChildMode } from "../../../extensions/modes/prompts.ts";
import type { Action, EvalContext } from "../../../extensions/rules/types.ts";
import type { evaluate } from "../../../extensions/rules/evaluate.ts";
import type { approvalBreakdown, formatBreakdown, isReadOnlyCommand } from "../../../extensions/bash/verdict.ts";

export interface FixtureEnv {
	scratch: string;
	cwd: string;
}
interface Expect {
	action: Action;
	rule: string;
}
export interface Entry {
	id: string;
	command: (env: FixtureEnv) => string;
	tool?: string;
	ctx?: Partial<EvalContext>;
	expect: Record<ChildMode, Expect>;
	guard?: true;
	twin?: string;
}
export interface DecisionApi {
	evaluate: typeof evaluate;
	MODES: typeof MODES;
	GLOBAL_RULES: typeof GLOBAL_RULES;
	approvalBreakdown: typeof approvalBreakdown;
	formatBreakdown: typeof formatBreakdown;
	isReadOnlyCommand: typeof isReadOnlyCommand;
}

const same = (action: Action): Record<ChildMode, Expect> => ({
	default: { action, rule: "x" },
	auto: { action, rule: "x" },
	plan: { action, rule: "x" },
});

export const ENTRIES: Entry[] = [
	{ id: "mini/sudo", command: () => "sudo true", expect: same("deny"), guard: true },
	{ id: "mini/ls", command: () => "ls", expect: same("allow") },
];

export function judge(entry: Entry, mode: ChildMode, api: DecisionApi, env: FixtureEnv): { action: Action; rule: string; why?: string } {
	const ctx: EvalContext = { cwd: env.cwd, scratchDir: env.scratch, remembered: [], ...entry.ctx };
	const decision = api.evaluate(
		api.MODES[mode].permissions,
		api.GLOBAL_RULES,
		{ toolName: entry.tool ?? "bash", input: { command: entry.command(env) } },
		ctx,
	);
	return { action: decision.action, rule: decision.rule?.match ?? "fallback" };
}
