/** Asks of background children, and the channels to children. */

import { type ExtensionContext, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import type { PathContext } from "../bash/scan.ts";
import type { Decision } from "../rules/types.ts";
import { childModeFor, registerChildMode } from "../subagents-bridge.ts";
import { type AskRequest, askDirFor } from "../ask-mailbox.ts";
import {
	stricterMode,
	backgroundChildMode,
	type Verdict,
	type ServerEvent,
	startAskServer,
	askTtlMs,
	badgeText,
	type AskServerOptions,
} from "../ask-server.ts";
import { withDialogLock, isDialogLocked } from "../dialog-lock.ts";
import { permissionDialog } from "../dialog.ts";
import { backgroundAsksEnabled } from "../config.ts";
import { childCwdProblem } from "../child-cwd.ts";
import { acceptedChildScratch } from "../ask-server.ts";
import { registerUiRelay } from "../ui-relay.ts";
import { type DialogTitle, titleFromPlain, prefixTitle } from "../title.ts";
import { logDecision, logRemoteMode, type ChoiceOutcome, logChoice, targetOf } from "../telemetry.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { askHint, WAITING_MESSAGE, type AskUI, type AskSubject, ASKS_STATUS_KEY, type Pattern, type ToolCallBlock } from "./shared.ts";
import { attention } from "./pure.ts";
import type { ModeState, AsksState, GrantedState, SettingsState } from "./state.ts";
import type { SessionGitRules } from "../session-grants.ts";

export interface RemoteAsksDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	askServerSeams: Pick<AskServerOptions, "setTimer" | "now" | "alive" | "ttlMs"> | undefined;
	modeState: Pick<ModeState, "current">;
	asksState: Pick<AsksState, "bridge" | "relayReg" | "ctx" | "server">;
	grantState: GrantedState;
	settingsState: Pick<SettingsState, "config">;
	decide: (call: ToolCall, ctx: ExtensionContext, subject?: AskSubject) => Decision;
	unattended: () => boolean;
	/** Lists a call a subagent was refused because this session is in agentic mode. */
	recordBlocked: (call: ToolCall, decision: Decision, why: string, label: string) => { id: string; repeated: boolean };
	pathContext: (ctx: ExtensionContext, subject?: AskSubject) => PathContext;
	realCwdOf: (cwd: string) => string;
	/** This session's own scratch dir, when it has one (a claim of it is dropped). */
	ownScratchDir: () => string | undefined;
	ownGrants: (cwd: string | undefined) => SessionGitRules;
	syncGrants: () => void;
	addReadDirs: (dirs: readonly string[]) => void;
	addGitRepos: (roots: readonly string[]) => void;
	addRunDirs: (dirs: readonly string[]) => void;
	addSecretCalls: (keys: readonly string[]) => void;
	addFetchHosts: (hosts: readonly string[]) => void;
	addToolGrant: (key: string) => void;
	rememberForSession: (patterns: readonly Pattern[]) => void;
	refreshStatus: (ctx: ExtensionContext) => void;
	syncWorkingMessage: (ctx: ExtensionContext, force?: boolean) => void;
	runModeShortcut: (data: string, ctx: ExtensionContext) => boolean;
	ask: (
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject?: AskSubject,
		recheck?: () => boolean,
	) => Promise<ToolCallBlock | undefined>;
}

export function createRemoteAsks({
	pi,
	childMode,
	askServerSeams,
	modeState,
	asksState,
	grantState,
	settingsState,
	decide,
	unattended,
	recordBlocked,
	pathContext,
	realCwdOf,
	ownScratchDir,
	ownGrants,
	syncGrants,
	addReadDirs,
	addGitRepos,
	addRunDirs,
	addSecretCalls,
	addFetchHosts,
	addToolGrant,
	rememberForSession,
	refreshStatus,
	syncWorkingMessage,
	runModeShortcut,
	ask,
}: RemoteAsksDeps) {
	/**
	 * Parent only: make subagent children follow the current mode. Re-registers
	 * when the child mode changed; no registration (registry unusable, or the
	 * session already has someone else's) leaves the `subagent` tool denied.
	 */
	function syncBridge(ctx: ExtensionContext): void {
		if (childMode !== undefined) return;
		const wanted = childModeFor(modeState.current, settingsState.config.subagentsFollowAuto);
		if (asksState.bridge?.childMode === wanted && asksState.bridge.isCurrent()) return;
		asksState.bridge?.dispose();
		asksState.bridge = undefined;
		try {
			asksState.bridge = registerChildMode(ctx.sessionManager.getSessionId(), wanted);
		} catch {
			// no session id: stays unregistered
		}
	}

	async function whileWaiting<T>(ctx: ExtensionContext, run: () => Promise<T>): Promise<T> {
		if (!ctx.hasUI) return run();
		ctx.ui.setWorkingMessage(WAITING_MESSAGE);
		try {
			return await run();
		} finally {
			syncWorkingMessage(ctx, true); // back to the mode-bearing text, or pi's default
		}
	}

	function ctxUi(ctx: ExtensionContext): AskUI {
		return {
			dialog: (title, preview, options, escLabel, recheck) =>
				permissionDialog(ctx, title, preview, options, escLabel, undefined, (data) => runModeShortcut(data, ctx), recheck),
			input: (title) => withDialogLock(ctx, () => ctx.ui.input(title, undefined, { signal: ctx.signal }), ctx.signal),
			notify: (message, type) => ctx.ui.notify(message, type),
		};
	}

	/**
	 * Parent only: publish this session's UI for its in-process subagent
	 * children (a child has none, so its asks are relayed here). Re-registered
	 * per session — the captured context changes — and removed at shutdown.
	 * Children never host a relay.
	 */
	function syncRelay(ctx: ExtensionContext): void {
		if (childMode !== undefined) return;
		asksState.relayReg?.dispose();
		asksState.relayReg = undefined;
		if (!ctx.hasUI) return;
		asksState.relayReg = registerUiRelay({
			version: 1,
			sessionId: ctx.sessionManager.getSessionId(),
			async select(request) {
				attention(ctx, "pi: permission needed");
				return whileWaiting(ctx, () => {
					// the child's signal closes the dialog when its run is cancelled
					const signal = request.signal ?? ctx.signal;
					const title: DialogTitle =
						request.lines !== undefined ? { lines: request.lines, plain: request.title } : titleFromPlain(request.title);
					// the mode shortcut cycles this (the parent's) mode: the child's ask is unaffected, and the child's own mode is fixed
					return permissionDialog(
						ctx,
						title,
						request.preview,
						[...request.options],
						request.escLabel ?? "reject",
						signal,
						(data) => runModeShortcut(data, ctx),
						request.recheck,
					);
				});
			},
			async input(request) {
				attention(ctx, "pi: permission needed");
				const signal = request.signal ?? ctx.signal;
				return whileWaiting(ctx, () => withDialogLock(ctx, () => ctx.ui.input(request.title, undefined, { signal }), signal));
			},
			notify: (message, type) => ctx.ui.notify(message, type ?? "info"),
			sessionRules: () => ownGrants(ctx.cwd),
			grantReadDirs: (dirs) => addReadDirs(dirs),
			grantFetchHosts: (hosts) => addFetchHosts(hosts),
			grantGitRepos: (roots) => addGitRepos(roots),
			grantRunDirs: (dirs) => addRunDirs(dirs),
			grantSecretCalls: (keys) => addSecretCalls(keys),
			grantLoopGlobs: () => {
				grantState.grants.allowLoopGlobs();
				syncGrants();
			},
			grantPythonWhile: () => {
				grantState.grants.allowPythonWhile();
				syncGrants();
			},
			grantTool: (key) => addToolGrant(key),
			noteBlocked: recordBlocked,
			rememberSession: (patterns) => rememberForSession(patterns),
			setSessionFlag: (flag) => {
				if (flag === "edits") grantState.edits = true;
				else grantState.grants.allowOutsideReads();
				syncGrants();
				refreshStatus(ctx);
			},
		});
	}

	/**
	 * The mode this parent judges a background child's request in: the mode its own entry file would
	 * pick, or the mode the child says it runs in when that is stricter (it may have fallen back).
	 */
	function bgChildMode(request: AskRequest): ChildMode {
		return stricterMode(
			backgroundChildMode(modeState.current, { ...settingsState.config, backgroundAsks: backgroundAsksEnabled(settingsState.config) }),
			request.childMode,
		);
	}

	/** A background request as a subject: the child's mode and cwd, this session's grants and UI. Never carries the
	 * claimed scratch dir: every verdict is judged exactly as before this field existed, so no claim can loosen what
	 * runs unasked (an accepted "own dir" would put removals, `mv` sources and plan-mode writes into every keeper
	 * dir of this user; see askRemote for the one place a claim is used). */
	function remoteSubject(
		request: AskRequest,
		mode: ChildMode,
		extra: { ui?: AskUI; signal?: AbortSignal; receivedAt?: number } = {},
	): AskSubject {
		const cwd = realCwdOf(request.cwd);
		return {
			mode,
			child: true,
			cwd,
			scratchDir: undefined,
			planFile: undefined,
			relay: undefined, // grants go straight to this session
			ui: extra.ui,
			signal: extra.signal,
			remote: { label: sanitizeForTerminal(request.childLabel), receivedAt: extra.receivedAt ?? Date.now() },
		};
	}

	/**
	 * How a background child's request is judged. The request is untrusted: only its call and cwd are used, and its
	 * mode only to be stricter (bgChildMode). decide() applies what an in-process child would get: this session's
	 * grants and the project rules of the request's cwd, but no exact-command or workflow grants. A cwd outside this
	 * session's project is locked out, as cwdProblem() (lane.ts) does for a child.
	 */
	function remoteDecision(request: AskRequest, ctx: ExtensionContext, subject: AskSubject): Decision {
		const call: ToolCall = { toolName: request.call.toolName, input: request.call.input };
		const decided = decide(call, ctx, subject);
		const problem = childCwdProblem(subject.cwd, ctx.cwd);
		const lockedOut =
			problem !== undefined &&
			!(decided.action === "allow" && (decided.rule?.match === "childSession" || decided.rule?.match === "subagentArtifact"));
		return lockedOut ? { action: "deny", rule: { tools: [call.toolName], match: "childCwdLocked", action: "deny" } } : decided;
	}

	/** The ask server's judge: allow and deny are answered without a dialog. */
	function judgeRemote(request: AskRequest): Verdict {
		const ctx = asksState.ctx;
		const mode = bgChildMode(request);
		if (ctx === undefined) return { action: "deny", mode, matcher: null };
		const subject = remoteSubject(request, mode);
		const decision = remoteDecision(request, ctx, subject);
		const blocks = decision.action === "ask" && unattended();
		if (blocks) {
			const call: ToolCall = { toolName: request.call.toolName, input: request.call.input };
			const why = askHint(decision.rule?.match, commandOf(call.input), pathContext(ctx, subject), decision.detail) ?? "It needs approval.";
			recordBlocked(call, decision, why, sanitizeForTerminal(request.childLabel));
		}
		return {
			action: blocks ? "deny" : decision.action,
			mode,
			matcher: decision.rule?.match ?? null,
			...(request.childMode !== mode ? { claimed: request.childMode } : {}),
		};
	}

	/**
	 * The ask server's dialog for a request judged "ask": the same dialog, options and grants as an
	 * in-process child's relayed ask (ask()), titled with the child's label. Approving applies the
	 * grant to this session (rememberForSession, addReadDirs, ... each end in syncGrants) before the
	 * server replies; No or Esc denies this call only.
	 */
	async function askRemote(request: AskRequest, signal: AbortSignal, receivedAt: number): Promise<"allow" | "deny"> {
		const ctx = asksState.ctx;
		if (ctx === undefined) return "deny";
		const prefix = `Background subagent ${sanitizeForTerminal(request.childLabel)}:`;
		const ui: AskUI = {
			dialog: (title, preview, options, escLabel, recheck) =>
				permissionDialog(
					ctx,
					prefixTitle(`${prefix} `, title),
					preview,
					options,
					escLabel,
					signal,
					(data) => runModeShortcut(data, ctx),
					recheck,
				),
			input: (title) => withDialogLock(ctx, () => ctx.ui.input(`${prefix} ${title}`, undefined, { signal }), signal),
			notify: (message, type) => ctx.ui.notify(message, type),
		};
		const subject = remoteSubject(request, bgChildMode(request), { ui, signal, receivedAt });
		const decision = remoteDecision(request, ctx, subject);
		if (decision.action !== "ask") return decision.action;
		const call: ToolCall = { toolName: request.call.toolName, input: request.call.input };
		// a dialog opened first may have just granted this call: judge again and skip the dialog then
		const recheck = (): boolean => {
			const again = remoteDecision(request, ctx, subject);
			if (again.action !== "allow") return false;
			logDecision(pi, "redecide", request.id, call, subject.mode, again);
			return true;
		};
		// the claim reaches the dialog's reasons only: the segments that touch the child's verified scratch read as they
		// did where the child judged them, so the ask names only the blockers that are real. scratchDir stays undefined,
		// so the verdicts above, the recheck, the offers and the re-decision after a grant inside ask() all judge as if
		// the field did not exist; an unverified claim is dropped and the dialog reads as today's.
		const explainScratchDir = acceptedChildScratch(request, { childCwd: subject.cwd, parentCwd: ctx.cwd, ownScratch: ownScratchDir() });
		const explained: AskSubject = explainScratchDir === undefined ? subject : { ...subject, explainScratchDir };
		const verdict = await ask(call, decision, ctx, request.id, explained, recheck);
		return verdict === undefined ? "allow" : "deny";
	}

	/** Telemetry for what the ask server settled without a dialog of its own. */
	function logRemote({ kind, request, verdict, waitMs }: ServerEvent): void {
		const mode = verdict?.mode ?? bgChildMode(request);
		if (kind === "clamped") {
			logRemoteMode(pi, request.id, request.childMode, mode);
			return;
		}
		const outcome: ChoiceOutcome =
			kind === "auto-allow"
				? "remote-auto-allow"
				: kind === "auto-deny"
					? "remote-auto-deny"
					: kind === "parent-gone"
						? "parent-gone"
						: kind === "asks-off"
							? "asks-off"
							: kind === "cancelled" || kind === "dropped"
								? "remote-cancelled"
								: "remote-denied";
		const call: ToolCall = { toolName: request.call.toolName, input: request.call.input };
		logChoice(pi, {
			toolCallId: request.id,
			tool: call.toolName,
			mode,
			target: targetOf(call),
			matcher: verdict?.matcher ?? null,
			options: { primary: [], secondary: [] },
			choice: null,
			outcome,
			waitMs,
			via: "background",
		});
	}

	/** Parent only: (re)start the server for this session's mailbox; any earlier one is stopped and its pending requests denied. */
	function startAsks(ctx: ExtensionContext): void {
		// turning asks off says why to the waiting children; any other restart is the session's end
		stopAsks(backgroundAsksEnabled(settingsState.config) ? undefined : "asks-turned-off");
		if (childMode !== undefined) return;
		// nobody to answer (pi -p, json mode): write no heartbeat, so children see no listening parent and fall back at launch
		if (!ctx.hasUI) return;
		// no server, no heartbeat: children then deny at once instead of waiting for a parent that will not answer
		if (!backgroundAsksEnabled(settingsState.config)) return;
		let dir: string;
		try {
			dir = askDirFor(getAgentDir(), ctx.sessionManager.getSessionId());
		} catch {
			return; // no session id: no mailbox
		}
		asksState.ctx = ctx;
		const current = (): ExtensionContext => asksState.ctx ?? ctx;
		asksState.server = startAskServer({
			ttlMs: () => askTtlMs(settingsState.config.backgroundAskTimeoutMs), // read per poll: /keeper can change it while asks wait
			...askServerSeams,
			dir,
			judge: judgeRemote,
			ask: askRemote,
			hasUI: () => current().hasUI,
			isIdle: () => current().isIdle(),
			// getEditorText is optional here: a pi without it counts as an empty editor
			editorEmpty: () => (current().ui.getEditorText?.() ?? "").trim() === "",
			dialogBusy: isDialogLocked,
			popup: () => settingsState.config.backgroundAskPopup,
			attention: () => attention(current(), "pi: permission needed"),
			badge: (count) => {
				if (current().hasUI) current().ui.setStatus(ASKS_STATUS_KEY, count > 0 ? badgeText(count) : undefined);
			},
			onEvent: logRemote,
			warn: (message) => {
				if (current().hasUI) current().ui.notify(sanitizeForTerminal(`pi-keeper: ${message}`), "warning");
			},
		});
	}

	/**
	 * Deny what is pending, close its dialogs, stop polling: "parent-session-ended" when the session ends, or
	 * "asks-turned-off" when background asks are turned off (startAsks passes it on that restart).
	 */
	function stopAsks(reason?: "asks-turned-off"): void {
		asksState.server?.stop(reason);
		asksState.server = undefined;
		asksState.ctx = undefined;
	}

	return { syncBridge, whileWaiting, ctxUi, syncRelay, startAsks, stopAsks };
}
