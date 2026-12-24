/**
 * The rulebook's event handlers: the fire path the model's answers and tool
 * calls take. Registered by `registerRulebookEvents` between the probe and the
 * keeper's session events (index.ts), so a fired correction or a ran record
 * keeps its position relative to the permission layer.
 *
 * This module imports nothing from `extensions/keeper/`; the keeper injects
 * `syncRulebook` and the `config` getter (the config object is reassigned on
 * every reload, so it is read per call).
 */

import type { ExtensionContext, SessionBoundaryDraft, ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
	type RulebookRule,
	type RuleOutcome,
	type FireCause,
	RULES_PER_RUN_CAP,
	firedFromBranch,
	firedInContext,
	ensureUserRuleDir,
} from "./rulebook.ts";
import type { KeeperConfig } from "../config.ts";
import type { LoadedRulebook } from "./rulebook.ts";
import type { RulebookState } from "./state.ts";
import { recordRuleActed, recordRuleFire } from "./fires.ts";
import { updateRuleStats } from "./stats.ts";
import { RAN_ENTRY, evidenceRecords, provesClaim, ranFromBranch, ranRecord } from "./evidence.ts";
import { JUDGE_OUTPUT_CHARS, judgeModelFor, verdictEvidence } from "./verdict.ts";

export interface RulebookEventsDeps {
	pi: ExtensionAPI;
	/** This session's rules do not run here: a child, or pi-rulebook runs them. */
	off: () => boolean;
	state: RulebookState;
	syncRulebook: (ctx: { cwd: string }) => LoadedRulebook;
	/** The live config: reassigned at every session_start, so it is read per call. */
	config: () => KeeperConfig;
	getAgentDir: () => string;
}

type RuleBranch = Parameters<typeof firedInContext>[0];
const branchOf = (ctx: ExtensionContext): RuleBranch => ctx.sessionManager.getBranch() as unknown as RuleBranch;

/** Text of the assistant's final answer, or "" when it is not one. */
function assistantText(message: unknown): string {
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

export function registerRulebookEvents({ pi, off, state, syncRulebook, config, getAgentDir }: RulebookEventsDeps) {
	// RB-3: a run is one user prompt. A turn that an extension triggers continues it, so it resets nothing.
	const newRun = (): void => {
		state.runFires = 0;
		state.runFired.clear();
	};
	pi.on("before_agent_start", async (event) => {
		if ((event as { messageType?: string }).messageType !== "custom") newRun();
	});
	// a prompt that waited while the agent was busy joins the run without the event above
	pi.on("message_start", async (event) => {
		if (event.message.role === "user") newRun();
	});

	// A compaction can summarize the mode message away; the correction's fate is what the rulebook tracks itself.
	// RB-2: a dropped correction re-arms its rule.
	pi.on("session_compact", async (_event, ctx) => {
		state.inContext = firedInContext(branchOf(ctx));
	});

	// `turn_end` carries the finished answer and lets us append the hidden correction and the fired record atomically;
	// nothing is interrupted (warn only). It terminates: a rule fires once per session, so it asks for at most one
	// continuation, and none when the turn had tool results (the run goes on anyway) or past RULES_PER_RUN_CAP.
	pi.on("turn_end", async (event, ctx) => {
		if (off()) return;
		for (const fire of state.pending) fire.turnsAfter++;
		if (event.outcome !== "completed") return;
		const text = assistantText(event.message);
		if (text === "") return;
		const book = syncRulebook(ctx);
		// a plain rule waits while its correction is in context (RB-2), an unless-ran rule fires once per run (RB-3),
		// a refire rule has no state at all (RB-13)
		const blocked = new Set(
			book.rules
				.filter((rule) => !rule.refire && (rule.unlessRan === undefined ? state.inContext : state.runFired).has(ruleKey(rule)))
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
			if (!models.has(rule.file)) models.set(rule.file, judgeModelFor(ctx, rule.file, config()));
			return models.get(rule.file);
		};
		const fired: Array<{ rule: RulebookRule; sentence: string; by: FireCause }> = [];
		// RB-14: every judge call is logged, a yes that keeps the rule quiet included
		const judged: SessionBoundaryDraft[] = [];
		// RB-22: one write of the statistics per turn end
		const stats: Parameters<typeof updateRuleStats>[2][number][] = [];
		const judgeAnswers = new Map<string, string>();
		for (const { rule, sentence } of matched) {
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
			state.fired.add(ruleKey(rule));
			state.inContext.add(ruleKey(rule));
			if (rule.unlessRan !== undefined) state.runFired.add(ruleKey(rule));
			state.pending.push({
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
		const cont = event.toolResults.length === 0 && state.runFires < RULES_PER_RUN_CAP;
		if (cont) state.runFires++;
		// pi keeps the last defined value: an explicit false would cancel another extension's continuation
		return cont ? { entries, continue: true } : { entries };
	});

	// RB-3 to RB-5: what ran, for `unless-ran` rules. Recorded in the session, so evidence survives a resume;
	// a nested call (codemode) has its own tool_result. Children are not policed, so they record nothing.
	pi.on("tool_result", (event, ctx) => {
		if (off()) return undefined;
		let record = ranRecord(event.toolName, event.input, event.isError);
		if (record === undefined) return undefined;
		// keep the output's end only for a command a rule's act judge may read (RB-8); everything else stays small.
		// A cut command proves nothing (RB-4), so its output is not kept either
		const command = record.command;
		if (command !== undefined && record.ok && record.cut !== true) {
			const judged = syncRulebook(ctx).rules.some(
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
		if (off() || state.pending.length === 0) return;
		const pending = state.pending.splice(0);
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

	pi.on("session_start", async (_event, ctx) => {
		// rules already fired on this branch stay fired: a resume or a fork must not repeat a correction
		state.fired = firedFromBranch(branchOf(ctx));
		state.inContext = firedInContext(branchOf(ctx));
		state.runFired.clear();
		state.pending = [];
		state.runFires = 0;
		state.reviewKey = undefined;
		state.ignoredKey = undefined;
		state.warnedKey = undefined;
		state.judgeWarnedKey = undefined;
		state.approved.clear();
		if (!off()) ensureUserRuleDir(getAgentDir()); // an updated install gets the rules folder and the example too
	});

	pi.on("session_tree", async (_event, ctx) => {
		// the fired records of the branch we switched to, not the one we left
		state.fired = firedFromBranch(branchOf(ctx));
		state.inContext = firedInContext(branchOf(ctx));
	});
}
