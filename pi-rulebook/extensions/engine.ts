/**
 * What happens at each turn (docs/adr/0002-rules-and-evidence.md): match the finished answer, look for evidence, ask
 * the judge when the rule names it, send the correction, and record what followed.
 */

import { getAgentDir, type ExtensionContext, type SessionBoundaryDraft, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	findRuleMatches,
	quoteSentence,
	RULE_MESSAGE,
	correctionText,
	ruleKey,
	type RuleFireRecord,
	RULE_FIRED_ENTRY,
	RULE_OUTCOME_ENTRY,
	RULE_JUDGED_ENTRY,
	type LoadedRulebook,
	type RulebookRule,
	type RuleOutcome,
	type FireCause,
	RULES_PER_RUN_CAP,
	markSlow,
	firedFromBranch,
	firedInContext,
} from "./rulebook.ts";
import type { Session } from "./session.ts";
import { ASKED_ENTRY, capped, requestStands } from "./asked.ts";
import { withDeadline } from "./deadline.ts";
import { recordRuleActed, recordRuleFire } from "./fires.ts";
import { updateRuleStats } from "./stats.ts";
import { RAN_ENTRY, evidenceRecords, provesClaim, ranFromBranch, ranRecord } from "./evidence.ts";
import { JUDGE_OUTPUT_CHARS, judgeModelFor, verdictEvidence } from "./verdict.ts";

export interface EngineDeps {
	pi: ExtensionAPI;
	/** Whether this session's rules are ours to run (docs/adr/0003-beside-pi-keeper.md). */
	runs: (ctx: ExtensionContext) => boolean;
	session: Session;
	readRules: (ctx: { cwd: string }) => LoadedRulebook;
}

type RuleBranch = Parameters<typeof firedInContext>[0];
export const branchOf = (ctx: ExtensionContext): RuleBranch => ctx.sessionManager.getBranch() as unknown as RuleBranch;

/** The text blocks of a message's content. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block: { type?: unknown; text?: unknown } | null) =>
			block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
		)
		.join("\n");
}

/** Text of the assistant's final answer, or "" when it is not one. */
function assistantText(message: unknown): string {
	const { role, content } = message as { role?: unknown; content?: unknown };
	return role === "assistant" && Array.isArray(content) ? contentText(content).trim() : "";
}

export function registerEngine({ pi, runs, session, readRules }: EngineDeps): void {
	// RB-3: a run is one user prompt. A turn that an extension triggers continues it, so it resets nothing.
	const newRun = (): void => {
		session.runFires = 0;
		session.runFired.clear();
	};
	pi.on("before_agent_start", (event) => {
		if ((event as { messageType?: string }).messageType !== "custom") newRun();
	});
	// a prompt that waited while the agent was busy joins the run without the event above
	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "user") return;
		newRun();
		const typed = session.typed.delivered(contentText(event.message.content));
		// RB-32: kept only while a rule reads it
		if (typed === undefined || !runs(ctx) || !readRules(ctx).rules.some((rule) => rule.unlessAsked !== undefined)) return;
		pi.appendEntry(ASKED_ENTRY, { text: capped(typed) });
	});
	pi.on("input", (event) => {
		session.typed.input(event);
		return undefined;
	});

	/** RB-33: the user asked for what this rule is about. A pattern that meets the deadline leaves the rule out, as in RB-29. */
	const excused = (rule: RulebookRule, ctx: ExtensionContext): boolean => {
		const { unlessAsked } = rule;
		if (unlessAsked === undefined) return false;
		const stands = withDeadline(() => requestStands(branchOf(ctx), unlessAsked));
		if ("late" in stands) markSlow(rule);
		return "late" in stands || stands.value;
	};

	// RB-2: a compaction that drops a correction re-arms its rule
	pi.on("session_compact", (_event, ctx) => {
		session.inContext = firedInContext(branchOf(ctx));
	});

	// `turn_end` carries the finished answer and lets us append the hidden correction and the fired record atomically;
	// nothing is interrupted (warn only). It terminates: a rule fires once per session, so it asks for at most one
	// continuation, and none when the turn had tool results (the run goes on anyway) or past RULES_PER_RUN_CAP.
	pi.on("turn_end", async (event, ctx) => {
		if (!runs(ctx)) return;
		for (const fire of session.pending) fire.turnsAfter++;
		if (event.outcome !== "completed") return;
		const text = assistantText(event.message);
		if (text === "") return;
		const book = readRules(ctx);
		// a plain rule waits while its correction is in context (RB-2), an unless-ran rule fires once per run (RB-3),
		// a refire rule has no state at all (RB-13)
		const blocked = new Set(
			book.rules
				.filter((rule) => !rule.refire && (rule.unlessRan === undefined ? session.inContext : session.runFired).has(ruleKey(rule)))
				.map(ruleKey),
		);
		const matched = findRuleMatches(book.rules, text, blocked);
		if (matched.length === 0) return;
		const ran = ranFromBranch(branchOf(ctx));
		// the regex decided there is a claim; code decides whether there is evidence; the judge, only for a rule
		// that names it, only checks that evidence (RB-8). No verdict fires: doubt is never silent.
		// one lookup per distinct rule file and turn: a rule may have its own model (RB-17)
		const models = new Map<string, ReturnType<typeof judgeModelFor>>();
		const model = (rule: RulebookRule) => {
			if (!models.has(rule.file)) models.set(rule.file, judgeModelFor(ctx, rule.file, session.config));
			return models.get(rule.file);
		};
		const fired: Array<{ rule: RulebookRule; sentence: string; by: FireCause }> = [];
		// RB-14: every judge call is logged, a yes that keeps the rule quiet included
		const judged: SessionBoundaryDraft[] = [];
		// RB-22: one write of the statistics per turn end
		const stats: Parameters<typeof updateRuleStats>[2][number][] = [];
		const judgeAnswers = new Map<string, string>();
		for (const { rule, sentence } of matched) {
			if (excused(rule, ctx)) continue;
			let by: FireCause = "regex";
			const proofs = rule.unlessRan === undefined ? [] : evidenceRecords(ran, rule.unlessRan);
			if (proofs.length > 0) {
				if (rule.judge !== "evidence") continue;
				const result = await verdictEvidence(ctx, model(rule), {
					rule: rule.intent === undefined ? rule.description : `${rule.description} ${rule.intent}`,
					claim: sentence,
					proofs: proofs.map((proof) => ({ command: proof.command ?? "", output: proof.output ?? "(not recorded)" })),
				});
				judged.push({
					type: "custom",
					customType: RULE_JUDGED_ENTRY,
					data: { rule: ruleKey(rule), kind: rule.kind, model: result.model, answer: result.answer, ms: result.ms, proofs: proofs.length },
				});
				stats.push({ kind: rule.kind, name: ruleKey(rule), update: { type: "judged", answer: result.answer, ms: result.ms } });
				judgeAnswers.set(ruleKey(rule), result.answer);
				if (result.verdict === true) continue;
				by = result.verdict === false ? "judge" : "no verdict";
			}
			fired.push({ rule, sentence, by });
		}
		if (fired.length === 0) {
			updateRuleStats(getAgentDir(), ctx.cwd, stats);
			return judged.length === 0 ? undefined : { entries: [...event.entries, ...judged] };
		}
		const at = new Date().toISOString();
		const sessionModel = ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`;
		const entries: SessionBoundaryDraft[] = [
			...event.entries,
			{
				type: "custom_message",
				customType: RULE_MESSAGE,
				content: correctionText(fired),
				display: false,
				details: { rules: fired.map(({ rule }) => ruleKey(rule)) },
			},
			...judged,
		];
		for (const { rule, sentence, by } of fired) {
			// marking before the return keeps a retry of this turn from firing it twice
			session.fired.add(ruleKey(rule));
			session.inContext.add(ruleKey(rule));
			if (rule.unlessRan !== undefined) session.runFired.add(ruleKey(rule));
			session.pending.push({
				rule: ruleKey(rule),
				kind: rule.kind,
				...(rule.unlessRan === undefined ? {} : { unlessRan: rule.unlessRan }),
				ranAt: ran.length,
				turnsAfter: 0,
				by,
				id: `${at}#${ruleKey(rule)}`,
			});
			const judge = judgeAnswers.get(ruleKey(rule));
			stats.push({
				kind: rule.kind,
				name: ruleKey(rule),
				update: {
					type: "fire",
					fire: {
						id: `${at}#${ruleKey(rule)}`,
						at,
						sentence: quoteSentence(sentence),
						by,
						...(sessionModel === undefined ? {} : { model: sessionModel }),
						...(judge === undefined ? {} : { judge }),
					},
				},
			});
			recordRuleFire(getAgentDir(), ctx.cwd, rule.kind, ruleKey(rule)); // the lifetime count; a failed save never fails the fire
			const data: RuleFireRecord = {
				rule: ruleKey(rule),
				kind: rule.kind,
				description: rule.description,
				at,
				sentence: quoteSentence(sentence),
				by,
				...(sessionModel === undefined ? {} : { model: sessionModel }),
			};
			entries.push({ type: "custom", customType: RULE_FIRED_ENTRY, data });
		}
		updateRuleStats(getAgentDir(), ctx.cwd, stats);
		const cont = event.toolResults.length === 0 && session.runFires < RULES_PER_RUN_CAP;
		if (cont) session.runFires++;
		// pi keeps the last defined value: an explicit false would cancel another extension's continuation
		return cont ? { entries, continue: true } : { entries };
	});

	// RB-3 to RB-5: what ran, for `unless-ran` rules. Recorded in the session, so evidence survives a resume;
	// a nested call (codemode) has its own tool_result.
	pi.on("tool_result", (event, ctx) => {
		if (!runs(ctx)) return undefined;
		let record = ranRecord(event.toolName, event.input, event.isError);
		if (record === undefined) return undefined;
		// keep the output's end only for a command a rule's act judge may read (RB-8); everything else stays small.
		// A cut command proves nothing (RB-4), so its output is not kept either
		const command = record.command;
		if (command !== undefined && record.ok && record.cut !== true) {
			const judged = readRules(ctx).rules.some(
				(rule) => rule.unlessRan !== undefined && rule.judge === "evidence" && provesClaim(command, rule.unlessRan),
			);
			if (judged) {
				const output = event.content
					.flatMap((block) => (block.type === "text" ? [block.text] : []))
					.join("\n")
					.slice(-JUDGE_OUTPUT_CHARS);
				record = { ...record, output };
			}
		}
		pi.appendEntry(RAN_ENTRY, record);
		return undefined;
	});

	// RB-6: one outcome per fire, once the run is over (after any retry, compaction or queued continuation)
	pi.on("agent_settled", (event, ctx) => {
		session.typed.clear();
		if (session.pending.length === 0 || !runs(ctx)) return;
		const pending = session.pending.splice(0);
		const ran = ranFromBranch(branchOf(ctx));
		const stats: Parameters<typeof updateRuleStats>[2][number][] = [];
		for (const fire of pending) {
			const acted =
				fire.unlessRan !== undefined &&
				ran
					.slice(fire.ranAt)
					// a cut command proves nothing: what was cut off could hide a `|| true` (RB-4)
					.some(
						(record) =>
							record.ok && record.command !== undefined && record.cut !== true && provesClaim(record.command, fire.unlessRan as RegExp),
					);
			const outcome: RuleOutcome = event.aborted
				? "aborted"
				: acted
					? "acted"
					: fire.turnsAfter === 0
						? "no chance"
						: fire.unlessRan === undefined
							? "replied"
							: "no action";
			// the fire's id, so the report can match the outcome to its fire (RB-22)
			pi.appendEntry(RULE_OUTCOME_ENTRY, { rule: fire.rule, kind: fire.kind, outcome, by: fire.by, id: fire.id });
			if (outcome === "acted") recordRuleActed(getAgentDir(), ctx.cwd, fire.kind, fire.rule);
			stats.push({ kind: fire.kind, name: fire.rule, update: { type: "outcome", id: fire.id, outcome } });
		}
		updateRuleStats(getAgentDir(), ctx.cwd, stats);
	});

	// the records of the branch we switched to, not the one we left
	pi.on("session_tree", (_event, ctx) => {
		session.fired = firedFromBranch(branchOf(ctx));
		session.inContext = firedInContext(branchOf(ctx));
	});
}
