/**
 * Per-project permission rules for pi-keeper, persisted in
 * `<project root>/.pi/settings.local.json` under a namespaced key:
 *
 *   { "pi-keeper": { "permissions": { "allow": ["Bash(git commit *)"],
 *     "ask": ["Bash(git push *)"], "deny": ["Bash(terraform destroy *)"] } } }
 *
 * `Bash(<tokens> *)` is a token-wise prefix rule, `Bash(<tokens>)` an exact
 * match on the whole canonical command. deny and ask only make things
 * stricter, so they always load. allow rules are code-execution consent:
 * they load only when the file's hash matches one we recorded (every time
 * we write it, or the user approves it in a review), because pi's own
 * project trust can't protect this file. Parsing, matching and the file I/O
 * live here, free of pi types, so they are testable.
 *
 * The code is in project-rules/. This file re-exports it: scripts/replay.ts loads this
 * path from every tree it compares, older ones included.
 */

export {
	NAMESPACE,
	RULES_FILE,
	NO_PROJECT_RULES,
	parseToolRule,
	parseReadDir,
	readDirRuleFor,
	parseFetchHost,
	fetchRuleFor,
	parseVerbatim,
	verbatimRuleFor,
	parseRule,
	parsePattern,
	parseRules,
	findMatchingRule,
	compilePermissions,
	parseAllowedTools,
	type RuleList,
	type ParsedRule,
	type ParsedReadDir,
	type ParsedFetchHost,
	type ParsedVerbatim,
	type ParsedToolRule,
	type ParsedRules,
	type ProjectPermissions,
} from "./project-rules/parse.ts";
export { findProjectRoot, rulesPath, isInsideDir, sha256, fileSignature, atomicWrite } from "./project-rules/files.ts";
export { recordTrust, trustedHash } from "./project-rules/trust.ts";
export {
	loadProjectRules,
	ruleFor,
	exactRuleFor,
	saveRules,
	saveAllowRules,
	removeRule,
	ensureGitExclude,
	type LoadedRules,
	type SaveResult,
	type RemoveResult,
} from "./project-rules/store.ts";
