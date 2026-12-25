/** The mutable state of one session. */

import { type RulebookConfig, parseConfig } from "./config.ts";
import { TypedText } from "./asked.ts";
import { type FireCause, firedFromBranch, firedInContext, type RuleMatch } from "./rulebook.ts";

/** What the rules that fired did, and what the user reviewed. */
export interface Session {
	/** Rules fired this session, by name: the session entries are the truth, this is the fast copy. */
	fired: Set<string>;
	/** Rules whose correction is still in the model's context (RB-2): these do not fire again. A compaction that drops a correction re-arms its rule. */
	inContext: Set<string>;
	/** `unless-ran` rules fired in this run (RB-3): at most one fire per run. Reset by a user prompt. */
	runFired: Set<string>;
	/** Rules that blocked a command in this run (its first block is the fire) and in this turn (RB-37, RB-40). */
	runBlocked: Set<string>;
	turnBlocked: Set<string>;
	/** Commands of this turn that ran and broke a rule: corrected when the turn ends (RB-38). */
	due: RuleMatch[];
	/** Calls of this turn that edit and have not finished, by id (RB-37). */
	editing: Set<string>;
	/** Fires of this run waiting for their outcome (RB-6): settled at `agent_settled`. */
	pending: Array<{
		rule: string;
		kind: "user" | "project";
		unlessRan?: RegExp;
		ranAt: number;
		turnsAfter: number;
		/** The model withdrew the claim after this fire (RB-42). */
		takenBack?: boolean;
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
	/** The settings, read at every session start. */
	config: RulebookConfig;
	/** Aborts at shutdown, so a dialog of this session that is still in line never opens. */
	readonly closed: AbortController;
	/** What the user typed and pi has not delivered yet (RB-32). */
	readonly typed: TypedText;
	/** Fires in this run that asked for a continuation (bounded by RULES_PER_RUN_CAP). */
	runFires: number;
}

export const createSession = (): Session => ({
	fired: new Set(),
	inContext: new Set(),
	runFired: new Set(),
	runBlocked: new Set(),
	turnBlocked: new Set(),
	due: [],
	editing: new Set(),
	pending: [],
	reviewKey: undefined,
	ignoredKey: undefined,
	warnedKey: undefined,
	judgeWarnedKey: undefined,
	approved: new Map(),
	config: parseConfig("{}"),
	closed: new AbortController(),
	typed: new TypedText(),
	runFires: 0,
});

/** Start over from what the branch records: a resume or a fork must not repeat a correction. */
export function restoreSession(session: Session, branch: Parameters<typeof firedInContext>[0]): void {
	session.fired = firedFromBranch(branch);
	session.inContext = firedInContext(branch);
	session.runFired.clear();
	session.runBlocked.clear();
	session.turnBlocked.clear();
	session.due = [];
	session.editing.clear();
	session.pending = [];
	session.runFires = 0;
	session.reviewKey = undefined;
	session.ignoredKey = undefined;
	session.warnedKey = undefined;
	session.judgeWarnedKey = undefined;
	session.approved.clear();
	session.typed.clear();
}
