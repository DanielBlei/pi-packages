/** Types, texts and small pure helpers of the extension. */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { SUBAGENT_LAUNCH_TOOL } from "../modes/tool-names.ts";
import { type ModeName, MODES } from "../modes/table.ts";
import { type ToolCall, commandOf, pathOf } from "../rules/calls.ts";
import { secretUploads, UNCHECKED_TREE } from "../bash/uploads.ts";
import { workDirsOf, runGrantDirs, outsideDestructiveTargets } from "../bash/places.ts";
import { outsideCwdReadPaths, readGrantDir, globDirectory } from "../bash/outside-reads.ts";
import type { PathContext } from "../bash/scan.ts";
import { outsideCwdBashWrites } from "../bash/write-judge.ts";
import { secretSearchHits } from "../bash/search.ts";
import { type ProjectPermissions, RULES_FILE } from "../project-rules/parse.ts";
import type { LoadedRules } from "../project-rules/store.ts";
import type { UiRelay } from "../ui-relay.ts";
import type { DialogTitle } from "../title.ts";
import { DESCRIBE_COMMAND_LIMIT, type Preview } from "../preview.ts";

export interface KeeperState {
	mode: ModeName;
	/** Session plan file (created on first entry into plan mode). */
	planFilePath?: string;
}

export interface ToolCallBlock {
	block: true;
	reason: string;
	terminate?: boolean;
}

/** A command pattern to remember: a token prefix, or the whole command when `exact`. */
export interface Pattern {
	tokens: readonly string[];
	exact: boolean;
}

/** `git commit *`, or `npm test (exact)`. */
export function patternText(p: Pattern): string {
	return p.exact ? `${p.tokens.join(" ")} (exact)` : `${p.tokens.join(" ")} *`;
}

/**
 * The text blocks of an assistant message, joined. pi exposes no extractor, so
 * this is the one place a `turn_end` payload turns into the text the rulebook
 * matches; anything that is not an assistant message yields "".
 */
export function assistantText(message: unknown): string {
	const content =
		(message as { role?: unknown; content?: unknown }).role === "assistant" ? (message as { content?: unknown }).content : undefined;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				typeof block === "object" &&
				block !== null &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("\n")
		.trim();
}

/** A project rules file as last read, with the permissions it yields. */
export interface ProjectState {
	file: string;
	/** Stat signature when read; a change triggers a re-read. */
	signature: string;
	loaded: LoadedRules;
	permissions: ProjectPermissions;
}

export const STATUS_KEY = "pi-keeper-mode";

/** The widget that shows the mode for a moment after a switch (above the prompt). */
export const FLASH_KEY = "pi-keeper-mode-flash";

export const STATE_ENTRY = "pi-keeper";

/** Status line showing how many background approvals wait. */
export const ASKS_STATUS_KEY = "pi-keeper-asks";

export const LOAD_RULES = "Load them";

export const IGNORE_RULES = "Ignore for this session";

export const PLAN_AUTO = "Yes, in auto mode";

export const PLAN_MANUAL = "Yes, approving each edit";

export const TYPE_PATTERN = "Type a pattern\u2026";

export const SCOPE_SESSION = "For this session";

export const SCOPE_PROJECT = "Always in this project";

export const WAITING_MESSAGE = "Waiting for approval\u2026";

/** Most remembered "why it ran" notes (tool rows older than this lose their badge). */
export const MAX_CALL_NOTES = 200;

export const REMOVE = "Remove";

export const CANCEL = "Cancel";

/** Most commands read from one exit_plan_mode call. */
export const MAX_PLAN_COMMANDS = 50;

/** Longest list of commands in the plan-approval option label (the title has all of them). */
export const PLAN_LABEL_COMMANDS_LIMIT = 70;

/** Most plan characters echoed to the model in the approval result (the plan file has the rest). */
export const PLAN_ECHO_LIMIT = 100_000;

export const PLAN_REJECTED_TEXT =
	"The user turned the plan down without comment. It was NOT approved and plan mode is still active. Stop here and wait for the user's next instruction.";

export const PLAN_ABORTED_TEXT =
	"The plan review was cut off before the user decided. The plan was NOT approved and plan mode is still active. Stop here and wait for the user's next instruction.";

/** One sentence on how edits behave after approval, by the mode the plan runs in. */
export const APPROVED_MODE_NOTE: Record<"auto" | "default", string> = {
	auto: "Edits and commands run without asking; only dangerous commands, protected paths, outside-the-project changes and secrets still ask.",
	default: "Each file edit or command outside the pre-approved ones shows the user a prompt; that is expected, so keep going.",
};

export const NOT_IN_PLAN_MODE =
	"Plan mode is not active, so there is nothing to exit. This tool only ends plan mode once a plan is written. If a plan was already approved, carry on with the work.";

