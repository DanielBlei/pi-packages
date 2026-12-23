/** Reads the rules, and asks once about project rules the user has not reviewed (docs/adr/0004-trust.md). */

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { withDialogLock } from "./dialog-lock.ts";
import { type LoadedRulebook, loadRulebook } from "./rulebook.ts";
import type { Session } from "./session.ts";
import { ringForReview, sanitizeForTerminal } from "./terminal.ts";
import { recordTrust, trustedHash } from "./trust.ts";
import { judgeWarnings } from "./verdict.ts";

export const LOAD_RULES = "Load them";
export const IGNORE_RULES = "Ignore for this session";

export function createReview(session: Session) {
	/**
	 * The rules as they are now: four directory listings and one read per rule
	 * file, so it is cheap enough to run per turn. Never opens a dialog, so it is
	 * safe inside a turn boundary. A project rule file that has not been reviewed
	 * yet is simply left out of `rules` (and reported in `untrusted`).
	 */
	function readRules(ctx: { cwd: string }): LoadedRulebook {
		const agentDir = getAgentDir();
		return loadRulebook({ cwd: ctx.cwd, agentDir, trustedHash: (file) => session.approved.get(file) ?? trustedHash(agentDir, file) });
	}

	/** Warn about rule files we had to skip; one review for every unreviewed project rule file. */
	async function reviewRules(ctx: ExtensionContext): Promise<void> {
		const book = readRules(ctx);
		const key = book.untrusted.map((entry) => `${entry.file}:${entry.hash}`).join("|");
		const warned = `${key}#${book.problems.map((p) => `${p.file}:${p.problem}`).join("|")}`;
		if (ctx.hasUI && book.problems.length > 0 && session.warnedKey !== warned) {
			session.warnedKey = warned;
			const lines = book.problems.map((p) => `${basename(p.file)}: ${p.problem}`);
			ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: skipped:\n${lines.join("\n")}`), "warning");
		}
		// RB-15: a judge that cannot work is a warning, once per distinct set of problems; the rules still load
		const judge = judgeWarnings(book.rules, ctx, session.config.judgeModel, session.config.ruleJudgeModels);
		const judgeKey = judge.join("|");
		if (ctx.hasUI && judge.length > 0 && session.judgeWarnedKey !== judgeKey) {
			session.judgeWarnedKey = judgeKey;
			ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: judge:\n${judge.join("\n")}`), "warning");
		}
		if (book.untrusted.length === 0 || session.reviewKey === key || session.ignoredKey === key || !ctx.hasUI) return;
		const shown = book.untrusted.slice(0, 8).map((entry) => `  ${basename(entry.file)}`);
		if (book.untrusted.length > shown.length) shown.push(`  …and ${book.untrusted.length - shown.length} more`);
		ringForReview(ctx);
		const signal = ctx.signal === undefined ? session.closed.signal : AbortSignal.any([ctx.signal, session.closed.signal]);
		const what = book.untrusted.length === 1 ? "a rulebook rule" : `${book.untrusted.length} rulebook rules`;
		const choice = await withDialogLock(
			() =>
				ctx.ui.select(
					sanitizeForTerminal(
						`Load ${what} from this project?\n(A project file can change how the model works. pi-rulebook did not write it, or it changed since you last said yes.)\n\n${shown.join("\n")}`,
					),
					[LOAD_RULES, IGNORE_RULES],
					{ signal },
				),
			signal,
		);
		if (choice === LOAD_RULES) {
			let failure: string | undefined;
			for (const entry of book.untrusted) {
				session.approved.set(entry.file, entry.hash);
				try {
					recordTrust(getAgentDir(), entry.file, entry.hash);
				} catch (error) {
					// approved for this session only
					failure ??= (error as Error).message;
				}
			}
			if (failure !== undefined) ctx.ui.notify(sanitizeForTerminal(failure), "warning");
			session.reviewKey = key;
			ctx.ui.notify(
				`Loaded ${book.untrusted.length === 1 ? "1 rulebook rule" : `${book.untrusted.length} rulebook rules`} from this project`,
				"info",
			);
		} else {
			session.ignoredKey = key;
		}
	}

	return { readRules, reviewRules };
}
