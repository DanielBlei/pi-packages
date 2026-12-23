import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ModeRules } from "../rules/types.ts";
import {
	ANY_TOOL,
	ASK_APPROVAL_TOOL,
	BUILTIN_SEARCH_TOOLS,
	CHILD_PROTOCOL_TOOLS,
	EXIT_PLAN_TOOL,
	LAUNCH_TOOLS,
	READ_TOOLS,
} from "./tool-names.ts";
import { loadPrompt } from "./prompts.ts";

export type ModeName = "default" | "auto" | "agentic" | "plan";

export interface ModeDefinition {
	name: ModeName;
	/** Tools made active in this mode. Enforcement is in `rules`, not here. */
	tools: string[];
	/** Footer badge text, icon, and theme color (rendered bold, see formatModeStatus). */
	badge: string;
	icon: string;
	color: ThemeColor;
	/** One line per mode for the /mode selector (the README's "Use it for" column). */
	description: string;
	/** The mode's own text, the first part of its mode message (prompts/<file>). */
	prompt: string;
	/** Permission rules (see rules/types.ts for semantics). */
	permissions: ModeRules;
	/** Nobody is asked: a call the rules answer with "ask" is blocked and listed (docs/adr/0011). */
	unattended?: true;
}

/** Tools whose `path` argument names what they read. */
const PATH_READ_TOOLS = ["read", ...BUILTIN_SEARCH_TOOLS];

/**
 * Asks shared by every mode: secrets (always ask) and the first reads
 * outside the working directory (until "allow reads outside the cwd").
 */
const READ_SAFETY_RULES: ModeRules["rules"] = [
	{ tools: PATH_READ_TOOLS, match: "secretFile", action: "ask" },
	{ tools: ["bash"], match: "secretBash", action: "ask" },
	// first, so a search over another tree offers that directory (the gate it would
	// unlock) instead of a secret ask nobody can grant; both are asks, so the order
	// only decides which dialog the user sees
	{ tools: [...PATH_READ_TOOLS, "bash"], match: "outsideCwdRead", action: "ask" },
	// ask beats the read-only and remembered allows: a rule for `grep` never covers `grep -r` over a .env
	{ tools: ["bash"], match: "secretSearch", action: "ask" },
	// uploading a secret file (`curl -d @.env`) asks in auto too
	{ tools: ["bash"], match: "secretUpload", action: "ask" },
];

/** Read tools the modes activate (built-in search tools are added by the flag). */
const ACTIVE_READ_TOOLS = READ_TOOLS.filter((name) => !BUILTIN_SEARCH_TOOLS.includes(name));

const WRITE_TOOLS = ["edit", "write"];

const SHELL_TOOLS = ["bash", "powershell"];

/** Shared by auto and agentic, so that agentic never runs what auto would ask about (AGENT-1). */
const AUTO_PERMISSIONS: ModeRules = {
	fallback: "allow",
	rules: [
		{ tools: SHELL_TOOLS, match: "dangerousBash", action: "ask" },
		// shell writes to a literal path outside the cwd (unresolvable targets stay allowed)
		{ tools: SHELL_TOOLS, match: "outsideCwdBashWrite", action: "ask" },
		// rm, mv, truncate, find -delete, git checkout/clean/... aimed outside the cwd; unlike
		// the write rule above, a target that can't be resolved (`rm $X`) asks too
		{ tools: SHELL_TOOLS, match: "outsideCwdDestructive", action: "ask" },
		// running anything but a read in another directory: a read grant never covers it
		{ tools: SHELL_TOOLS, match: "outsideCwdRun", action: "ask" },
		{ tools: WRITE_TOOLS, match: "scratchFile", action: "allow" },
		{ tools: WRITE_TOOLS, match: "planFile", action: "allow" },
		{ tools: WRITE_TOOLS, match: "subagentArtifact", action: "allow" },
		{ tools: WRITE_TOOLS, match: "protectedPath", action: "ask" },
		{ tools: WRITE_TOOLS, match: "outsideCwd", action: "ask" },
		{ tools: WRITE_TOOLS, match: "secretFile", action: "ask" },
		...READ_SAFETY_RULES,
		{ tools: [EXIT_PLAN_TOOL], action: "deny" },
	],
};