/** Appended to the plan-mode announcement when the plan file already has a plan (a second /plan in the session). */
export const PLAN_REENTRY_NOTE =
	"This session already has a plan file with content. Read it first. Same task: update it and drop stale or done sections (some checkboxes may be ticked). Different task: overwrite it with a fresh plan. Edit the plan file before every exit_plan_mode call.";

export const ASK_HINTS: Partial<Record<string, string>> = {
	dangerousBash: "Flagged as a potentially dangerous command.",
	protectedPath: "Protected path (repository or tool configuration).",
	outsideCwd: "Outside the working directory.",
	outsideCwdRead: "Reads outside the working directory.",
	outsideCwdBashWrite: "Writes outside the working directory.",
	outsideCwdDestructive: "Deletes or overwrites outside the working directory, or a target that can't be checked.",
	outsideCwdRun: "Runs in a directory outside the working directory.",
	secretSearch: "A recursive search could read secret files (.env, private keys, credential files) that git does not track.",
	secretUpload: "Uploads a secret file (.env, private key, credential file).",
	unapprovedBash: "Plan mode: approve only if it is needed to gather context for the plan.",
	projectAsk: `Matches an ask rule in ${RULES_FILE}, or the file cannot be read or is not valid JSON (then every shell command asks until it is fixed).`,
	projectAskTool: `Matches an ask rule for this tool in ${RULES_FILE}.`,
	secretFile: "May expose secrets (.env, private keys, credential files).",
	secretBash: "May expose secrets (.env, private keys, credential files).",
};

/** Whether a file exists and holds more than whitespace. */
/** Tells the model a plan file that is not on disk yet must be created, not read (a read of it fails with ENOENT). */
export function hasContent(file: string): boolean {
	try {
		return readFileSync(file, "utf8").trim() !== "";
	} catch {
		return false;
	}
}

export function plansDir(): string {
	return join(getAgentDir(), "plans");
}

/** `<project>-<date>-<time>-<rand>.md` under ~/.pi/agent/plans. */
export function makePlanFilePath(cwd: string): string {
	const now = new Date();
	const pad = (n: number): string => String(n).padStart(2, "0");
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const rand = Math.random().toString(16).slice(2, 6);
	const project = basename(cwd).replace(/[^A-Za-z0-9._-]/g, "_") || "project";
	return join(plansDir(), `${project}-${date}-${time}-${rand}.md`);
}

/** The ask hint for a matcher; names the file for the secret searches and uploads. */
export function askHint(match: string | undefined, command: string, paths: PathContext, detail?: string): string | undefined {
	if (match === undefined) return undefined;
	// a launch call that will run a command or write a file: name it, the call description does not
	if (match === "launchNested") return detail === undefined ? undefined : `The child leaves this behind: ${detail}.`;
	if (match === "secretSearch") {
		const hit = secretSearchHits(command, paths)[0];
		if (hit?.why === "secret") return `A recursive search would read the secret file \`${hit.path}\`.`;
		if (hit?.why === "limit") return `A recursive search over \`${hit.path}\` is too large to check for secret files.`;
		if (hit?.why === "unchecked") return "A recursive search path can't be checked for secret files.";
	}
	if (match === "secretUpload") {
		const file = secretUploads(command, paths)[0];
		if (file?.endsWith(UNCHECKED_TREE))
			return `Uploads \`${file.slice(0, -UNCHECKED_TREE.length)}\`, which may hold secret files: it is too large or unreadable to check.`;
		if (file !== undefined) return `Uploads the secret file \`${file}\`.`;
	}
	return ASK_HINTS[match];
}

/**
 * Label, main part and — when the main part is a whole shell command — its language.
 * The main part (command, path, arguments) is what the dialog styles as a command; only a
 * real command gets a language, so the placeholder for a truncated command stays prose.
 */
export function describeParts(call: ToolCall): { label: string; main: string; lang?: string } {
	if (call.toolName === "bash" || call.toolName === "powershell") {
		const command = commandOf(call.input);
		const lang = call.toolName === "powershell" ? "powershell" : "bash";
		return command.length > DESCRIBE_COMMAND_LIMIT
			? { label: `${call.toolName}: `, main: "(full command shown below)" }
			: { label: `${call.toolName}: `, main: command, lang };
	}
	// a workflow child: name the agent and the first line of its task, not the whole call input
	if (call.toolName === SUBAGENT_LAUNCH_TOOL) {
		const input = call.input as { key?: unknown; agent?: unknown; task?: unknown } | undefined;
		const key = typeof input?.key === "string" && input.key !== "" ? input.key : "child";
		const agent = typeof input?.agent === "string" && input.agent !== "" ? input.agent : "";
		const task = typeof input?.task === "string" ? input.task.trim().split("\n")[0] : "";
		const what = [agent, task].filter((part) => part !== "").join(" · ");
		return {
			label: `${key} (${agent === "" ? "subagent" : agent}): `,
			main: what.length > DESCRIBE_COMMAND_LIMIT ? `${what.slice(0, DESCRIBE_COMMAND_LIMIT)}\u2026` : what,
		};
	}
	const path = pathOf(call.input);
	if (path !== "") return { label: `${call.toolName} `, main: path };
	const args = JSON.stringify(call.input ?? {});
	return { label: `${call.toolName} `, main: args.length > 200 ? `${args.slice(0, 200)}…` : args };
}

/** The directories a "work in <dir>/" grant would name for an ask about an outside run, write or delete. */
export function workGrantOffer(call: ToolCall, match: string | undefined, paths: PathContext): string[] | undefined {
	if (match === "outsideCwd") {
		const path = pathOf(call.input);
		return workDirsOf([path.startsWith("~") ? path : resolve(paths.cwd, path)], paths);
	}
	if (call.toolName !== "bash") return undefined;
	const command = commandOf(call.input);
	if (match === "outsideCwdRun") return runGrantDirs(command, paths);
	if (match === "outsideCwdBashWrite") return workDirsOf(outsideCwdBashWrites(command, paths), paths);
	if (match === "outsideCwdDestructive") return workDirsOf(outsideDestructiveTargets(command, paths), paths, true);
	return undefined;
}

/** The directories an outside read would grant: one per path the call reads. Undefined when none can be named or any is too broad ("/", the home dir). */
export function readGrantDirsOf(call: ToolCall, paths: PathContext): string[] | undefined {
	const targets = call.toolName === "bash" ? outsideCwdReadPaths(commandOf(call.input), paths) : [pathOf(call.input)];
	if (targets.length === 0) return undefined;
	const dirs = new Set<string>();
	for (const target of targets) {
		// a glob names its directory; a file whose name holds a glob character is itself
		const dir =
			readGrantDir(target, paths.cwd) ??
			(call.toolName === "bash" && globDirectory(target) !== undefined
				? readGrantDir(globDirectory(target) ?? target, paths.cwd)
				: undefined);
		if (dir === undefined) return undefined;
		dirs.add(dir);
	}
	return [...dirs];
}

/** Short human-readable description of a tool call, for dialogs and reasons. */
export function describe(call: ToolCall): string {
	const { label, main } = describeParts(call);
	return `${label}${main}`;
}

export function parseMode(value: unknown): ModeName | undefined {
	if (value === "accept-edits") return "auto"; // renamed; migrate old sessions
	return typeof value === "string" && Object.hasOwn(MODES, value) ? (value as ModeName) : undefined;
}

/**
 * Who a call is judged and asked as. The session's own calls, and the calls of
 * an in-process child (which runs this code in its own instance, its asks
 * relayed to the parent's UI), use selfSubject(). A background child runs in
 * another process: its asks arrive in the parent as requests (ask-server.ts)
 * and are judged by remoteSubject(), the same as an in-process child with a
 * relay would be, but with the parent's grants and UI. Decisions, dialog,
 * grants and telemetry are one code path for all three; the subject says
 * what differs.
 */
export interface AskSubject {
	/** The mode the call is judged in. */
	readonly mode: ModeName;
	/** A subagent child's call: no switch to auto, no exact-command grant, "subagent" in the title. */
	readonly child: boolean;
	/** Where the call runs: the cwd checks, project rules, previews and project saves use it. */
	readonly cwd: string;
	/** The scratch dir the call may write, if the subject has one. */
	readonly scratchDir: string | undefined;
	readonly planFile: string | undefined;
	/** The parent's UI relay, for an in-process child: its grants are also written through to the parent. */
	readonly relay: UiRelay | undefined;
	/** The dialog surface; undefined = nobody to ask (the ask is denied). */
	readonly ui: AskUI | undefined;
	/** Closes the dialog when aborted. */
	readonly signal: AbortSignal | undefined;
	/** Set for a background child's request: answered in this session, grants go straight to it, and "No" never stops the parent's run. */
	readonly remote: { readonly label: string; readonly receivedAt: number } | undefined;
}

/** The dialog surface a permission ask uses: this session's own UI, or the parent's via the relay. */
export interface AskUI {
	/** `recheck` runs once the dialog lock is reached: true when the call is now allowed, and the dialog is skipped (see permissionDialog). */
	dialog(
		title: DialogTitle,
		preview: Preview | undefined,
		options: string[],
		escLabel: string,
		recheck?: () => boolean,
	): Promise<string | undefined>;
	input(title: string): Promise<string | undefined>;
	notify(message: string, type: "info" | "warning" | "error"): void;
}
