/**
 * Permission rule evaluation for pi-keeper.
 *
 * Each mode is a fallback action plus a list of rules. Every rule whose
 * tool and matcher match the call contributes its action; the strictest
 * wins (deny > ask > allow), so an allow rule can never
 * override a dangerous-command ask or the global privilege deny. When no
 * rule matches, the mode's fallback applies.
 *
 * The code is in rules/. This file re-exports it: scripts/replay.ts loads this
 * path from every tree it compares, older ones included.
 */

export {
	SEVERITY,
	type Action,
	type Matcher,
	type Rule,
	type ModeRules,
	type EvalContext,
	type ToolHints,
	type Decision,
} from "./rules/types.ts";
export { verbatimKey, commandOf, pathOf, type ToolCall } from "./rules/calls.ts";
export { launchNestedCalls, launchNestedHazards } from "./rules/launch.ts";
export {
	MATCHER_KIND,
	programOf,
	coversCommand,
	LOCKABLE_TOOLS,
	lockApprovedInput,
	evaluate,
	secretCallKey,
	asksForSecret,
	type MatcherKind,
} from "./rules/evaluate.ts";
export { patternString, coveringPatterns, bashWhy, type PatternSource } from "./rules/why.ts";
