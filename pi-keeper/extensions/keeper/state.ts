import type { FireCause } from "../rulebook.ts";
/** The mutable state of the extension. The objects are created in index.ts, never in a helper module. */

import type { CommandRewriter } from "../rtk-rewrite.ts";
import type { ThinkingLevelName } from "../thinking.ts";
import type { ToolHints } from "../rules/types.ts";
import type { KeeperConfig } from "../config.ts";
import type { ProjectState } from "./shared.ts";
import type { ModeName } from "../modes/table.ts";
import type { ParsedRule } from "../project-rules/parse.ts";
import type { SessionGrants } from "../session-grant-store.ts";
import type { BridgeRegistration } from "../subagents-bridge.ts";
import type { AskServer } from "../ask-server.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Shared by every session of the process: lives at module level in index.ts. */
export interface CrossSessionState {
	/**
	 * Trusted rtk rewriter for approved bash commands, probed once at load.
	 * Null when rtk is unavailable — approved commands then run unrewritten.
	 */
	rewriter: CommandRewriter | null;
	/**
	 * The system prompt of the current run, captured in `before_agent_start` (a
	 * run can rebuild it). Its `<available_skills>` block names the skill files
	 * the model was told to read, so those directories are readable
	 * (`skillDirsFromPrompt`, `bash/outside-reads.ts`). Undefined outside a run: a read then
	 * falls back to `ctx.getSystemPrompt()` once.
	 */
	runSystemPrompt: string | undefined;
	/** The parsed skill directories, cached by the prompt text they came from. */
	runSkillDirs: { prompt: string; dirs: string[] } | undefined;
	/**
	 * This session's thinking level, as published to children
	 * (`subagent-thinking: follow` runs a child at the higher of its own level
	 * and this one). Undefined until a level is known.
	 */
	parentThinking: ThinkingLevelName | undefined;
}

/** Memoized lines and checks about where a session or its child runs. */
export interface LaneState {
	/** Child only: why its cwd is refused (then it is locked down), memoized by cwd and anchor. */
	cwdCheck: { key: string; problem: string | undefined } | undefined;
	/** The child lane line, memoized: a child's mode, relay and tools are fixed for its session. */
	line: { key: string; line: string } | undefined;
	/** The one-sentence parent hint about the children this session can launch, memoized the same way. */
	hint: { key: string; line: string } | undefined;
	/** Realpaths of request cwds (realCwdOf). */
	readonly realCwds: Map<string, string>;
}

/** pi-keeper.json and what was read about the session's tools. */
export interface SettingsState {
	/** Tool annotations by name; refilled on a miss and on session/MCP changes. */
	hintsCache: Map<string, ToolHints | undefined>;
	/** `<agent dir>/pi-keeper.json`, re-read on session_start (defaults when absent). */
	config: KeeperConfig;
	/** Once per session: the id of the session the pi-cc-extensions dialog was offered in. */
	ccPromptSession: string | undefined;
}

/** The rulebook files the user reviewed and the rules that fired. */
export interface RulebookState {
	/** Rules fired this session, by name: the session entries are the truth, this is the fast copy (the rulebook itself is read once per turn and per prompt, see syncRulebook). */
	fired: Set<string>;
	/** Rules whose correction is still in the model's context (RB-2): these do not fire again. A compaction that drops a correction re-arms its rule. */
	inContext: Set<string>;
	/** `unless-ran` rules fired in this run (RB-3): at most one fire per run. Reset by a user prompt. */
	runFired: Set<string>;
	/** Fires of this run waiting for their outcome (RB-6): settled at `agent_settled`. */
	pending: Array<{
		rule: string;
		kind: "user" | "project";
		unlessRan?: RegExp;
		ranAt: number;
		turnsAfter: number;
		by: FireCause;
		/** Matches the outcome to the fire in the statistics (RB-22). */
		id: string;
	}>;
	/** Project rule files the user loaded or ignored this session (one key for the set), and whose problems were shown. */
	reviewKey: string | undefined;
	ignoredKey: string | undefined;
	warnedKey: string | undefined;
	/** The judge problems last shown (RB-15), so they are shown once per change. */
	judgeWarnedKey: string | undefined;
	/** Rulebook files the user loaded this session, by path → content hash: their trust when the store cannot be written. */
	readonly approved: Map<string, string>;
	/** Fires in this run that asked for a continuation (bounded by RULES_PER_RUN_CAP). */
	runFires: number;
}