export const MODES: Record<ModeName, ModeDefinition> = {
	default: {
		name: "default",
		// Write tools stay declared so the model can attempt them and the user
		// gets a permission dialog. `exit_plan_mode` is declared in every mode so the
		// tool list is identical in all of them (a per-mode list changes the request
		// prefix, which flushes the cache and, behind some gateways, fails signed-thinking
		// sessions); the rule below denies it here.
		tools: [...ACTIVE_READ_TOOLS, ...WRITE_TOOLS, "bash", "mcp", EXIT_PLAN_TOOL, ASK_APPROVAL_TOOL],
		badge: "default",
		icon: "●",
		color: "mdLink",
		description: "everyday work: reads run, edits and other commands ask",
		prompt: loadPrompt("default-mode.md"),
		permissions: {
			fallback: "ask",
			rules: [
				{ tools: [...READ_TOOLS, ...LAUNCH_TOOLS], action: "allow" },
				{ tools: CHILD_PROTOCOL_TOOLS, match: "childSession", action: "allow" },
				{ tools: ["bash"], match: "readOnlyBash", action: "allow" },
				{ tools: ["bash"], match: "rememberedBash", action: "allow" },
				// a whole command approved for the session; plan mode ignores it, so planning stays read-only
				{ tools: ["bash"], match: "rememberedVerbatim", action: "allow" },
				// persisted per-project allow rules; plan mode ignores them
				{ tools: ["bash"], match: "projectAllowBash", action: "allow" },
				// tools declaring readOnlyHint (MCP): no dialog
				{ tools: [ANY_TOOL], match: "readOnlyTool", action: "allow" },
				// a tool or gateway call granted for the session or by the project; plan and auto ignore it
				{ tools: [ANY_TOOL], match: "toolGrant", action: "allow" },
				// ask beats allow: a remembered `git` never covers `git push`
				{ tools: SHELL_TOOLS, match: "dangerousBash", action: "ask" },
				// "Yes, allow all edits this session": the asks below still win
				{ tools: WRITE_TOOLS, match: "scratchFile", action: "allow" },
				// the session plan file: the model ticks off steps while executing the plan
				{ tools: WRITE_TOOLS, match: "planFile", action: "allow" },
				// a subagent child's own report (pi-subagents output dir)
				{ tools: WRITE_TOOLS, match: "subagentArtifact", action: "allow" },
				{ tools: WRITE_TOOLS, match: "sessionEdits", action: "allow" },
				{ tools: WRITE_TOOLS, match: "protectedPath", action: "ask" },
				{ tools: WRITE_TOOLS, match: "outsideCwd", action: "ask" },
				{ tools: WRITE_TOOLS, match: "secretFile", action: "ask" },
				...READ_SAFETY_RULES,
				{ tools: [EXIT_PLAN_TOOL, ASK_APPROVAL_TOOL], action: "deny" },
			],
		},
	},
	auto: {
		name: "auto",
		tools: [...ACTIVE_READ_TOOLS, ...WRITE_TOOLS, "bash", "mcp", EXIT_PLAN_TOOL, ASK_APPROVAL_TOOL],
		badge: "auto",
		icon: "»",
		color: "warning",
		description: "a trusted task: nearly everything runs; dangerous, secret and outside actions ask",
		prompt: loadPrompt("auto-mode.md"),
		permissions: AUTO_PERMISSIONS,
	},
	agentic: {
		name: "agentic",
		tools: [...ACTIVE_READ_TOOLS, ...WRITE_TOOLS, "bash", "mcp", EXIT_PLAN_TOOL, ASK_APPROVAL_TOOL],
		badge: "agentic",
		icon: "»»",
		color: "error",
		description: "a goal without you watching: like auto, but what auto asks about is blocked and listed",
		prompt: loadPrompt("agentic-mode.md"),
		permissions: AUTO_PERMISSIONS,
		unattended: true,
	},
	plan: {
		name: "plan",
		// edit/write must be active so the plan file can be written; every
		// other target is denied by the rules below.
		tools: [...ACTIVE_READ_TOOLS, ...WRITE_TOOLS, "bash", "mcp", EXIT_PLAN_TOOL, ASK_APPROVAL_TOOL],
		badge: "plan",
		icon: "≡",
		color: "success",
		description: "researching and writing a plan: read-only except the plan file",
		prompt: loadPrompt("plan-mode.md"),
		permissions: {
			// Allowlist: any tool not named here (mcp, powershell, tools from
			// other packages, codemode tools) is denied.
			fallback: "deny",
			rules: [
				{ tools: [...READ_TOOLS, ...LAUNCH_TOOLS, EXIT_PLAN_TOOL], action: "allow" },
				{ tools: CHILD_PROTOCOL_TOOLS, match: "childSession", action: "allow" },
				// read-only MCP tools fit research; every other unknown tool stays denied
				{ tools: [ANY_TOOL], match: "readOnlyTool", action: "allow" },
				{ tools: ["bash"], match: "readOnlyBash", action: "allow" },
				// "Yes, and always allow" prefixes are shared with default mode
				{ tools: ["bash"], match: "rememberedBash", action: "allow" },
				// A dangerous command is never context-gathering: denied, so the
				// model puts the step in the plan. Beats every allow above.
				{ tools: ["bash"], match: "dangerousBash", action: "deny" },
				// e.g. running tests or a build to gather context: the user decides.
				// Bash only: other shells stay denied.
				{ tools: ["bash"], match: "unapprovedBash", action: "ask" },
				{ tools: WRITE_TOOLS, match: "planFile", action: "allow" },
				// a subagent child's own report (pi-subagents output dir)
				{ tools: WRITE_TOOLS, match: "subagentArtifact", action: "allow" },
				// the session scratch dir: notes, repros, cloned references
				{ tools: WRITE_TOOLS, match: "scratchFile", action: "allow" },
				...READ_SAFETY_RULES,
			],
		},
	},
};

