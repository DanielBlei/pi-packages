/** Reading the rulebook, and the review of rules the user has not approved. */

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { findProjectRoot } from "../project-rules/files.ts";
import { reviewPages } from "./review-pages.ts";
import { trustedHash, recordTrust } from "../project-rules/trust.ts";
import { type LoadedRulebook, loadRulebook } from "../rulebook/rulebook.ts";
import { judgeWarnings } from "../rulebook/verdict.ts";
import { countWork } from "../perf.ts";
import { guardedSelect } from "../dialog.ts";
import { withDialogLock } from "../dialog-lock.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { LOAD_RULES, IGNORE_RULES } from "./shared.ts";
import { attention } from "./pure.ts";
import type { RulebookState } from "../rulebook/state.ts";

export interface RulebookReviewDeps {
	/** The rules do not run here (rulebook-owner.ts, or a child). */
	off: () => boolean;
	rulebookState: Pick<RulebookState, "approved" | "warnedKey" | "reviewKey" | "ignoredKey" | "judgeWarnedKey">;
	/** The judge model settings, read when the rules are checked (RB-15, RB-17). */
	judgeModel: () => string | undefined;
	ruleJudgeModels: () => Readonly<Record<string, string>>;
	whileWaiting: <T>(ctx: ExtensionContext, run: () => Promise<T>) => Promise<T>;
}

export function createRulebookReview({ off, rulebookState, whileWaiting, judgeModel, ruleJudgeModels }: RulebookReviewDeps) {
	/**
	 * The rulebook for this session: two directory listings and one read per rule
	 * file, so it is cheap enough to run per turn. Never opens a dialog, so it is
	 * safe inside a turn boundary. A project rule file that has not been reviewed
	 * yet is simply left out of `rules` (and reported in `untrusted`).
	 */
	function syncRulebook(ctx: { cwd: string }): LoadedRulebook {
		countWork("rulebookSync");
		const agentDir = getAgentDir();
		const trust = (file: string): string | undefined => {
			const approved = rulebookState.approved.get(file);
			if (approved !== undefined) return approved;
			try {
				return trustedHash(agentDir, file);
			} catch {
				return undefined;
			}
		};
		return loadRulebook({ cwd: ctx.cwd, agentDir, trustedHash: trust });
	}

	/** Warn about rule files we had to skip; one review for every unreviewed project rule file. */
	async function reviewRules(ctx: ExtensionContext): Promise<void> {
		if (off()) return;
		const book = syncRulebook(ctx);
		const key = book.untrusted.map((entry) => `${entry.file}:${entry.hash}`).join("|");
		const warned = `${key}#${book.problems.map((p) => `${p.file}:${p.problem}`).join("|")}`;
		if (ctx.hasUI && book.problems.length > 0 && rulebookState.warnedKey !== warned) {
			rulebookState.warnedKey = warned;
			const lines = book.problems.map((p) => `${basename(p.file)}: ${p.problem}`);
			ctx.ui.notify(sanitizeForTerminal(`pi-keeper: skipped in the rulebook:\n${lines.join("\n")}`), "warning");
		}
		// RB-15: a judge that cannot work is a warning, once per distinct set of problems; the rules still load
		const judge = judgeWarnings(book.rules, ctx, judgeModel(), ruleJudgeModels());
		const judgeKey = judge.join("|");
		if (ctx.hasUI && judge.length > 0 && rulebookState.judgeWarnedKey !== judgeKey) {
			rulebookState.judgeWarnedKey = judgeKey;
			ctx.ui.notify(sanitizeForTerminal(`pi-keeper: rulebook judge:\n${judge.join("\n")}`), "warning");
		}
		if (book.untrusted.length === 0 || rulebookState.reviewKey === key || rulebookState.ignoredKey === key || !ctx.hasUI) return;
		attention(ctx, "pi: rules need review");
		const what = book.untrusted.length === 1 ? "a rulebook rule" : `${book.untrusted.length} rulebook rules`;
		const choice = await whileWaiting(ctx, () =>
			withDialogLock(
				ctx,
				async () => {
					const pages = reviewPages(book.untrusted, findProjectRoot(ctx.cwd));
					for (const [at, page] of pages.entries()) {
						const last = at === pages.length - 1;
						const next = `Next page (${at + 2} of ${pages.length})`;
						// in the heading, not a scrolled list: a page is read whole before it can be approved
						const picked = await guardedSelect(
							ctx,
							`Load ${what} from this project?${pages.length > 1 ? ` Page ${at + 1} of ${pages.length}` : ""}\n(A project file can change how the model works. Nothing here was written by pi-keeper, or it changed since you last said yes.)\n\n${page}`,
							[last ? LOAD_RULES : next, IGNORE_RULES],
							"ignore for this session",
						);
						if (last || picked !== next) return picked;
					}
					return undefined;
				},
				ctx.signal,
			),
		);
		if (choice === LOAD_RULES) {
			let failure: string | undefined;
			for (const entry of book.untrusted) {
				rulebookState.approved.set(entry.file, entry.hash);
				try {
					recordTrust(getAgentDir(), entry.file, entry.hash);
				} catch (error) {
					// approved for this session only
					failure ??= (error as Error).message;
				}
			}
			if (failure !== undefined) ctx.ui.notify(sanitizeForTerminal(failure), "warning");
			rulebookState.reviewKey = key;
			ctx.ui.notify(
				`Loaded ${book.untrusted.length === 1 ? "1 rulebook rule" : `${book.untrusted.length} rulebook rules`} from this project`,
				"info",
			);
		} else {
			rulebookState.ignoredKey = key;
		}
	}

	return { syncRulebook, reviewRules };
}
