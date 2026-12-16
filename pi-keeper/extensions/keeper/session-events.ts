import {
	type ExtensionContext,
	parseFrontmatter,
	type SessionBoundaryDraft,
	getAgentDir,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { CHILD_PROMPTS, type ChildMode } from "../modes/prompts.ts";
import { isThinkingLevel } from "../thinking.ts";
import { BASH_SHELL_FACT, childTail, contractSection } from "../prompt-blocks.ts";
import { patternString } from "../rules/why.ts";
import { parseAllowedTools } from "../project-rules/parse.ts";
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
} from "../rulebook.ts";
import { recordRuleActed, recordRuleFire } from "../rule-fires.ts";
import { updateRuleStats } from "../rulebook/stats.ts";
import { RAN_ENTRY, evidenceRecords, provesClaim, ranFromBranch, ranRecord } from "../rulebook-evidence.ts";
import { JUDGE_OUTPUT_CHARS, judgeModelFor, verdictEvidence } from "../rulebook-verdict.ts";
import { canAskParent } from "../remote-relay.ts";
import { setPreviewTextColor } from "../dialog.ts";
import { loadConfig, CONFIG_FILE } from "../config.ts";
import { withdrawGrants, sweepStaleGrants } from "../session-grants.ts";
import { scheduleScratchSweep } from "../bash/paths.ts";
import { findUiRelay } from "../ui-relay.ts";
import { logSession } from "../telemetry.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { assistantText } from "./shared.ts";
import type {
	CrossSessionState,
	ModeState,
	AsksState,
	ProjectRulesState,
	RulebookState,
	ScratchState,
	GrantedState,
	PublicationState,
	RunState,
	CallsState,
	SettingsState,
} from "./state.ts";
import type { LoadedRulebook } from "../rulebook.ts";
import type { ThinkingLevelName } from "../thinking.ts";
import type { Delivery } from "../prompt-blocks.ts";

export interface SessionEventsDeps {
	crossSession: Pick<CrossSessionState, "runSystemPrompt" | "parentThinking">;
	PROMPT_VERSION: string;
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current" | "note" | "workingMessageSet">;
	asksState: AsksState;
	projectRulesState: Pick<ProjectRulesState, "ignoredKey" | "approvedKey" | "warnedKey">;
	rulebookState: RulebookState;
	scratchState: ScratchState;
	grantState: GrantedState;
	publicationState: PublicationState;
	runState: RunState;
	callsState: Pick<CallsState, "callNotes">;
	settingsState: Pick<SettingsState, "config" | "hintsCache">;
	scratchLine: () => string;
	restoreScratch: (ctx: ExtensionContext, options: { keepCurrent: boolean }) => void;
	laneLine: (ctx: ExtensionContext) => string;
	reviewProject: (ctx: ExtensionContext) => Promise<void>;
	syncRulebook: (ctx: { cwd: string }) => LoadedRulebook;
	reviewRules: (ctx: ExtensionContext) => Promise<void>;
	syncGrants: () => void;
	currentThinkingLevel: (ctx: ExtensionContext) => ThinkingLevelName | undefined;
	applyChildThinking: (ctx: ExtensionContext) => void;
	syncRelay: (ctx: ExtensionContext) => void;
	startAsks: (ctx: ExtensionContext) => void;
	stopAsks: (reason?: "asks-turned-off") => void;
	modeMessageText: () => string;
	rulesMessageText: (ctx: ExtensionContext) => string;
	currentDelivery: (ctx: ExtensionContext) => Delivery | undefined;
	clearFlash: (ctx: ExtensionContext) => void;
	restoreState: (ctx: ExtensionContext) => void;
	offerCcExtensionsFix: (ctx: ExtensionContext) => Promise<void>;
}

type RuleBranch = Parameters<typeof firedInContext>[0];
const branchOf = (ctx: ExtensionContext): RuleBranch => ctx.sessionManager.getBranch() as unknown as RuleBranch;

