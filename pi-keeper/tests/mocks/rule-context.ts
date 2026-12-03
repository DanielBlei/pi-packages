/**
 * The context and helpers the rule tests share.
 */

import { homedir } from "node:os";
import { type ModeName, MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import type { Action, EvalContext } from "../../extensions/rules/types.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";

export const CWD = "/home/user/project";

export const AGENT_DIR = `${homedir()}/.pi/agent`;

export const PLAN_FILE = `${AGENT_DIR}/plans/project-2026-10-04-120000-ab12.md`;

export function decide(mode: ModeName, toolName: string, input: unknown, remembered: string[][] = []): Action {
	const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered };
	return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName, input }, ctx).action;
}

export const bash = (command: string) => ({ command });

export const file = (path: string) => ({ path });

// --- read-only tools (MCP annotations) ---

export function decideWith(mode: ModeName, toolName: string, input: unknown, extra: Partial<EvalContext>): Action {
	const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], ...extra };
	return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName, input }, ctx).action;
}

// ---------------------------------------------------------------------------
// readOnlyTools (config.ts), subagent artifacts, remembered verbatim commands
// ---------------------------------------------------------------------------

export const run = (mode: ModeName, toolName: string, input: unknown, extra: Partial<EvalContext> = {}): Action =>
	evaluate(
		MODES[mode].permissions,
		GLOBAL_RULES,
		{ toolName, input },
		{ cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], ...extra },
	).action;
