/** The rulebook's mutable state. The object is created in index.ts, never in a helper module. */

import type { FireCause } from "./rulebook.ts";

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