/** The theme calls the footer chip needs (a subset of pi's Theme). */
export interface StatusTheme {
	fg(color: ThemeColor, text: string): string;
	bold(text: string): string;
}

/**
 * Footer chip, styled here; pi-cc-extensions' footer passes the colors through as sent.
 * Bold `<icon> <badge>` in the mode color, plus a dim ` · ` and yellow `edits` while
 * session edits are allowed.
 */
export function formatModeStatus(theme: StatusTheme, mode: ModeName, edits: boolean): string {
	const { color, icon, badge } = MODES[mode];
	const chip = theme.bold(theme.fg(color, `${icon} ${badge}`));
	return edits ? chip + theme.fg("dim", " · ") + theme.bold(theme.fg("warning", "edits")) : chip;
}

/** Rules prepended to every mode. Deny wins over everything. */
export const GLOBAL_RULES: ModeRules["rules"] = [
	{ tools: SHELL_TOOLS, match: "privilegedBash", action: "deny" },
	// no subagent launch unless its children will load this extension (not even in auto);
	// both launch names: the workflow children behind `subagent_launch` are children too
	{ tools: LAUNCH_TOOLS, match: "bridgeInactive", action: "deny" },
	// user rules from .pi/settings.local.json: deny and ask apply in every mode
	{ tools: SHELL_TOOLS, match: "projectDeny", action: "deny" },
	{ tools: SHELL_TOOLS, match: "projectAsk", action: "ask" },
	// Tool(...) and Mcp(...) rules for tools that are not built in
	{ tools: [ANY_TOOL], match: "projectDenyTool", action: "deny" },
	{ tools: [ANY_TOOL], match: "projectAskTool", action: "ask" },
];

/** Every tool any mode activates; tools outside this set are preserved as-is. */
export const MANAGED_TOOLS = new Set<string>(Object.values(MODES).flatMap((m) => m.tools));

/** Ctrl+Shift+M / Alt+M cycle in this order. Plan is last on purpose: the key never leads from an unapproved plan into agentic (AGENT-10). */
export const MODE_CYCLE: ModeName[] = ["default", "auto", "agentic", "plan"];

/** Every mode, for `/mode`: its selector, completions and usage text. */
export const MODE_NAMES: ModeName[] = ["default", "auto", "agentic", "plan"];

/** Edits and commands run unasked in this mode, unless a danger is seen. */
export const runsFreely = (mode: ModeName): boolean => mode === "auto" || mode === "agentic";

/**
 * The closing instruction of each mode, the last line of its mode message: what to
 * do now that the mode changed. The mode prompt above it carries the rules; this
 * only names the next step, so it never repeats the mode's own text.
 */
export const MODE_ANNOUNCEMENTS: Record<ModeName, string> = {
	default: "Continue the task.",
	auto: "Continue the task.",
	agentic: "Continue the task to the end.",
	plan: "Call `exit_plan_mode` when the plan file is ready.",
};

/**
 * The short announcement steered mid-run under `modeInstructions: "prompt"`, where the mode
 * text sits in the system prompt and is only recomposed on the next prompt: it says what
 * changed now and why earlier restrictions are void, without repeating the mode's own text.
 */
export const MODE_CHANGE_NOTICES: Record<ModeName, string> = {
	default:
		"default mode: file edits and non-read-only bash now ask the user (a permission dialog is shown). Plan-mode and earlier permission instructions no longer apply. Continue the task.",
	auto: "auto mode: file edits and bash now run without asking; only dangerous commands, protected paths, changes and commands outside the working directory and secrets still ask. Plan-mode and earlier permission restrictions no longer apply. Continue the task.",
	agentic:
		"agentic mode: carry the goal to the end without stopping. Edits and bash run without asking; what auto mode would ask about is blocked with a reason and an id. Don't reach the same effect another way: leave that step, go on, and list it under Caveats at the end. `ask_approval` is the last resort. Plan-mode and earlier permission instructions no longer apply. Continue the task.",
	plan: "plan mode: read-only research. Write the plan to the plan file, then call exit_plan_mode. Commands that are not read-only ask the user: use them only to gather context. Dangerous commands are denied: put them in the plan.",
};

/** Deny reason for privilege escalation (all modes). */
export const PRIVILEGE_REASON =
	"Commands needing elevated privileges (sudo, su, doas, pkexec, run0) are never run by you. Give the user the exact command to run themselves (they can type `! <command>` in pi), explain why it is needed, then stop and wait for the user to confirm it is done before continuing.";
