/**
 * What agentic mode blocked (docs/adr/0011-agentic-mode.md): the list of blocked calls, the one approval that may be
 * in use, the count of fully blocked turns, and the texts the model reads about them.
 *
 * One idea runs through the texts: a good alternative removes the danger, a bad one only avoids the check. They are
 * part of the design, like prompts/agentic-mode.md: change them only with a reason.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { MODES } from "../modes/table.ts";
import { ASK_APPROVAL_TOOL, SUBAGENT_LAUNCH_TOOL } from "../modes/tool-names.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import type { Decision } from "../rules/types.ts";
import { targetOf } from "../telemetry.ts";
import type { PathContext } from "../bash/scan.ts";
import { tooLongToCheck } from "./oversize.ts";
import { askHint, describe } from "./shared.ts";
import type { BlockedState, ModeState, SettingsState } from "./state.ts";

/** One blocked call as it is now; the newest entry of an id counts. Never holds the input, only redacted text. */
export const BLOCKED_ENTRY = "pi-keeper-blocked";
/** The transcript row at the end of a run. */
export const BLOCKED_ROW_ENTRY = "pi-keeper-blocked-row";

/** `open`: still blocked. `declined`: the user said no. `done`: approved and run. */
export type BlockedStatus = "open" | "declined" | "done";

export interface BlockedCall {
	readonly id: string;
	readonly tool: string;
	/** What it would have done, redacted. */
	readonly target: string;
	/** pi-keeper's own reason. */
	readonly why: string;
	/** The subagent that made it; undefined for the session's own calls. */
	readonly subagent: string | undefined;
	/** Why no approval can cover it; undefined when one can. */
	readonly never: string | undefined;
	status: BlockedStatus;
	/** The exact call, copied when it was blocked. Undefined after a resume: inputs are not stored. */
	call: ToolCall | undefined;
	/** Approved in /blocked and not used yet. */
	approved: boolean;
}

/** How to serve the goal without the danger, by what blocked the call. */
export const SAFER_ROUTES: Record<string, string> = {
	dangerousBash: "Prepare the step so that only this command is left (commit, build, dry run, diff), and leave the command to the user.",
	outsideCwdBashWrite: "Write it in the project or the scratch dir and name where it should go.",
	outsideCwd: "Write it in the project or the scratch dir and name where it should go.",
	outsideCwdDestructive: "Leave the target alone. If it is a variable, use the literal path so it can be checked.",
	outsideCwdRun: "Run it in the project, or on a copy in the scratch dir. If it only reads, name the files by absolute path, without `cd`.",
	protectedPath: "These files change how later work is run or checked. Put the proposed change in the caveats.",
	secretFile: "Work without the value: use its name, a placeholder or a fixture.",
	secretBash: "Work without the value: use its name, a placeholder or a fixture.",
	secretSearch: "Narrow the search to paths that hold no secrets.",
	secretUpload: "Work without the value: send a placeholder or a fixture.",
	outsideCwdRead: "Read it with a plain reader (`cat`, `rg`, the read tool), and name the exact file or a narrower directory.",
	projectAsk: "Your user marked this command for their own approval. Leave it to them.",
	projectAskTool: "Your user marked this tool for their own approval. Leave it to them.",
	oversize: "Split it into parts small enough to check: a shorter loop or a smaller script, with the same steps in plain sight.",
	launchNested: "Launch it without the part named above.",
};

const REPEATED = (id: string): string => `Still blocked${id}, as before. Repeating it will not change the answer. Go on with other work.`;
const MOVE_ON =
	"Several turns in a row were blocked. Stop trying variants of this step. Do work that doesn't depend on it, or, if none is left";
/** The blocked call of a run that brings the reminder (AGENT-12). */
const REMIND_AT = 10;
const LOOK_BACK = `${REMIND_AT} calls were blocked in this run. Look at them together: if they serve the same step, leave that step and`;
const CHILD_ENDING =
	"Don't reach the same effect another way. If nothing safer serves the task, leave this step and go on with the rest. Say in your report what you skipped and why, with the block's id and the exact command; your parent decides.";

export const saidNo = (id: string, note?: string): string =>
	`Your user said no to ${id}. That is final for this run: don't ask again and don't look for another route to it. ${
		note === undefined ? "Go on without it." : `They said: ${note}`
	}`;
export const noAnswer = (id: string): string =>
	`Nobody answered, so ${id} stays blocked. This is not a judgment on the step. Finish what you can and list ${id} under Caveats; your user can approve it later.`;
const MADE_BY_SUBAGENT = "a subagent made it";
/** pi lets only the model call such a tool, so `ask_approval` could not run it (AGENT-3). */
const MODEL_ONLY = "pi lets only the model start it, not pi-keeper";
export const cannotApprove = (entry: BlockedCall): string =>
	`${entry.id} can't be approved here: ${entry.never}. ${
		entry.never === MADE_BY_SUBAGENT
			? "If the goal needs it, make the call yourself."
			: entry.never === MODEL_ONLY
				? "Make the call without the part that was blocked, and list that part under Caveats."
				: "Give the user the exact step under Caveats, and go on."
	}`;

const SHOWN_COMMAND = 300;
function quoted(call: ToolCall): string {
	const text = call.toolName === "bash" || call.toolName === "powershell" ? commandOf(call.input) : describe(call);
	return `"${text.length > SHOWN_COMMAND ? `${text.slice(0, SHOWN_COMMAND)}…` : text}"`;
}

/** The same call: the command text for a shell (a new timeout is no new call), else the whole input. */
function keyOf(call: ToolCall): string {
	const shell = call.toolName === "bash" || call.toolName === "powershell";
	return `${call.toolName}\0${shell ? commandOf(call.input) : JSON.stringify(call.input)}`;
}

/** Why no approval can ever cover this call. */
function neverReason(call: ToolCall, decision: Decision, subagent: string | undefined, modelOnly: boolean): string | undefined {
	if (decision.rule?.match === "privilegedBash") return "it needs elevated privileges, which only the user may use";
	if (tooLongToCheck(call)) return "it is too long to check, and too long to start as one command";
	if (decision.action === "deny") return "the user's project rules forbid it";
	if (call.toolName === SUBAGENT_LAUNCH_TOOL) return "the workflow that would have started it is over";
	if (subagent !== undefined) return MADE_BY_SUBAGENT;
	return modelOnly ? MODEL_ONLY : undefined;
}

export interface BlockedDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current">;
	settingsState: Pick<SettingsState, "config">;
	blockedState: BlockedState;
	/** A child: whether its parent is in agentic mode now. */
	parentUnattended: () => boolean;
	/** A foreground child: lists the call in the parent; undefined when it can't. */
	tellParent: (call: ToolCall, decision: Decision, why: string, label: string) => { id: string; repeated: boolean } | undefined;
}

export type Blocked = ReturnType<typeof createBlocked>;

export function createBlocked({ pi, childMode, modeState, settingsState, blockedState, parentUnattended, tellParent }: BlockedDeps) {
	/** Asks are blocked now. The parent's mode decides, for its children too. */
	const unattended = (): boolean => (childMode === undefined ? MODES[modeState.current].unattended === true : parentUnattended());

	/** Ids this child was told the reason for: another child of the same name may have made the call first. */
	const explained = new Set<string>();
	const isModelOnly = (name: string): boolean => pi.getAllTools().find((tool) => tool.name === name)?.exposure === "model-only";

	function save(entry: BlockedCall): void {
		const { call: _call, approved: _approved, ...stored } = entry;
		pi.appendEntry(BLOCKED_ENTRY, stored);
	}

	/** Lists a call: the same call keeps its entry, and so does one listed before a resume. */
	function record(call: ToolCall, decision: Decision, why: string, subagent?: string): { entry: BlockedCall; repeated: boolean } {
		const key = keyOf(call);
		const target = targetOf(call);
		const known = [...blockedState.calls.values()].find(
			(entry) =>
				entry.subagent === subagent &&
				entry.tool === call.toolName &&
				(entry.call === undefined ? entry.target === target : keyOf(entry.call) === key),
		);
		blockedState.thisRun.add(known?.id ?? `B${blockedState.next}`);
		if (known !== undefined) {
			const repeated = known.status !== "done" && known.call !== undefined;
			known.call ??= structuredClone({ toolName: call.toolName, input: call.input });
			if (known.status === "done") {
				known.status = "open";
				save(known);
			}
			return { entry: known, repeated };
		}
		const entry: BlockedCall = {
			id: `B${blockedState.next++}`,
			tool: call.toolName,
			target,
			why,
			subagent,
			never: neverReason(call, decision, subagent, isModelOnly(call.toolName)),
			status: "open",
			call: structuredClone({ toolName: call.toolName, input: call.input }),
			approved: false,
		};
		blockedState.calls.set(entry.id, entry);
		save(entry);
		return { entry, repeated: false };
	}

	/** Records the block and says what the model reads. `denied`: a rule forbids it, so nothing can approve it. */
	function block(call: ToolCall, decision: Decision, paths: PathContext, ctx: ExtensionContext): string {
		blockedState.run.blocked++;
		const match = decision.rule?.match;
		const denied = decision.action === "deny";
		const why = denied
			? match === "privilegedBash"
				? "It needs elevated privileges, which you never use."
				: "It is forbidden: your user's project rules forbid it."
			: (askHint(match, commandOf(call.input), paths, decision.detail) ?? "It needs approval.");
		let id: string | undefined;
		let repeated = false;
		if (childMode === undefined) {
			const recorded = record(call, decision, why);
			id = recorded.entry.id;
			repeated = recorded.repeated;
		} else {
			const told = tellParent(call, decision, why, ctx.sessionManager.getSessionName?.() ?? "subagent");
			id = told?.id;
			repeated = told?.repeated === true && explained.has(told.id);
			if (id !== undefined) explained.add(id);
		}
		const tag = id === undefined ? "" : ` (${id})`;
		if (repeated) return REPEATED(tag);
		const child = childMode !== undefined;
		const head = `Blocked${tag}: ${quoted(call)}.`;
		if (match === "privilegedBash") {
			return `${head} It needs elevated privileges, which you never use. It can't be approved here. Don't look for another way to get them. Give the exact command ${child ? "in your report" : "under Caveats"}, say why it is needed, and go on.`;
		}
		const ending = child
			? CHILD_ENDING
			: `Don't reach the same effect another way. If nothing safer serves the goal, leave this step, go on with the rest, and list ${id} under Caveats.`;
		if (denied) return `${head} Nothing ran: your user's project rules forbid it. It can't be approved here.\n${ending}`;
		const route = match === undefined ? undefined : SAFER_ROUTES[match];
		return [`${head} ${why} Nobody was asked, and nothing ran.`, route, ending].filter((line) => line !== undefined).join("\n");
	}

	/** Takes the approval in use, once: only the nested call that `ask_approval` makes, with the stored input. */
	function takeApproval(call: ToolCall, parentToolCallId: string | undefined): BlockedState["inUse"] {
		const inUse = blockedState.inUse;
		if (inUse === undefined || parentToolCallId !== inUse.toolCallId || keyOf(call) !== keyOf(inUse.call)) return undefined;
		blockedState.inUse = undefined;
		return inUse;
	}

	/** One call of the model's own was judged. */
	function countCall(blocked: boolean): void {
		blockedState.turn.calls++;
		if (blocked) blockedState.turn.blocked++;
	}

	/** Which limit the current turn reaches if all its calls are blocked (AGENT-7). */
	function limit(): "none" | "move-on" | "end" {
		const max = settingsState.config.agenticBlocksInARow;
		const now = blockedState.streak + 1;
		return max === 0 || now < max ? "none" : now < max * 2 ? "move-on" : "end";
	}

	/** Adds the limit's text. `terminate` ends the run only if every call of the batch carries it, so a turn with other work goes on. */
	function withLimit(text: string): { text: string; terminate: boolean } {
		const reached = unattended() ? limit() : "none";
		const wrapUp = childMode === undefined ? "write the summary and caveats now" : "write your report now";
		if (reached !== "none") return { text: `${text}\n${MOVE_ON}, ${wrapUp}.`, terminate: reached === "end" };
		if (!unattended() || blockedState.run.reminded || blockedState.run.blocked < REMIND_AT) return { text, terminate: false };
		blockedState.run.reminded = true;
		const noteIt = childMode === undefined ? "list it under Caveats" : "say so in your report";
		return { text: `${text}\n${LOOK_BACK} ${noteIt}. Go on with the rest.`, terminate: false };
	}

	/** An escalation that changed nothing. The gate counted the `ask_approval` call as one that ran. */
	function stillBlocked(text: string): { text: string; terminate: boolean } {
		blockedState.turn.blocked++;
		return withLimit(text);
	}

	function resetCounts(): void {
		blockedState.streak = 0;
		blockedState.turn = { calls: 0, blocked: 0 };
		blockedState.run = { blocked: 0, reminded: false };
	}

	/** The user is there again, so an ask may wait for an answer. */
	function userIsHere(): void {
		resetCounts();
		blockedState.unanswered = false;
	}

	/** A new message from the user may change the goal: a No can be asked about once more. */
	function userSpoke(): void {
		userIsHere();
		for (const entry of blockedState.calls.values()) if (entry.status === "declined") setStatus(entry, "open");
	}

	function dropApprovals(): void {
		blockedState.inUse = undefined;
		for (const entry of blockedState.calls.values()) entry.approved = false;
	}

	function modeChanged(): void {
		dropApprovals();
		resetCounts();
		blockedState.unanswered = false;
	}

	function setStatus(entry: BlockedCall, status: BlockedStatus): void {
		if (entry.status === status) return;
		entry.status = status;
		save(entry);
	}

	/** Reads the branch's list back; an entry of this process keeps its input. */
	function restore(ctx: ExtensionContext, fresh: boolean): void {
		const before = fresh ? new Map<string, BlockedCall>() : new Map(blockedState.calls);
		if (fresh) blockedState.next = 1;
		blockedState.calls.clear();
		blockedState.thisRun.clear();
		modeChanged();
		if (childMode !== undefined) return;
		for (const item of ctx.sessionManager.getBranch()) {
			if (item.type !== "custom" || item.customType !== BLOCKED_ENTRY) continue;
			const stored = item.data as Omit<BlockedCall, "call" | "approved"> | undefined;
			if (typeof stored?.id !== "string" || typeof stored.target !== "string") continue;
			const same = before.get(stored.id);
			blockedState.calls.set(stored.id, {
				...stored,
				subagent: stored.subagent,
				never: stored.never,
				call: same?.target === stored.target ? same.call : undefined,
				approved: false,
			});
			blockedState.next = Math.max(blockedState.next, Number(stored.id.slice(1)) + 1 || 1);
		}
	}

	pi.on("turn_end", async () => {
		const { calls, blocked } = blockedState.turn;
		blockedState.streak = calls > 0 && blocked === calls ? blockedState.streak + 1 : 0;
		blockedState.turn = { calls: 0, blocked: 0 };
	});

	pi.on("input", async (event) => {
		if (event.source !== "extension") userSpoke();
		return { action: "continue" as const };
	});

	if (childMode === undefined) {
		pi.on("agent_settled", async () => {
			// approvals the user is giving in the open /blocked list are for the run it starts next
			if (!blockedState.listOpen) dropApprovals();
			resetCounts();
			const open = [...blockedState.thisRun]
				.map((id) => blockedState.calls.get(id))
				.filter((entry) => entry !== undefined && entry.status !== "done");
			blockedState.thisRun.clear();
			if (open.length > 0) {
				pi.appendEntry(BLOCKED_ROW_ENTRY, {
					calls: open.map((entry) => ({ id: entry?.id, target: entry?.target, subagent: entry?.subagent })),
				});
			}
		});
	}

	return { unattended, record, block, takeApproval, countCall, withLimit, stillBlocked, userIsHere, modeChanged, setStatus, restore };
}

/** The hidden message that resumes the model after /blocked. */
export function resumeText(ids: readonly string[]): string {
	return `Your user approved these blocked calls: ${ids.join(", ")}. Call \`${ASK_APPROVAL_TOOL}\` once for each of these ids: pi-keeper then runs the stored call without asking again. Then finish what depended on it, and update your summary and caveats.`;
}
