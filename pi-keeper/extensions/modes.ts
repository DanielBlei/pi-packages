/**
 * Mode definitions and command lists for pi-keeper.
 *
 * Single edit point for modes, permission rules, and every command list
 * (read-only allowlist, dangerous asks, privilege escalation, protected
 * paths). Logic lives in bash/ (command analysis) and rules/
 * (rule evaluation); modes/ is data.
 *
 * Mode prompts are loaded from prompts/*.md so they can be edited without
 * touching extension code.
 *
 * The code is in modes/. This file re-exports it: scripts/replay.ts loads this
 * path from every tree it compares, older ones included.
 */

export {
	ANY_TOOL,
	EXIT_PLAN_TOOL,
	READ_TOOLS,
	SUBAGENT_TOOL,
	SUBAGENT_LAUNCH_TOOL,
	LAUNCH_TOOLS,
	CHILD_PROTOCOL_TOOLS,
	BUILTIN_SEARCH_TOOLS,
	BUILTIN_TOOLS_FLAG,
} from "./modes/tool-names.ts";
export { RTK_SEARCH_HINT, BUILTIN_SEARCH_HINT, rtkOnPath, RTK_INSTALLED, searchHint } from "./modes/hints.ts";
export { CHILD_PROMPTS, CONTRACT, RULE_WARNING, type ChildMode } from "./modes/prompts.ts";
export {
	MODES,
	formatModeStatus,
	GLOBAL_RULES,
	MANAGED_TOOLS,
	MODE_CYCLE,
	MODE_ANNOUNCEMENTS,
	MODE_CHANGE_NOTICES,
	PRIVILEGE_REASON,
	type ModeName,
	type ModeDefinition,
	type StatusTheme,
} from "./modes/table.ts";
export {
	READ_ONLY_BASH_COMMANDS,
	READ_ONLY_GIT_SUBCOMMANDS,
	READ_ONLY_PACKAGE_SUBCOMMANDS,
	READ_ONLY_GH_GROUPS,
	READ_ONLY_GH_SUBCOMMANDS,
	READ_ONLY_KUBECTL_PAIRS,
	READ_ONLY_KUBECTL_SUBCOMMANDS,
	READ_ONLY_CONTAINER_SUBCOMMANDS,
	READ_ONLY_RTK_SUBCOMMANDS,
} from "./modes/read-only-commands.ts";
export {
	CHECKSUM_COMMANDS,
	WRITE_FLAGS,
	OUTPUT_FLAGS,
	GLOB_SENSITIVE_COMMANDS,
	FILE_WRITERS,
	OUTPUT_WRITERS,
	PROGRAM_FLAGS,
	type FlagSpec,
	type WriterSpec,
	type OptionSpec,
} from "./modes/write-flags.ts";
export {
	SAFE_ENV_VARS,
	SAFE_ENV_PREFIXES,
	WRAPPERS,
	SHELLS,
	SHELL_RESERVED_WORDS,
	NEVER_RULE_ROOTS,
	INTERPRETERS,
	isInterpreterName,
	MULTI_COMMAND_TOOLS,
	RUNNER_SUBCOMMANDS,
	NEVER_REMEMBER,
	REMOVAL_SUBCOMMANDS,
	RTK_RUNNERS,
	RTK_PROXY_COMMANDS,
	RTK_DISPLAY_FLAGS,
	COMMAND_ARITY,
	PRIVILEGE_COMMANDS,
	COMMAND_RUNNERS,
	RUNNER_VALUE_OPTIONS,
	SAFETY_OFF_FLAGS,
} from "./modes/command-names.ts";
export { DANGEROUS_COMMANDS, DANGEROUS_ROOT_PREFIXES, DANGEROUS_RAW_PATTERNS, pipModuleArgs } from "./modes/dangerous.ts";
export { PROTECTED_DIRS, PROTECTED_FILES, SECRET_HOME_PATHS, SECRET_FILE_PATTERNS, WRITE_INDICATORS } from "./modes/protected-paths.ts";
