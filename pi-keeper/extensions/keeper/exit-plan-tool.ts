/** The exit_plan_mode tool, and the flag for pi's own search tools. */

import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync, writeFileSync } from "node:fs";
import { EXIT_PLAN_TOOL, BUILTIN_TOOLS_FLAG } from "../modes/tool-names.ts";
import { type ModeName, MODES } from "../modes/table.ts";
import { planCommandPrefixes } from "../bash/prefix-grants.ts";
import { ccExtensionsLoaded } from "../cc-extensions-compat.ts";
import { withDialogLock } from "../dialog-lock.ts";
import {
	asPlanDetails,
	PlanView,
	type PlanDetails,
	PLAN_KEEP,
	type PlanChoice,
	type PlanTarget,
	selectPlanAction,
} from "../plan-approval.ts";
import { type TitleSegment, seg } from "../title.ts";
import { logPlanApproval } from "../telemetry.ts";
import { sanitizeForTerminal } from "../preview.ts";
import {
	NOT_IN_PLAN_MODE,
	MAX_PLAN_COMMANDS,
	PLAN_LABEL_COMMANDS_LIMIT,
	PLAN_AUTO,
	PLAN_MANUAL,
	PLAN_AGENTIC,
	PLAN_ABORTED_TEXT,
	PLAN_ECHO_LIMIT,
	APPROVED_MODE_NOTE,
	PLAN_REJECTED_TEXT,
} from "./shared.ts";
import { attention, isModeShortcut } from "./pure.ts";
import type { ModeState } from "./state.ts";
import type { AskSubject, Pattern } from "./shared.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";
import type { PathContext } from "../bash/scan.ts";

/** What a review opened by pi-keeper adds; the tool passes none of it. */
export interface OwnReview {
	/** It opened without the user asking, so it starts on the note field. */
	automatic: boolean;
	draft: string;
	recheck: () => boolean;
	/** The note typed when the review was closed under the user. */
	onDraft: (draft: string) => void;
}

export interface ExitPlanToolDeps {
	pi: ExtensionAPI;
	modeState: Pick<ModeState, "current" | "planFilePath">;
	pathContext: (ctx: ExtensionContext, subject?: AskSubject, project?: ProjectPermissions) => PathContext;
	rememberForSession: (patterns: readonly Pattern[]) => void;
	whileWaiting: <T>(ctx: ExtensionContext, run: () => Promise<T>) => Promise<T>;
	applyMode: (mode: ModeName, ctx: ExtensionContext, options: { announce: boolean }) => void;
	nextMode: () => ModeName;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
	/** Says that agentic overrides "subagents follow auto", when that is off. */
	noteChildLane: (mode: ModeName, ctx: ExtensionContext) => void;
	/** The current mode's instructions, as a mode message carries them. */
	modeMessageText: () => string;
	onReviewed: (outcome: PlanDetails["outcome"]) => void;
	/** Puts the plan in a transcript row of its own, or updates that row (plan-fallback.ts). */
	showPlanRow: (id: string, details: PlanDetails) => void;
	/** Stores how the review of that row ended. */
	endPlanRow: (id: string, details: PlanDetails) => void;
}

