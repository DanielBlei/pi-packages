/**
 * What happens at each turn (docs/adr/0002-rules-and-evidence.md): match the finished answer, look for evidence, ask
 * the judge when the rule names it, send the correction, and record what followed.
 */

import { getAgentDir, type ExtensionContext, type SessionBoundaryDraft, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { takesBack } from "./take-back.ts";
import {
	findCommandMatches,
	findRuleMatches,
	blockText,
	ruleCommand,
	isAct,
	type RuleMatch,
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
	provenInLine,
	firedFromBranch,
	firedInContext,
} from "./rulebook.ts";
import type { Session } from "./session.ts";
import { ASKED_ENTRY, capped, requestStands } from "./asked.ts";
import { withDeadline } from "./deadline.ts";
import { recordRuleActed, recordRuleFire } from "./fires.ts";
import { updateRuleStats } from "./stats.ts";
import { sanitizeForTerminal } from "./terminal.ts";
import {
	RAN_ENTRY,
	evidenceRecords,
	evidenceSince,
	provesClaim,
	ranFromBranch,
	type RanRecord,
	ranRecord,
	SHELL_TOOLS,
	editsBefore,
	willEdit,
} from "./evidence.ts";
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
		session.runBlocked.clear();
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
		if (typed === undefined || !runs(ctx)) return;
		const modes = new Set(readRules(ctx).rules.map(({ request }) => request?.mode));
		if (typed.text !== undefined && (modes.has("unless-asked") || modes.has("when-asked")))
			pi.appendEntry(ASKED_ENTRY, { text: capped(typed.text), ...(typed.steer ? { steer: true } : {}) });
		// RB-41: an extension's new work ends what the user asked for before it
		else if (typed.text === undefined && !typed.steer && modes.has("when-asked")) pi.appendEntry(ASKED_ENTRY, { typed: false });
	});
	pi.on("input", (event) => {
		session.typed.input(event);
		return undefined;
	});

	/** Whether a command is one the rule is about: asked again for the whole branch at every check, so remembered. */
	const used = new WeakMap<RulebookRule, Map<string, boolean>>();
	const TOO_LATE = Symbol("deadline");
	/** What the user asked for keeps this rule quiet (RB-33, RB-41). A pattern that meets the deadline leaves the rule out, as in RB-29. */
	const excused = (rule: RulebookRule, ctx: ExtensionContext): boolean => {
		const { request } = rule;
		if (request === undefined) return false;
		const timed = <T>(run: () => T): T => {
			const result = withDeadline(run);
			if ("late" in result) throw TOO_LATE;
			return result.value;
		};
		const known = used.get(rule) ?? new Map<string, boolean>();
		used.set(rule, known);
		const uses = (command: string): boolean => {
			const use = known.get(command) ?? timed(() => ruleCommand(rule, command) !== undefined);
			known.set(command, use);
			return use;
		};
		try {
			return requestStands(branchOf(ctx), request, uses, timed) === (request.mode === "unless-asked");
		} catch (error) {
			if (error !== TOO_LATE) throw error;
			markSlow(rule);
			return true;
		}
	};

	// RB-2: a compaction that drops a correction re-arms its rule
	pi.on("session_compact", (_event, ctx) => {
		session.inContext = firedInContext(branchOf(ctx));
	});

	type Stat = Parameters<typeof updateRuleStats>[2][number];
	/** Marks one fire in this session, and returns its record and its statistics (RB-22). */
	const noteFire = (
		ctx: ExtensionContext,
		{ rule, sentence, on }: RuleMatch,
		by: FireCause,
		fire: { at: string; ranAt: number; turnsAfter: number; judge?: string; action?: "block" },
	): { data: RuleFireRecord; stat: Stat } => {
		const { at, ranAt, turnsAfter, judge, action } = fire;
		const name = ruleKey(rule);
		const model = ctx.model === undefined ? {} : { model: `${ctx.model.provider}/${ctx.model.id}` };
		const id = `${at}#${name}`;
		// marking before the caller returns keeps a retry of this turn from firing it twice
		session.fired.add(name);
		session.inContext.add(name);
		if (rule.unlessRan !== undefined) session.runFired.add(name);
		session.pending.push({
			rule: name,
			kind: rule.kind,
			...(rule.unlessRan === undefined ? {} : { unlessRan: rule.unlessRan }),
			ranAt,
			turnsAfter,
			by,
			id,
		});
		recordRuleFire(getAgentDir(), ctx.cwd, rule.kind, name); // the lifetime count; a failed save never fails the fire
		const quoted = { sentence: quoteSentence(sentence), by, ...model };
		return {
			data: {
				rule: name,
				kind: rule.kind,
				description: rule.description,
				at,
				...quoted,
				...(on === undefined ? {} : { on }),
				...(action === undefined ? {} : { action }),
			},
			stat: {
				kind: rule.kind,
				name,
				update: { type: "fire", fire: { id, at, ...quoted, ...(judge === undefined ? {} : { judge }) } },
			},
		};
	};

	/** The rules a shell line breaks now: matched, not asked for, and without evidence. `ran`: it finished, so it can hold its own. */
	const brokenBy = (line: string, action: RulebookRule["action"], ctx: ExtensionContext, ran?: RanRecord): RuleMatch[] => {
		// evidence says nothing about an edit that is still running, or one this line makes before the command
		const proven = (rule: RulebookRule, evidence: RegExp): boolean =>
			session.editing.size === 0 &&
			!editsBefore(line, (command) => isAct(rule, command), ctx.cwd) &&
			(evidenceSince(ranFromBranch(branchOf(ctx)), evidence) ||
				(ran?.ok === true && ran.cut !== true && provenInLine(rule, line, evidence)));
		const rules = readRules(ctx).rules.filter((rule) => rule.action === action);
		return findCommandMatches(rules, line).filter(
			({ rule }) => !excused(rule, ctx) && (rule.unlessRan === undefined || !proven(rule, rule.unlessRan)),
		);
	};
	const shellLine = (event: { toolName: string; input: unknown }): string | undefined => {
		const command = (event.input as { command?: unknown }).command;
		return SHELL_TOOLS.has(event.toolName) && typeof command === "string" ? command : undefined;
	};

	// RB-37: checked on every call, whatever fired before
	const block = (line: string, ctx: ExtensionContext): { block: true; reason: string } | undefined => {
		const stopped = brokenBy(line, "block", ctx);
		if (stopped.length === 0) return undefined;
		const at = new Date().toISOString();
		const stats: Stat[] = [];
		for (const match of stopped) {
			session.turnBlocked.add(ruleKey(match.rule));
			if (session.runBlocked.has(ruleKey(match.rule))) continue;
			// the turn this call is in ends after the fire, and is no turn the model had to act in
			const { data, stat } = noteFire(ctx, match, "regex", {
				at,
				ranAt: ranFromBranch(branchOf(ctx)).length,
				turnsAfter: -1,
				action: "block",
			});
			stats.push(stat);
			pi.appendEntry(RULE_FIRED_ENTRY, data);
			session.runBlocked.add(ruleKey(match.rule));
		}
		updateRuleStats(getAgentDir(), ctx.cwd, stats);
		return { block: true, reason: blockText(stopped) };
	};
	let checkFailed = false;
	pi.on("tool_call", (event, ctx) => {
		const line = shellLine(event);
		try {
			const stopped = line !== undefined && runs(ctx) ? block(line, ctx) : undefined;
			// RB-37: pi checks every call of a batch before it runs any. Added after the check, so no call counts itself
			if (stopped === undefined && willEdit(event.toolName, event.input, ctx.cwd)) session.editing.add(event.toolCallId);
			return stopped;
		} catch (error) {
			// pi blocks a call whose handler throws, so a failure here would stop every command (BASE-3)
			if (!checkFailed && ctx.hasUI)
				ctx.ui.notify(
					sanitizeForTerminal(`pi-rulebook could not check a command: ${error instanceof Error ? error.message : String(error)}`),
					"warning",
				);
			checkFailed = true;
			return undefined;
		}
	});

	// a blocked or aborted call gets no `tool_result`, only the end of its execution
	pi.on("tool_execution_end", (event) => void session.editing.delete(event.toolCallId));

	// `turn_end` carries the finished answer and lets us append the hidden correction and the fired record atomically;
	// no answer is interrupted. It terminates: it asks for no continuation when the turn had tool results (the run
	// goes on anyway) or past RULES_PER_RUN_CAP.
	pi.on("turn_end", async (event, ctx) => {
		session.editing.clear();
		if (!runs(ctx)) return;
		for (const fire of session.pending) fire.turnsAfter++;
		const due = session.due.splice(0);
		const stopped = new Set(session.turnBlocked);
		session.turnBlocked.clear();
		if (event.outcome !== "completed") return;
		const text = assistantText(event.message);
		if (text === "" && due.length === 0) return;
		const book = readRules(ctx);
		// RB-42: this reply answers a correction, so it may withdraw the claim
		const answered = session.pending.filter(({ turnsAfter }) => turnsAfter > 0);
		const corrected = new Set(answered.map(({ rule }) => rule));
		if (text !== "" && answered.length > 0) {
			const rules = book.rules.filter((rule) => corrected.has(ruleKey(rule)));
			const repeated = new Set(findRuleMatches(rules, text, new Set(), corrected).map(({ rule }) => ruleKey(rule)));
			for (const fire of answered) fire.takenBack = !repeated.has(fire.rule) && (takesBack(text) || fire.takenBack === true);
		}
		// a plain rule waits while its correction is in context (RB-2), an unless-ran rule fires once per run (RB-3),
		// a refire rule has no state at all (RB-13)
		const blocked = new Set(
			book.rules
				.filter((rule) => !rule.refire && (rule.unlessRan === undefined ? session.inContext : session.runFired).has(ruleKey(rule)))
				.map(ruleKey),
		);
		// RB-40: one correction per act: a rule that blocked or corrects a command says nothing about the words around it
		const commands = due.filter(
			({ rule }, at) => !blocked.has(ruleKey(rule)) && due.findIndex((one) => one.rule.name === rule.name) === at,
		);
		for (const name of [...stopped, ...due.map(({ rule }) => ruleKey(rule))]) blocked.add(name);
		const matched = [...commands, ...findRuleMatches(book.rules, text, blocked, corrected)];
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
		const fired: Array<RuleMatch & { by: FireCause }> = [];
		// RB-14: every judge call is logged, a yes that keeps the rule quiet included
		const judged: SessionBoundaryDraft[] = [];
		// RB-22: one write of the statistics per turn end
		const stats: Stat[] = [];
		const judgeAnswers = new Map<string, string>();
		// asked together: a provider that hangs costs one timeout, not one per rule
		type Check = { match: RuleMatch; verdict?: ReturnType<typeof verdictEvidence>; proofs?: number };
		const checks = matched.flatMap((match): Check[] => {
			const { rule, sentence } = match;
			// a command was checked when it ran
			if (match.on === "command") return [{ match }];
			if (excused(rule, ctx)) return [];
			const proofs = rule.unlessRan === undefined ? [] : evidenceRecords(ran, rule.unlessRan);
			if (proofs.length === 0) return [{ match }];
			if (rule.judge !== "evidence") return [];
			const verdict = verdictEvidence(ctx, model(rule), {
				rule: rule.intent === undefined ? rule.description : `${rule.description} ${rule.intent}`,
				claim: sentence,
				proofs: proofs.map((proof) => ({ command: proof.command ?? "", output: proof.output ?? "(not recorded)" })),
			});
			return [{ match, verdict, proofs: proofs.length }];
		});
		const results = await Promise.all(checks.map(({ verdict }) => verdict));
		for (const [index, { match, proofs }] of checks.entries()) {
			const result = results[index];
			if (result === undefined) {
				fired.push({ ...match, by: "regex" });
				continue;
			}
			const { rule } = match;
			judged.push({
				type: "custom",
				customType: RULE_JUDGED_ENTRY,
				data: { rule: ruleKey(rule), kind: rule.kind, model: result.model, answer: result.answer, ms: result.ms, proofs },
			});
			stats.push({ kind: rule.kind, name: ruleKey(rule), update: { type: "judged", answer: result.answer, ms: result.ms } });
			judgeAnswers.set(ruleKey(rule), result.answer);
			if (result.verdict !== true) fired.push({ ...match, by: result.verdict === false ? "judge" : "no verdict" });
		}
		if (fired.length === 0) {
			updateRuleStats(getAgentDir(), ctx.cwd, stats);
			return judged.length === 0 ? undefined : { entries: [...event.entries, ...judged] };
		}
		const at = new Date().toISOString();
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
		for (const { by, ...match } of fired) {
			const judge = judgeAnswers.get(ruleKey(match.rule));
			const { data, stat } = noteFire(ctx, match, by, { at, ranAt: ran.length, turnsAfter: 0, ...(judge === undefined ? {} : { judge }) });
			stats.push(stat);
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
		session.editing.delete(event.toolCallId);
		if (!runs(ctx)) return undefined;
		const line = shellLine(event);
		// RB-38: here and not at the call, so a command that a permission extension denied is not corrected
		let record = ranRecord(event.toolName, event.input, event.isError, ctx.cwd);
		if (line !== undefined) session.due.push(...brokenBy(line, "correct", ctx, record));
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
							: fire.takenBack === true
								? "taken back"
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