export function registerSessionEvents({
	crossSession,
	PROMPT_VERSION,
	pi,
	childMode,
	modeState,
	asksState,
	projectRulesState,
	rulebookState,
	scratchState,
	grantState,
	publicationState,
	runState,
	callsState,
	settingsState,
	scratchLine,
	restoreScratch,
	laneLine,
	reviewProject,
	syncRulebook,
	reviewRules,
	syncGrants,
	currentThinkingLevel,
	applyChildThinking,
	syncRelay,
	startAsks,
	stopAsks,
	modeMessageText,
	rulesMessageText,
	currentDelivery,
	clearFlash,
	restoreState,
	offerCcExtensionsFix,
}: SessionEventsDeps) {
	// The system prompt gets only the constant contract: pi sends a delta when a section differs, and a changed prefix
	// flushes the prompt cache and can fail later requests with signed thinking (docs/adr/0008). Everything that varies
	// travels as a hidden message. pi fires this once per submitted prompt, not per turn and not after a compaction.
	pi.on("before_agent_start", async (event, ctx) => {
		// The rules file may have changed (the model can edit it): review again
		await reviewProject(ctx);
		// A new user prompt starts a new run: earlier rejections no longer apply
		runState.rejectedThisRun = false;
		rulebookState.runFires = 0;
		// RB-3: a run is one user prompt; a turn an extension triggers continues it
		if ((event as { messageType?: string }).messageType !== "custom") rulebookState.runFired.clear();
		// A project rulebook file needs the same one-time review as its permission rules
		await reviewRules(ctx);
		// The bash-shell fact must land before the capture below: that line renders the prompt
		// once, and a child's forced prompt below re-renders it — after the capture, both would
		// miss it. The guard keeps the append idempotent and skips sessions with no bash snippet.
		const bashSnippet = event.systemPromptOptions.toolSnippets?.["bash"];
		if (bashSnippet !== undefined && !bashSnippet.includes(BASH_SHELL_FACT))
			event.systemPromptOptions.toolSnippets["bash"] = `${bashSnippet} ${BASH_SHELL_FACT}`;
		// The skills the prompt names (the parent's and a child's inherited catalog) are
		// readable for this run, and for any child launched from it
		crossSession.runSystemPrompt = event.systemPrompt;
		if (childMode === undefined) {
			// the level a child should follow can change between runs (model switch, Alt+T)
			const level = currentThinkingLevel(ctx);
			if (level !== undefined && level !== crossSession.parentThinking) {
				crossSession.parentThinking = level;
				syncGrants();
			}
		}
		if (childMode !== undefined) {
			// a parent that raised its level after this child started still reaches it (subagent-thinking)
			applyChildThinking(ctx);
			// A child's mode is fixed and its lane line says what a gated call ends in, so its text
			// stays in the prompt and in front of the agent's own instructions (real runs read it
			// there). A forced prompt replaces the whole prompt, so no section is set: only the
			// rules — which move with the parent's grants — arrive as a message.
			const prompt = [CHILD_PROMPTS[childMode], laneLine(ctx), scratchLine(), childTail()].filter((part) => part !== "").join("\n\n");
			const delivery = currentDelivery(ctx);
			return { systemPrompt: `${prompt}\n\n${event.systemPrompt}`, ...(delivery === undefined ? {} : { message: delivery }) };
		}
		if (settingsState.config.modeInstructions === "prompt") {
			// Escape hatch (7-14B models follow rules better in the system prompt): the old
			// placement, paid for with a prompt change on every switch. The text is composed
			// fresh every time, not from the delivery tracking: a mid-run steer (applyMode)
			// lands in the branch and would otherwise read as "already delivered".
			event.systemPromptOptions.sections.pi_keeper = [contractSection("prompt"), modeMessageText(), rulesMessageText(ctx)]
				.filter((part) => part !== "")
				.join("\n\n");
			return;
		}
		event.systemPromptOptions.sections.pi_keeper = contractSection();
		const delivery = currentDelivery(ctx);
		return delivery === undefined ? undefined : { message: delivery };
	});

	// A compaction can summarize the mode message away (a custom message is a valid cut point;
	// the system prompt is not — pi snapshots it into the compaction entry). While the agent runs
	// we steer the text back so the retry sees it; an idle compaction is caught by the branch
	// check on the next prompt.
	pi.on("session_compact", async (_event, ctx) => {
		rulebookState.inContext = firedInContext(branchOf(ctx)); // RB-2: a dropped correction re-arms its rule
		// prompt placement: the text is in the system prompt, which a compaction keeps
		if (childMode === undefined && settingsState.config.modeInstructions === "prompt") return;
		const delivery = currentDelivery(ctx);
		if (delivery !== undefined && !ctx.isIdle()) pi.sendMessage(delivery, { deliverAs: "steer" });
	});

	// A steer or follow-up from the user (also while streaming) ends the
	// "rejected: wait for instructions" state. Input sent by extensions doesn't.
	pi.on("input", async (event, ctx) => {
		if (event.source !== "extension") {
			runState.rejectedThisRun = false;
			// Input queued while a run is active belongs to that run: it neither ends nor starts a grant
			if (event.streamingBehavior === undefined) {
				runState.commandGrant = undefined;
				startWorkflowGrant(event.text, ctx);
			}
		}
		return { action: "continue" as const };
	});

	/**
	 * `/name args` where `name` is a prompt template, or `/skill:name args`
	 * where the skill's `SKILL.md` has `allowed-tools` frontmatter: its Bash
	 * grants cover the run that follows (default mode). Fail closed: any
	 * problem reading the file means no grants.
	 */
	function startWorkflowGrant(text: string, ctx: ExtensionContext): void {
		const name = /^\/(\S+)/.exec(text.trim())?.[1];
		if (name === undefined) return;
		const commands = pi.getCommands();
		// an extension command of that name runs instead of the template or skill
		if (commands.some((c) => c.name === name && c.source === "extension")) return;
		const command = commands.find((c) => c.name === name && (c.source === "prompt" || c.source === "skill"));
		if (command === undefined) return;
		try {
			const { frontmatter } = parseFrontmatter(readFileSync(command.sourceInfo.path, "utf8"));
			const { rules, warnings } = parseAllowedTools(frontmatter["allowed-tools"]);
			if (warnings.length > 0 && ctx.hasUI) ctx.ui.notify(sanitizeForTerminal(`/${name}: allowed-tools ${warnings.join("; ")}`), "warning");
			if (rules.length === 0) return;
			runState.commandGrant = { name, rules };
			if (ctx.hasUI) {
				const shown = rules.map((r) => patternString(r.tokens, r.exact)).join(", ");
				ctx.ui.notify(
					sanitizeForTerminal(
						`/${name} may run without asking during this run: ${shown}${modeState.current === "default" ? "" : " (applies in default mode only)"}`,
					),
					"info",
				);
			}
		} catch {
			// unreadable template or skill: no grants
		}
	}
	pi.on("agent_end", async (_event, ctx) => {
		runState.commandGrant = undefined;
		// the run is over: background approvals that waited for it may open now
		if (asksState.server !== undefined) {
			asksState.ctx = ctx;
			asksState.server.runEnded();
		}
	});

	pi.on("mcp_servers_change", async () => {
		settingsState.hintsCache = new Map();
	});

	// `turn_end` carries the finished answer and lets us append the hidden correction and the fired record atomically;
	// nothing is interrupted (warn only). It terminates: a rule fires once per session, so it asks for at most one
	// continuation, and none when the turn had tool results (the run goes on anyway) or past RULES_PER_RUN_CAP.
	pi.on("turn_end", async (event, ctx) => {
		if (childMode !== undefined) return;
		for (const fire of rulebookState.pending) fire.turnsAfter++;
		if (event.outcome !== "completed") return;
		const text = assistantText(event.message);
		if (text === "") return;
		const book = syncRulebook(ctx);
		// a plain rule waits while its correction is in context (RB-2), an unless-ran rule fires once per run (RB-3),
		// a refire rule has no state at all (RB-13)
		const blocked = new Set(
			book.rules
				.filter(
					(rule) => !rule.refire && (rule.unlessRan === undefined ? rulebookState.inContext : rulebookState.runFired).has(ruleKey(rule)),
				)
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
			if (!models.has(rule.file)) models.set(rule.file, judgeModelFor(ctx, rule.file, settingsState.config));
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
			rulebookState.fired.add(ruleKey(rule));
			rulebookState.inContext.add(ruleKey(rule));
			if (rule.unlessRan !== undefined) rulebookState.runFired.add(ruleKey(rule));
			rulebookState.pending.push({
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
		const cont = event.toolResults.length === 0 && rulebookState.runFires < RULES_PER_RUN_CAP;
		if (cont) rulebookState.runFires++;
		return { entries, continue: cont };
	});

	// RB-3 to RB-5: what ran, for `unless-ran` rules. Recorded in the session, so evidence survives a resume;
	// a nested call (codemode) has its own tool_result. Children are not policed, so they record nothing.
	pi.on("tool_result", (event, ctx) => {
		if (childMode !== undefined) return undefined;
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
		if (childMode !== undefined || rulebookState.pending.length === 0) return;
		const pending = rulebookState.pending.splice(0);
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

	// A parent's level change reaches its children at their next run (subagent-thinking: follow):
	// publishing it also refreshes the relay an in-process child reads live.
	pi.on("thinking_level_select", async (event, ctx) => {
		if (childMode !== undefined) return;
		crossSession.parentThinking = isThinkingLevel(event.level) ? event.level : currentThinkingLevel(ctx);
		syncGrants();
	});

	pi.on("session_start", async (_event, ctx) => {
		grantState.edits = false; // /new and /resume start without it
		runState.commandGrant = undefined;
		modeState.note = ""; // a re-entry or plan-file note belongs to the session that switched
		// rules already fired on this branch stay fired: a resume or a fork must not repeat a correction
		rulebookState.fired = firedFromBranch(branchOf(ctx));
		rulebookState.inContext = firedInContext(branchOf(ctx));
		rulebookState.runFired.clear();
		rulebookState.pending = [];
		rulebookState.runFires = 0;
		rulebookState.reviewKey = undefined;
		rulebookState.ignoredKey = undefined;
		rulebookState.warnedKey = undefined;
		rulebookState.judgeWarnedKey = undefined;
		rulebookState.approved.clear();
		projectRulesState.ignoredKey = undefined;
		projectRulesState.approvedKey = undefined;
		projectRulesState.warnedKey = undefined;
		if (childMode === undefined) {
			ensureUserRuleDir(getAgentDir()); // an updated install gets the rules folder and the example too
			// session grants end with the session; a child holds none of its own
			grantState.grants.reset();
		}
		settingsState.hintsCache = new Map();
		callsState.callNotes.clear();
		// a fresh scratch dir comes lazily; a continued session may restore the recorded one below
		scratchState.dir = undefined;
		scratchState.recorded = undefined;
		settingsState.config = loadConfig(getAgentDir());
		setPreviewTextColor(settingsState.config.commandColors);
		if (ctx.hasUI && settingsState.config.warnings.length > 0)
			ctx.ui.notify(sanitizeForTerminal(`pi-keeper: ${CONFIG_FILE}:\n${settingsState.config.warnings.join("\n")}`), "warning");
		// scheduled, not awaited: session_start returns first, and the dialog opens once startup has settled
		if (childMode === undefined && ctx.hasUI) setTimeout(() => void offerCcExtensionsFix(ctx).catch(() => undefined), 0);
		logSession(pi, { model: ctx.model === undefined ? null : `${ctx.model.provider}/${ctx.model.id}`, promptVersion: PROMPT_VERSION });
		restoreState(ctx);
		syncRelay(ctx);
		startAsks(ctx);
		// whether this child's asks go to its parent's mailbox: decided once, so the lane line below stays constant
		asksState.parentAsks = childMode !== undefined && findUiRelay() === undefined && canAskParent(settingsState.config, getAgentDir());
		if (childMode !== undefined) {
			// Freeze a child's composed prompt before its first run: the lane line is derived from
			// the relay and the live tool list, so a late answer would change its prompt between
			// runs — a prefix change in the child's own session.
			laneLine(ctx);
			scratchLine();
		}
		if (childMode === undefined) {
			// grants are per session: a switch withdraws the old session's snapshot
			const id = ctx.sessionManager.getSessionId();
			if (publicationState.sessionId !== undefined && publicationState.sessionId !== id)
				withdrawGrants(getAgentDir(), publicationState.sessionId);
			publicationState.sessionId = id;
			publicationState.cwd = ctx.cwd;
			publicationState.published = undefined;
			crossSession.parentThinking = currentThinkingLevel(ctx);
			// a continuation of this session reuses its recorded scratch dir; the sweep (once per process, on a timer)
			// runs after the restore, so a dir at the age boundary is touched by the restore that reuses it, not deleted under it
			scratchState.sessionId = id;
			restoreScratch(ctx, { keepCurrent: false });
			scheduleScratchSweep();
			sweepStaleGrants(getAgentDir());
			syncGrants();
		}
		applyChildThinking(ctx);
		await reviewProject(ctx);
		await reviewRules(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		modeState.note = ""; // a note from the branch we just left must not reach the next mode block
		// the fired records of the branch we switched to, not the one we left
		rulebookState.fired = firedFromBranch(branchOf(ctx));
		rulebookState.inContext = firedInContext(branchOf(ctx));
		restoreState(ctx);
		// the branch we switched to decides the scratch dir: its record when it has one, else the live dir stays
		if (childMode === undefined) {
			scratchState.sessionId = ctx.sessionManager.getSessionId();
			restoreScratch(ctx, { keepCurrent: true });
		}
		syncRelay(ctx);
		if (asksState.server !== undefined) asksState.ctx = ctx; // pi's context goes stale after a switch
		await reviewProject(ctx);
		await reviewRules(ctx);
	});

	// Children of a session that is gone must not keep loading this extension
	pi.on("session_shutdown", async (_event, ctx) => {
		clearFlash(ctx);
		if (modeState.workingMessageSet && ctx.hasUI) {
			try {
				ctx.ui.setWorkingMessage();
			} catch {
				// a stale context; the row is gone with it
			}
		}
		modeState.workingMessageSet = false;
		asksState.bridge?.dispose();
		asksState.bridge = undefined;
		asksState.relayReg?.dispose();
		asksState.relayReg = undefined;
		stopAsks();
		if (publicationState.sessionId !== undefined) withdrawGrants(getAgentDir(), publicationState.sessionId);
		publicationState.sessionId = undefined;
		publicationState.published = undefined;
	});
}