export function registerExitPlanTool({
	pi,
	modeState,
	pathContext,
	rememberForSession,
	whileWaiting,
	applyMode,
	nextMode,
	switchMode,
	noteChildLane,
	modeMessageText,
	onReviewed,
	showPlanRow,
	endPlanRow,
}: ExitPlanToolDeps) {
	/** The review itself: `exit_plan_mode` runs it, and so does pi-keeper when a planning run ends without the tool (plan-fallback.ts). */
	async function reviewPlan(
		toolCallId: string,
		params: { commands?: string[] },
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<PlanDetails | undefined> | undefined,
		ctx: ExtensionContext,
		own?: OwnReview,
	) {
		const result = (text: string, isError = false, details?: PlanDetails, extra: { terminate?: boolean; more?: string[] } = {}) => ({
			content: [text, ...(extra.more ?? [])].map((part) => ({ type: "text" as const, text: part })),
			details,
			isError,
			...(extra.terminate === true ? { terminate: true } : {}),
		});

		if (modeState.current !== "plan" || modeState.planFilePath === undefined) return result(NOT_IN_PLAN_MODE, true);
		const planFile = modeState.planFilePath;
		let plan = "";
		try {
			plan = readFileSync(planFile, "utf8").trim();
		} catch {
			// not written yet
		}
		if (plan === "") {
			return result(`The plan file ${planFile} is empty. Write the plan there first, then call ${EXIT_PLAN_TOOL} again.`, true);
		}
		if (!ctx.hasUI) return result("Plan not approved: no interactive user is available. Stay in plan mode.", true);

		// commands the plan says it will run, as rememberable prefixes (dangerous, privileged and read-only ones dropped)
		const planned = planCommandPrefixes((params.commands ?? []).slice(0, MAX_PLAN_COMMANDS), pathContext(ctx));
		const plannedText = planned.map((p) => `\`${p.join(" ")}\``).join(", ");
		const plannedLabel = `Yes, approving each edit, and allow ${plannedText.length > PLAN_LABEL_COMMANDS_LIMIT ? `${plannedText.slice(0, PLAN_LABEL_COMMANDS_LIMIT)}…` : plannedText} for this session`;
		// agentic is third: "2, Enter" keeps meaning manual approval, never the mode with the least supervision
		const rows: Array<{ label: string; target: PlanTarget; withCommands?: true }> = [
			{ label: PLAN_AUTO, target: "auto" },
			{ label: PLAN_MANUAL, target: "default" },
			{ label: PLAN_AGENTIC, target: "agentic" },
			...(planned.length > 0 ? [{ label: sanitizeForTerminal(plannedLabel), target: "default", withCommands: true } as const] : []),
		];
		const planOptions = rows.map((r) => r.label);
		const telemetryOptions = [...planOptions, PLAN_KEEP];
		const commandSegments: TitleSegment[] = planned.flatMap((p, i) => [
			...(i === 0 ? [] : [seg(", ", "dim")]),
			seg(`\`${p.join(" ")}\``, "command"),
		]);

		let edited = false;
		/** The row's snapshot: sanitized, because the plan text is model-controlled. */
		const snapshot = (outcome: PlanDetails["outcome"], extra: Partial<PlanDetails> = {}): PlanDetails => ({
			plan: sanitizeForTerminal(plan),
			planFile,
			outcome,
			edited,
			...extra,
		});
		const abortResult = () => {
			logPlanApproval(
				pi,
				toolCallId,
				telemetryOptions,
				null,
				"aborted",
				planned.map((p) => p.join(" ")),
			);
			return result(PLAN_ABORTED_TEXT, false, snapshot("aborted"), { terminate: true });
		};

		// the plan renders in the transcript while the selector waits (partial details are not persisted)
		onUpdate?.({ content: [{ type: "text", text: "Waiting for approval…" }], details: snapshot("pending") });
		attention(ctx, "pi: plan ready for approval");

		// ctrl+g in the selector edits the plan, then the selector returns with its draft feedback and row
		let draft = own?.draft ?? "";
		let row = own?.automatic === true ? planOptions.length : 0;
		let notice: string | undefined;
		let choice: PlanChoice;
		for (;;) {
			choice = await whileWaiting(ctx, () =>
				selectPlanAction(ctx, {
					options: planOptions,
					rowColors: { [planOptions.indexOf(PLAN_AGENTIC)]: MODES.agentic.color },
					commandSegments,
					signal,
					initialFeedback: draft,
					initialRow: row,
					notice,
					isModeShortcut,
					...(own === undefined ? {} : { automatic: own.automatic, recheck: own.recheck, planText: sanitizeForTerminal(plan) }),
				}),
			);
			if (choice.kind === "mode-switch") {
				// The selector replaces pi's editor, so the shortcut never reaches the global handler: cycle here.
				// announce: false — the superseded result below tells the model, like the approve path.
				switchMode(nextMode(), ctx, { announce: false });
				// refused (a subagent child's mode is fixed): back to the review, draft and row intact
				if (modeState.current === "plan") {
					draft = choice.feedback;
					row = choice.row;
					continue;
				}
				break;
			}
			if (choice.kind !== "edit") break;
			draft = choice.feedback;
			row = choice.row;
			notice = undefined;
			const revised = await withDialogLock(ctx, () => ctx.ui.editor("Edit plan", plan), signal);
			if (signal?.aborted) return abortResult();
			// the external editor strips a trailing newline: compare without it, or every round trip counts as an edit
			if (revised !== undefined && revised.trimEnd() !== plan.trimEnd()) {
				try {
					writeFileSync(planFile, `${revised.trim()}\n`);
					plan = revised.trim();
					edited = true;
					notice = "Plan updated";
					onUpdate?.({ content: [{ type: "text", text: "Waiting for approval…" }], details: snapshot("pending") });
				} catch (error) {
					ctx.ui.notify(`Could not save the edited plan: ${(error as Error).message}`, "error");
				}
			}
		}

		// the mode may have been switched while the selector was open: do not undo that
		if (modeState.current !== "plan") {
			return result(
				`The mode changed to ${modeState.current} while the plan was being reviewed, so the plan was neither approved nor rejected. Do not call ${EXIT_PLAN_TOOL} again. Follow the ${modeState.current} mode instructions and continue the user's task; the plan file is ${planFile}.`,
				false,
				snapshot("superseded"),
			);
		}

		const commandList = planned.map((p) => p.join(" "));
		if (choice.kind === "approve") {
			const { target, withCommands = false } = rows[choice.row] ?? { target: "default" as const };
			const feedback = choice.feedback;
			logPlanApproval(
				pi,
				toolCallId,
				telemetryOptions,
				planOptions[choice.row] ?? null,
				feedback !== undefined
					? "execute-manual-feedback"
					: target !== "default"
						? `execute-${target}`
						: withCommands
							? "execute-manual-commands"
							: "execute-manual",
				withCommands ? commandList : [],
				feedback,
			);
			if (withCommands) {
				rememberForSession(planned.map((tokens) => ({ tokens, exact: false })));
				ctx.ui.notify(
					sanitizeForTerminal(
						`Allowed for this session: ${commandList.join(", ")}\nThis also runs without asking in plan mode; /permissions lists them.`,
					),
					"warning",
				);
			}
			// The tool result tells the model; no separate announcement
			applyMode(target, ctx, { announce: false });
			noteChildLane(target, ctx);
			ctx.ui.notify(`Mode: ${MODES[target].badge} · executing plan`, "info");
			// the plan is always echoed: it was built from incremental edits that compaction can lose
			const echoed = plan.length > PLAN_ECHO_LIMIT ? `${plan.slice(0, PLAN_ECHO_LIMIT)}\n…(truncated; see the plan file)` : plan;
			return result(
				`Plan approved by the user. Plan mode is over and its restrictions no longer apply: start executing the plan now. Work through its checkbox steps in order, ticking each off in the plan file (${planFile}) as you finish it, then summarize. ${APPROVED_MODE_NOTE[target]}${withCommands ? ` Pre-approved for this session: ${commandList.join(", ")}.` : ""}\n\n## Approved plan${edited ? " (the user edited it)" : ""}:\n${echoed}`,
				false,
				snapshot("approved", { target, ...(feedback === undefined ? {} : { feedback }) }),
				{
					more: [
						...(feedback === undefined ? [] : [`The user's note on this plan: ${feedback}`]),
						// no mode message is sent on approval, and agentic has rules the model must know before its first block
						...(target === "agentic" ? [modeMessageText()] : []),
					],
				},
			);
		}
		if (choice.kind === "feedback") {
			logPlanApproval(pi, toolCallId, telemetryOptions, PLAN_KEEP, "keep-planning", commandList, choice.text);
			// A note is often a question ("where is the plan?", "why X?") rather than an
			// edit request; forbidding text made the model edit the file to answer it and
			// then get stuck. Say both moves, and keep the review open either way.
			return result(
				`The user sent the plan back with a note; plan mode is still active. Their note:\n${choice.text}\nIf it asks for a change, edit the plan file ${planFile} to make it. If it asks to see or explain something, answer that in text, briefly and in your own words (the plan is rendered above; the file is ${planFile}). Then call ${EXIT_PLAN_TOOL} again whatever you did: the review stays open until the user approves or declines, and ending your turn with a plan nobody approved leaves the work undone.`,
				false,
				snapshot("kept-planning", { feedback: choice.text }),
			);
		}
		if (choice.kind === "abort") {
			own?.onDraft(choice.feedback ?? draft);
			return abortResult();
		}
		// Esc: the turn ends (terminate), so the model cannot barrel on or loop on the tool
		logPlanApproval(pi, toolCallId, telemetryOptions, null, "rejected", commandList);
		return result(PLAN_REJECTED_TEXT, false, snapshot("rejected"), { terminate: true });
	}

	pi.registerTool({
		name: EXIT_PLAN_TOOL,
		label: "Exit plan mode",
		description:
			'Ask the user to approve the plan in the plan file; on approval plan mode ends and you execute it. Write the plan file first: this tool takes no plan text and reads the file. The user sees the file rendered in full, so do not repeat it in your reply. This tool is how you ask "is this plan okay?"; never ask that in text. Use it only for a change to implement, not for a question or explanation (answer those directly).',
		parameters: Type.Object({
			commands: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'Short command lines execution will run (e.g. ["npm test", "make build"]), never file contents or scripts. The user can pre-approve them for the session; read-only, dangerous and privileged ones are ignored. Omit if unsure.',
				}),
			),
		}),
		executionMode: "sequential",
		defaultActive: false,
		// the row is the plan: a header that tracks the outcome, then the plan as Markdown (plan-approval.ts).
		// It paints its own background, so pi's pending/success/error shell is skipped
		renderShell: "self",
		renderCall() {
			return new Text("", 0, 0);
		},
		renderResult(result, _options, theme, context) {
			const details = asPlanDetails(result.details);
			if (details === undefined) {
				// an abort or ctrl+c while the selector was open leaves no details: show the text
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				const previous = context.lastComponent instanceof Text ? context.lastComponent : undefined;
				const component = previous ?? new Text("", 1, 1, (line) => theme.bg("toolPendingBg", line));
				component.setText(theme.fg("dim", sanitizeForTerminal(text)));
				return component;
			}
			if (context.lastComponent instanceof PlanView) {
				context.lastComponent.update(details, theme);
				return context.lastComponent;
			}
			return new PlanView(details, theme);
		},
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// pi-cc-extensions folds this tool's row into one line when another call is next to it
			const apart = ccExtensionsLoaded(pi.getCommands());
			const reviewed = await reviewPlan(
				toolCallId,
				params,
				signal,
				(update) => {
					if (!apart || update.details === undefined) return onUpdate?.(update);
					showPlanRow(toolCallId, update.details);
					onUpdate?.({ ...update, details: { ...update.details, apart } });
				},
				ctx,
			);
			if (reviewed.details === undefined) return reviewed;
			onReviewed(reviewed.details.outcome);
			if (!apart) return reviewed;
			endPlanRow(toolCallId, reviewed.details);
			return { ...reviewed, details: { ...reviewed.details, apart } };
		},
	});

	pi.registerFlag(BUILTIN_TOOLS_FLAG, {
		description: "Activate pi's built-in grep/find/ls tools (default: search with rtk in bash)",
		type: "boolean",
		default: false,
	});

	return { reviewPlan };
}