/** The project rules as last read, and what the user decided about them. */
export interface ProjectRulesState {
	/** Project rules, re-read when the file changes (also mid-run). */
	state: ProjectState | undefined;
	/** Rules files (file + hash) the user loaded or ignored this session, and whose warnings were shown. */
	approvedKey: string | undefined;
	ignoredKey: string | undefined;
	warnedKey: string | undefined;
}

/** The mode of the session, its plan file and how the mode is shown. */
export interface ModeState {
	current: ModeName;
	planFilePath: string | undefined;
	/** Last state written to the session, to append only on change. */
	persisted: string | undefined;
	/** The note of the switch that produced the current mode ("" when it needs none). */
	note: string;
	flashTimer: ReturnType<typeof setTimeout> | undefined;
	/** Set by syncWorkingMessage, so it undoes only its own text. pi shows the row only while streaming, so it stays set between runs. */
	workingMessageSet: boolean;
}

/** Calls that are running or have run. */
export interface CallsState {
	/** Why a bash call ran without a dialog, by toolCallId, for the tool-row badge. */
	readonly callNotes: Map<string, string>;
	/** Temp entries a call was about to create, by call id, until it has run. */
	readonly creating: Map<string, readonly string[]>;
	/** Calls that may still be running: where each may write (undefined: anywhere), and the directories its analyzed python loads from. */
	readonly running: Map<string, { writes: readonly (string | undefined)[]; modules: readonly string[] }>;
}

export interface RunState {
	/** Set by No: later asks in the same run are rejected without a dialog. */
	rejectedThisRun: boolean;
	/** `allowed-tools` grants of the workflow command (prompt template or skill) now running; cleared at agent_end and on the next user input. */
	commandGrant: { name: string; rules: ParsedRule[] } | undefined;
}
export interface GrantedState {
	/** This session's command, read and fetch grants; see session-grant-store.ts. */
	readonly grants: SessionGrants;
	/** "Yes, allow all edits this session" (default mode): reset on session_start, like the grants. */
	edits: boolean;
}

/** Parent only: the grants published for background children. */
export interface PublicationState {
	/** The session whose grants are published, and (`published`) what was last written. */
	sessionId: string | undefined;
	published: string | undefined;
	/** This session's cwd, shared with children as their anchor (child-cwd.ts). */
	cwd: string | undefined;
}
export interface ScratchState {
	/** This session's scratch dir, created on first need and re-checked on every use (a dir that fails the claim checks is replaced); kept after exit, and a continuation restores it from the session record. */
	dir: string | undefined;
	/** The dir a `pi-keeper-scratch` entry on the current branch already names, so it is appended once. */
	recorded: string | undefined;
	/** The current session's id, stamped into the record so a fork (new id, inherited branch) never reuses the dir. */
	sessionId: string | undefined;
}

/** The channels to subagents and to the parent. */
export interface AsksState {
	/** Parent only: the registration that makes subagent children load this extension. */
	bridge: BridgeRegistration | undefined;
	/** Parent only: the UI relay published for in-process subagent children. */
	relayReg: { dispose(): void } | undefined;
	/** Parent only: answers the asks of background subagent children (ask-server.ts), and the context its callbacks use (rebound like the relay's). */
	server: AskServer | undefined;
	ctx: ExtensionContext | undefined;
	/** Child only: its asks go to the parent's mailbox (relay-less, background asks on, a live parent snapshot). Frozen at session_start with the lane line. */
	parentAsks: boolean;
}

export interface DialogsState {
	/** Serializes permission dialogs (parallel tool calls). */
	queue: Promise<unknown>;
}
