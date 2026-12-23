import type { PathContext } from "../bash/scan.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";

export type Action = "allow" | "ask" | "deny";

export type Matcher =
	| "readOnlyBash"
	| "unapprovedBash"
	| "rememberedBash"
	| "rememberedVerbatim"
	| "projectAllowBash"
	| "readOnlyTool"
	| "sessionEdits"
	| "scratchFile"
	| "projectAsk"
	| "projectDeny"
	/** `Tool(...)` / `Mcp(...)` deny and ask rules of the project file (tool-grants.ts); every mode. */
	| "projectAskTool"
	| "projectDenyTool"
	/** A tool grant: the call's key is a session grant, a parent's grant or a project allow rule (default mode only). */
	| "toolGrant"
	| "dangerousBash"
	| "privilegedBash"
	| "bridgeInactive"
	| "childSession"
	| "subagentArtifact"
	| "secretBash"
	| "planFile"
	| "protectedPath"
	| "outsideCwd"
	| "outsideCwdRead"
	| "outsideCwdBashWrite"
	| "outsideCwdDestructive"
	| "outsideCwdRun"
	| "secretSearch"
	| "secretUpload"
	| "secretFile"
	/** Never matched by a mode rule: the gate's decision for the shell commands or the output write a `subagent_launch` call carries (see `launchNestedCalls`). */
	| "launchNested"
	/** Never matched by a mode rule: the gate's decision, in agentic mode, for a command too large to check (oversize.ts). */
	| "oversize"
	/** Never matched by a mode rule: the gate's decision for a child launched outside its parent's project (child-cwd.ts). */
	| "childCwdLocked"
	/** Never matched by a mode rule: the gate's decision for a launch whose child would be locked by its directory (SUB-9). */
	| "launchCwd";

export interface Rule {
	/** Tool names this rule applies to, or `["*"]` for any tool. */
	tools: string[];
	/** Extra condition on the call input; omitted = every call of the tools. */
	match?: Matcher;
	action: Action;
}

export interface ModeRules {
	fallback: Action;
	rules: Rule[];
}

export interface EvalContext extends PathContext {
	/** Where calls that are still running may be writing (undefined: anywhere); analyzed python that loads from there asks. */
	busyDirs?: readonly (string | undefined)[];
	/** Prefixes remembered via "Yes, and always allow <command>". */
	remembered: readonly (readonly string[])[];
	/** Exact commands remembered for the session ("Allow a different command pattern…"). */
	rememberedExact?: readonly (readonly string[])[];
	/** Whole commands remembered for the session ("don't ask again for this exact command"), as verbatimKey. */
	rememberedVerbatim?: readonly string[];
	/** Names of other packages' tools that only read (config.ts); allowed like read-only MCP tools. */
	readOnlyTools?: ReadonlySet<string>;
	/** The user allowed reads outside the cwd for the session. */
	outsideReadsAllowed?: boolean;
	/** Calls whose secret ask was answered for the session (`secretCallKey`). */
	secretCalls?: readonly string[];
	/** The user allowed all edits for this pi session (default mode only lists the matcher). */
	sessionEdits?: boolean;
	/** User rules from `.pi/settings.local.json` (allow: trusted rules only). */
	project?: ProjectPermissions;
	/** Allow patterns of the running workflow command (`allowed-tools` frontmatter); same coverage as project allow rules. */
	commandGrants?: { prefixes: readonly (readonly string[])[]; exact: readonly (readonly string[])[] };
	/** Annotations a tool declares (MCP hints), by tool name; undefined = none known. */
	annotationsOf?: (toolName: string) => ToolHints | undefined;
	/** Subagent children will load this extension (the pi-subagents bridge is registered, or this is itself a child). */
	subagentBridge?: boolean;
	/** This session is a pi-subagents child. */
	child?: boolean;
	/** Tool grant keys (`Tool(x)`, `Mcp(server/tool)`) approved for this session, its parent's included. */
	toolGrants?: readonly string[];
	/** The session grant "allow loops over globs": the expander may unroll a loop over a glob (absent = never). */
	loopGlobs?: boolean;
	/** The session grant "allow python `while` loops": the python analyzer accepts a `while` statement (absent = never). */
	pythonWhile?: boolean;
}

/** The subset of tool annotations the rules read. */
export interface ToolHints {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
}

export interface Decision {
	action: Action;
	/** The rule that decided, or undefined for the fallback. */
	rule?: Rule;
	/** What the call will run, when a rule about a nested call decided (`launchNested`): one line for the user. */
	detail?: string;
}

/** How strict an action is: the strictest matching rule decides a call. */
export const SEVERITY: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };
