/**
 * Models sometimes finish a plan, or ask for the go-ahead in text, without calling
 * `exit_plan_mode`. When a planning run is over and its plan was never put to the
 * user, this opens the tool's own review (PLAN-1 to PLAN-4, docs/adr/0008).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ChildMode } from "../modes/prompts.ts";
import { asPlanDetails, PlanView, type PlanDetails } from "../plan-approval.ts";
import type { registerExitPlanTool } from "./exit-plan-tool.ts";
import type { ModeState, RunState } from "./state.ts";

/** The plan as put to the user: the transcript row, never sent to the model. */
export const PLAN_REVIEW_ENTRY = "pi-keeper-plan-review";
/** How that review ended, by the row's id. */
const PLAN_REVIEW_END_ENTRY = "pi-keeper-plan-review-end";
/** The user's last decision on the plan, so a resume does not ask again. */
const PLAN_DECISION_ENTRY = "pi-keeper-plan-decision";

/** A finished background subagent usually wakes the model: its run goes first. */
const WAKE_MS = 500;

interface Decision {
	hash: string;
	outcome: PlanDetails["outcome"] | "baseline";
}

/** Ticked boxes are progress, not a new plan. */
function planHash(plan: string): string {
	return createHash("sha256")
		.update(plan.replace(/\[[xX]\]/g, "[ ]").trim())
		.digest("hex")
		.slice(0, 16);
}

/** What a finished plan has and this one lacks; undefined when it is complete. Fenced code does not count. */
export function missingFromPlan(plan: string): string | undefined {
	let fence: string | undefined;
	let open = false;
	let ticked = false;
	let plain = false;
	let checks = false;
	for (const line of plan.split("\n")) {
		const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (mark !== undefined) {
			if (fence === undefined) fence = mark;
			else if (mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
			continue;
		}
		if (fence !== undefined) continue;
		const item = /^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\])?/.exec(line);
		if (item !== null) {
			if (item[1] === undefined) plain = true;
			else if (item[1] === "[ ]") open = true;
			else ticked = true;
		}
		checks ||= /^#{2,4}\s.*(?:verif|valid|test)/i.test(line);
	}
	// some models list plain steps although the format asks for checkboxes
	if (!open && (ticked || !plain)) return "it has no open step";
	return checks ? undefined : "it has no verification section";
}

export interface PlanFallbackDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current" | "planFilePath">;
	runState: Pick<RunState, "rejectedThisRun">;
	reviewPlan: ReturnType<typeof registerExitPlanTool>["reviewPlan"];
}

export function registerPlanFallback({ pi, childMode, modeState, runState, reviewPlan }: PlanFallbackDeps) {
	let decision: Decision | undefined;
	/** Why the last run's end is no moment to ask; undefined when it ended normally. */
	let runEnd: string | undefined;
	let stopReason: string | undefined;
	let review: AbortController | undefined;
	let draft = "";
	let noticed = "";
	const background = new Set<string>();
	const rows = new Map<string, PlanDetails>();

	const readPlan = (): string => {
		if (modeState.planFilePath === undefined) return "";
		try {
			return readFileSync(modeState.planFilePath, "utf8").trim();
		} catch {
			return "";
		}
	};

	function showPlanRow(id: string, details: PlanDetails): void {
		const shown = rows.has(id);
		rows.set(id, details);
		if (!shown) pi.appendEntry(PLAN_REVIEW_ENTRY, { id, ...details });
	}

	function endPlanRow(id: string, details: PlanDetails): void {
		rows.set(id, details);
		pi.appendEntry(PLAN_REVIEW_END_ENTRY, { id, ...details });
	}

	function decide(outcome: Decision["outcome"]): void {
		const hash = planHash(readPlan());
		if (decision?.hash === hash && decision.outcome === outcome) return;
		decision = { hash, outcome };
		pi.appendEntry(PLAN_DECISION_ENTRY, decision);
	}

	/** A mode switch mid-review decides nothing about the plan. */
	function onReviewed(outcome: PlanDetails["outcome"]): void {
		if (childMode === undefined && outcome !== "superseded" && outcome !== "pending") decide(outcome);
	}

	const undecided = (plan: string): boolean =>
		plan !== "" && (decision === undefined || decision.outcome === "kept-planning" || decision.hash !== planHash(plan));

	/** Why the review must not open by itself now. */
	function heldBack(ctx: ExtensionContext, plan: string): string | undefined {
		if (runEnd !== undefined) return runEnd;
		if (runState.rejectedThisRun) return "a call was rejected in this run";
		if (background.size > 0) return "background subagents are still working";
		if (ctx.ui.getEditorText().trim() !== "") return "you were typing";
		return decision?.outcome === "kept-planning" ? undefined : missingFromPlan(plan);
	}

	const free = (ctx: ExtensionContext): boolean => modeState.current === "plan" && ctx.isIdle() && !ctx.hasPendingMessages();

	async function evaluate(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI || review !== undefined || !free(ctx)) return;
		const plan = readPlan();
		if (!undecided(plan)) return;
		const reason = heldBack(ctx, plan);
		if (reason === undefined) return open(ctx, true);
		const key = `${planHash(plan)} ${reason}`;
		if (key === noticed) return;
		noticed = key;
		ctx.ui.notify(`The plan is not approved yet; not asking now because ${reason}. /plan review opens it.`, "info");
	}

	async function open(ctx: ExtensionContext, automatic: boolean): Promise<void> {
		const own = new AbortController();
		review = own;
		const id = `plan-review-${Date.now()}`;
		try {
			const result = await reviewPlan(
				id,
				{},
				own.signal,
				(update) => {
					if (update.details !== undefined) showPlanRow(id, update.details);
				},
				ctx,
				{
					automatic,
					draft,
					recheck: () => {
						const plan = readPlan();
						if (free(ctx) && (!automatic || (undecided(plan) && heldBack(ctx, plan) === undefined))) return true;
						own.abort();
						return false;
					},
					onDraft: (text) => {
						draft = text;
					},
				},
			);
			if (result.details !== undefined && rows.has(id)) {
				if (own.signal.aborted) rows.set(id, result.details);
				else endPlanRow(id, result.details);
			}
			// closed under the user by a new run or another session: nothing was decided
			if (own.signal.aborted || result.details === undefined) return;
			draft = "";
			const { outcome } = result.details;
			onReviewed(outcome);
			if (outcome !== "approved" && outcome !== "kept-planning") return;
			pi.sendMessage(
				{ customType: "pi-keeper-plan-answer", content: result.content.map((part) => part.text).join("\n\n"), display: false },
				{ triggerTurn: true },
			);
		} finally {
			if (review === own) review = undefined;
		}
	}

	/** `/plan review`: the user asks, so only an active run or an empty plan stands in the way. */
	async function reviewNow(ctx: ExtensionContext): Promise<void> {
		if (readPlan() === "") return ctx.ui.notify("No plan yet.", "info");
		if (!free(ctx)) return ctx.ui.notify("The plan is still being worked on; it is put to you when the run ends.", "info");
		if (review === undefined) await open(ctx, false);
	}

	pi.registerEntryRenderer<{ id?: string } & Partial<PlanDetails>>(PLAN_REVIEW_ENTRY, (entry, _options, theme) => {
		const stored = asPlanDetails(entry.data);
		if (stored === undefined) return undefined;
		const latest = (): PlanDetails => rows.get(entry.data?.id ?? "") ?? stored;
		const view = new PlanView(latest(), theme);
		// entry data is fixed once written: the outcome is looked up when the row is drawn
		return {
			render: (width: number) => {
				view.update(latest(), theme);
				return view.render(width);
			},
			invalidate: () => view.invalidate(),
		};
	});

	if (childMode === undefined) {
		// pi awaits this handler, and a dialog inside it would keep the run from settling
		const later = (ctx: ExtensionContext, ms = 0): void => {
			setTimeout(() => void evaluate(ctx).catch(() => undefined), ms).unref();
		};
		let current: ExtensionContext | undefined;

		pi.on("agent_end", async (event) => {
			const last = event.messages.filter((message) => message.role === "assistant").at(-1);
			stopReason = last?.role === "assistant" ? last.stopReason : undefined;
		});

		pi.on("agent_settled", async (event, ctx) => {
			current = ctx;
			runEnd =
				event.aborted || stopReason === "aborted"
					? "the run was interrupted"
					: stopReason === "error"
						? "the run ended in an error"
						: stopReason === "length"
							? "the answer was cut off"
							: undefined;
			stopReason = undefined;
			// what executing an approved plan writes into it is not a new plan
			if (modeState.current !== "plan") {
				if (decision?.outcome === "approved") decide("approved");
				return;
			}
			later(ctx);
		});

		pi.on("before_agent_start", async () => {
			review?.abort();
		});

		const restore = (ctx: ExtensionContext): void => {
			review?.abort();
			current = ctx;
			draft = "";
			noticed = "";
			runEnd = undefined;
			rows.clear();
			decision = undefined;
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type !== "custom") continue;
				if (entry.customType === PLAN_DECISION_ENTRY) decision = entry.data as Decision;
				const details = entry.customType === PLAN_REVIEW_END_ENTRY ? asPlanDetails(entry.data) : undefined;
				if (details !== undefined) rows.set(String((entry.data as { id?: unknown }).id), details);
			}
			// a session from before this record: its plan was put to the user, or not, long ago
			decision ??= { hash: planHash(readPlan()), outcome: "baseline" };
		};
		pi.on("session_start", async (_event, ctx) => {
			background.clear();
			restore(ctx);
		});
		pi.on("session_tree", async (_event, ctx) => restore(ctx));
		pi.on("session_shutdown", async () => {
			review?.abort();
			current = undefined;
		});

		// pi-subagents' background runs: a finished one usually starts a run of its own, which settles again
		const idOf = (data: unknown, key: string): string | undefined => {
			const id = (data as Record<string, unknown> | undefined)?.[key];
			return typeof id === "string" ? id : undefined;
		};
		pi.events.on("subagent:async-started", (data) => {
			const id = idOf(data, "id");
			if (id !== undefined) background.add(id);
		});
		pi.events.on("subagent:async-complete", (data) => {
			const known = [idOf(data, "id"), idOf(data, "runId")].filter((id) => id !== undefined && background.delete(id));
			if (known.length > 0 && background.size === 0 && current !== undefined) later(current, WAKE_MS);
		});
	}

	return { onReviewed, reviewNow, showPlanRow, endPlanRow };
}
