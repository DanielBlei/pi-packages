/**
 * pi-keeper
 *
 * Permission modes for Pi, cycled with Ctrl+Shift+M (or Alt+M): default -> auto -> agentic -> plan -> default.
 *
 * - default: reads, read-only bash and read-only tools run; everything else asks
 * - auto:    everything runs, except dangerous commands, protected paths, secrets and paths outside the cwd, which ask
 * - agentic: like auto, but what auto asks about is blocked with a reason and listed (docs/adr/0011-agentic-mode.md)
 * - plan:    read-only allowlist; only the session plan file is writable; exit_plan_mode asks for approval
 *
 * Privilege escalation (sudo, su, doas, ...) is denied in every mode.
 * This file is wiring: it creates the state and connects the parts in keeper/. Rules and command lists live in
 * modes/, evaluation in rules/, command analysis in bash/.
 *
 * The model is told the mode by a hidden message, appended when it changes and steered on a mid-run switch; the
 * system prompt is constant (docs/adr/0008, "Why the prefix is frozen"; prompt-blocks.ts).
 *
 * pi-subagents children load this file through child-plan.ts, child-default.ts or child-auto.ts (registered by
 * subagents-bridge.ts) with `childMode` set: a fixed mode, no plan file, no UI of their own. Their asks reach the
 * parent's user through the UI relay (ui-relay.ts) or, from another process, its mailbox (ask-server.ts); otherwise
 * they are denied. `subagent` is denied unless that bridge works.
 */

import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CHILD_PROMPTS, CONTRACT, type ChildMode } from "./modes/prompts.ts";
import { BASH_SHELL_FACT } from "./prompt-blocks.ts";
import { MODE_NAMES, MODES } from "./modes/table.ts";
import type { ToolHints } from "./rules/types.ts";
import { skillDirsFromPrompt } from "./bash/outside-reads.ts";
import { sha256 } from "./project-rules/files.ts";
import type { AskParentOptions } from "./remote-relay.ts";
import type { AskServerOptions } from "./ask-server.ts";
import { createRtkRewriter } from "./rtk-rewrite.ts";
import { setPreviewTextColor } from "./dialog.ts";
import { loadConfig } from "./config.ts";
import { SessionGrants } from "./session-grant-store.ts";
import type { CrossSessionState } from "./keeper/state.ts";
import type { LaneState } from "./keeper/state.ts";
import type { SettingsState } from "./keeper/state.ts";
import type { RulebookState } from "./rulebook/state.ts";
import type { ProjectRulesState } from "./keeper/state.ts";
import type { ModeState } from "./keeper/state.ts";
import type { CallsState } from "./keeper/state.ts";
import type { RunState } from "./keeper/state.ts";
import type { GrantedState } from "./keeper/state.ts";
import type { PublicationState } from "./keeper/state.ts";
import type { ScratchState } from "./keeper/state.ts";
import type { AsksState } from "./keeper/state.ts";
import type { DialogsState } from "./keeper/state.ts";
import type { BlockedState } from "./keeper/state.ts";
import { createLane } from "./keeper/lane.ts";
import { createThinkingLevel } from "./keeper/thinking-level.ts";
import { createRulebookReview } from "./keeper/rulebook-review.ts";
import { createProjectReview } from "./keeper/project-review.ts";
import { createProjectSaves } from "./keeper/project-saves.ts";
import { createGrants } from "./keeper/grants.ts";
import { createCalls } from "./keeper/calls.ts";
import { createModeView } from "./keeper/mode-view.ts";
import { createModes } from "./keeper/mode.ts";
import { createPlanView } from "./keeper/plan-view.ts";
import { createSubjects } from "./keeper/subject.ts";
import { createRemoteAsks } from "./keeper/remote-asks.ts";
import { createDenials } from "./keeper/denials.ts";
import { createAsk } from "./keeper/ask.ts";
import { createBlocked } from "./keeper/blocked.ts";
import { registerAskApprovalTool } from "./keeper/ask-approval-tool.ts";
import { registerBlockedCommand } from "./keeper/blocked-command.ts";
import { findUiRelay } from "./ui-relay.ts";
import { createJudge } from "./keeper/judge.ts";
import { createPermissions } from "./keeper/permissions.ts";
import { createFlowSettings } from "./keeper/flow-settings.ts";
import { registerRenderers } from "./keeper/renderers.ts";
import { registerExitPlanTool } from "./keeper/exit-plan-tool.ts";
import { registerPlanFallback } from "./keeper/plan-fallback.ts";
import { registerModeCommands } from "./keeper/mode-commands.ts";
import { registerRulesCommand } from "./keeper/rules-command.ts";
import { registerPermissionsCommand } from "./keeper/permissions-command.ts";
import { registerKeeperCommand } from "./keeper/keeper-command.ts";
import { registerShortcuts } from "./keeper/shortcuts.ts";
import { dialogCheck, registerRuleProbe } from "./rulebook/probe-events.ts";
import { notifyRuleFiles } from "./rule-files-notice.ts";
import { rulebookElsewhere } from "./rulebook-owner.ts";
import { type DialogOwner, endDialogs } from "./dialog-lock.ts";
import { registerRulebookEvents } from "./rulebook/session-events.ts";
import { registerSessionEvents } from "./keeper/session-events.ts";
import { registerCallEvents } from "./keeper/call-events.ts";

/** Set in one session and read in others of the same process: one object per loaded copy of this module. */
const crossSession: CrossSessionState = { rewriter: null, runSystemPrompt: undefined, runSkillDirs: undefined, parentThinking: undefined };

/**
 * Short hash of the contract, every mode prompt and the bash-shell fact appended to pi's `<tools>` line, logged
 * once per session, so runs can be told apart after a prompt edit (also a prompt-cache event).
 */
const PROMPT_VERSION = sha256(
	[CONTRACT, ...MODE_NAMES.map((mode) => MODES[mode].prompt), ...Object.values(CHILD_PROMPTS), BASH_SHELL_FACT].join("\n"),
).slice(0, 12);

/** The skill directories named by `prompt`, recomputed only when the prompt text changes. */
function skillDirsOf(prompt: string): readonly string[] {
	if (crossSession.runSkillDirs?.prompt !== prompt) crossSession.runSkillDirs = { prompt, dirs: skillDirsFromPrompt(prompt) };
	return crossSession.runSkillDirs.dirs;
}

/** The current run's system prompt, or the harness's current one when no run has started yet. */
function currentSystemPrompt(ctx: ExtensionContext): string {
	if (crossSession.runSystemPrompt !== undefined) return crossSession.runSystemPrompt;
	try {
		return ctx.getSystemPrompt();
	} catch {
		// no prompt to read means no skill exemption: the read asks, which is the safe direction
		return "";
	}
}

/** Offered at run time and not in package.json: a template listed there cannot be withdrawn. */
const NEW_RULE_TEMPLATE = fileURLToPath(new URL("../prompt-templates/new-rule.md", import.meta.url));

/** Options of the child entry files (child-*.ts); pi itself calls the extension with just `pi`. */
export interface ExtensionOptions {
	/** Run as a pi-subagents child, forced into this mode. */
	childMode?: ChildMode;
	/** Test seams of the background-ask server: its timer, clock and pid check (parent only). */
	askServer?: Pick<AskServerOptions, "setTimer" | "now" | "alive" | "ttlMs">;
	/** Test seams of a background child's wait for its parent: poll interval, timeout and the parent liveness check. */
	remoteRelay?: Partial<Pick<AskParentOptions, "pollMs" | "timeoutMs" | "parentAlive">>;
}

/**
 * Set on globalThis by a child entry (child-*.ts). In a pi-subagents runner
 * process (PI_SUBAGENT_CHILD=1) pi also loads this package's index.ts as an
 * ambient extension when it is installed globally: that copy would gate the
 * child's calls a second time as a UI-less default-mode parent (denying
 * contact_supervisor, and every edit in a background-auto-fallback child). It stands
 * down while a child entry is loaded; without one it keeps gating (fail-closed).
 */
export const CHILD_GATE_KEY = Symbol.for("pi-keeper.child-gate.v1");

/** True for the ambient top-level copy in a runner process that has a child entry loaded. */
export function ambientCopyStandsDown(): boolean {
	return process.env.PI_SUBAGENT_CHILD === "1" && (globalThis as Record<symbol, unknown>)[CHILD_GATE_KEY] === true;
}

export default function keeperExtension(
	pi: ExtensionAPI,
	{ childMode, askServer: askServerSeams, remoteRelay: relaySeams }: ExtensionOptions = {},
): void {
	if (childMode !== undefined) {
		(globalThis as Record<symbol, unknown>)[CHILD_GATE_KEY] = true;
	} else if (process.env.PI_SUBAGENT_CHILD === "1") {
		// Checked per event, not at load: the child entry may load after this copy.
		const on = pi.on.bind(pi);
		pi = Object.assign(Object.create(pi), {
			on: (event: string, handler: (...args: unknown[]) => unknown) =>
				on(event as never, ((...args: unknown[]) => (ambientCopyStandsDown() ? undefined : handler(...args))) as never),
		}) as ExtensionAPI;
	}
	// Probe rtk once; until it resolves (or if unavailable) approved
	// commands simply run unrewritten.
	void createRtkRewriter(pi).then((probe) => {
		crossSession.rewriter = probe;
	});

	const modeState: ModeState = {
		current: childMode ?? "default",
		planFilePath: undefined,
		persisted: undefined,
		note: "",
		flashTimer: undefined,
		workingMessageSet: false,
	};
	const asksState: AsksState = {
		bridge: undefined,
		relayReg: undefined,
		server: undefined,
		ctx: undefined,
		parentAsks: false,
	};

	const dialogsState: DialogsState = {
		queue: Promise.resolve(),
	};
	const projectRulesState: ProjectRulesState = {
		state: undefined,
		approvedKey: undefined,
		ignoredKey: undefined,
		warnedKey: undefined,
	};
	const rulebookState: RulebookState = {
		fired: new Set<string>(),
		inContext: new Set<string>(),
		runFired: new Set<string>(),
		pending: [],
		reviewKey: undefined,
		ignoredKey: undefined,
		warnedKey: undefined,
		judgeWarnedKey: undefined,
		approved: new Map<string, string>(),
		runFires: 0,
	};

	// Asked before anything else happens in the session: `/rules` and `/new-rule` exist only where the rules run, and an
	// older pi-keeper is recognised by having `/rules` before the question (pi-rulebook's docs/adr/0003, OWN-3).
	let elsewhere = false;
	const rulesOff = (): boolean => childMode !== undefined || elsewhere;
	pi.on("session_start", (_event, ctx) => {
		dialogs = { sessionManager: ctx.sessionManager };
		elsewhere = rulebookElsewhere(pi);
		if (elsewhere) return;
		registerRulesCommand({
			pi,
			childMode,
			rulebookState,
			settingsState,
			publicationState,
			syncRulebook: (...args) => syncRulebook(...args),
		});
		if (childMode === undefined) notifyRuleFiles(ctx, getAgentDir());
	});
	pi.on("resources_discover", () => (rulesOff() ? undefined : { promptPaths: [NEW_RULE_TEMPLATE] }));
	/** Kept from the start: a host can discard the session before it shuts down, and its context throws from then on. */
	let dialogs: DialogOwner | undefined;
	pi.on("session_shutdown", () => {
		if (dialogs !== undefined) endDialogs(dialogs);
	});

	const scratchState: ScratchState = {
		dir: undefined,
		recorded: undefined,
		sessionId: undefined,
	};
	const grantState: GrantedState = {
		grants: new SessionGrants(),
		edits: false,
	};

	const publicationState: PublicationState = {
		sessionId: undefined,
		published: undefined,
		cwd: undefined,
	};

	const laneState: LaneState = {
		cwdCheck: undefined,
		line: undefined,
		hint: undefined,
		unattended: undefined,
		realCwds: new Map<string, string>(),
	};

	const runState: RunState = {
		rejectedThisRun: false,
		commandGrant: undefined,
	};

	const blockedState: BlockedState = {
		calls: new Map(),
		next: 1,
		thisRun: new Set<string>(),
		streak: 0,
		turn: { calls: 0, blocked: 0 },
		run: { blocked: 0, reminded: false },
		unanswered: false,
		listOpen: false,
		inUse: undefined,
	};

	const callsState: CallsState = {
		callNotes: new Map<string, string>(),
		creating: new Map<string, readonly string[]>(),
		running: new Map<string, { writes: readonly (string | undefined)[]; modules: readonly string[] }>(),
	};
	const settingsState: SettingsState = {
		hintsCache: new Map<string, ToolHints | undefined>(),
		config: loadConfig(getAgentDir()),
		ccPromptSession: undefined,
	};

	setPreviewTextColor(settingsState.config.commandColors);

	const blocked = createBlocked({
		pi,
		childMode,
		modeState,
		settingsState,
		blockedState,
		parentUnattended: () => sharedRules()?.unattended === true,
		tellParent: (...args) => findUiRelay()?.noteBlocked?.(...args),
	});

	const { selfSubject, pathContext, scratchLine, restoreScratch, evalContext, hintsOf, decide } = createSubjects({
		skillDirsOf,
		currentSystemPrompt,
		pi,
		childMode,
		modeState,
		asksState,
		scratchState,
		grantState,
		callsState,
		settingsState,
		syncProject: (...args) => syncProject(...args),
		sharedRules: (...args) => sharedRules(...args),
		grantPatterns: (...args) => grantPatterns(...args),
		ctxUi: (...args) => ctxUi(...args),
		unattended: blocked.unattended,
		writesUnderRunningScript: (...args) => writesUnderRunningScript(...args),
	});

	const { cwdProblem, laneLine, laneHint, realCwdOf } = createLane({
		pi,
		childMode,
		modeState,
		asksState,
		laneState,
		settingsState,
		sharedRules: (...args) => sharedRules(...args),
	});

	const { keyOf, allowActive, syncProject, reviewProject } = createProjectReview({
		pi,
		projectRulesState,
		whileWaiting: (...args) => whileWaiting(...args),
	});

	const { syncRulebook, reviewRules } = createRulebookReview({
		off: rulesOff,
		rulebookState,
		whileWaiting: (...args) => whileWaiting(...args),
		judgeModel: () => settingsState.config.judgeModel,
		ruleJudgeModels: () => settingsState.config.ruleJudgeModels,
	});

	const {
		sharedRules,
		ownGrants,
		syncGrants,
		grantPatterns,
		addReadDirs,
		addGitRepos,
		addRunDirs,
		addSecretCalls,
		addFetchHosts,
		addToolGrant,
		rememberVerbatim,
		rememberForSession,
	} = createGrants({ crossSession, childMode, modeState, grantState, publicationState, runState });

	const { currentThinkingLevel, applyChildThinking } = createThinkingLevel({
		pi,
		childMode,
		settingsState,
		sharedRules: (...args) => sharedRules(...args),
	});

	const { syncBridge, whileWaiting, ctxUi, syncRelay, startAsks, stopAsks } = createRemoteAsks({
		pi,
		childMode,
		askServerSeams,
		modeState,
		asksState,
		grantState,
		settingsState,
		decide: (...args) => decide(...args),
		unattended: blocked.unattended,
		recordBlocked: (call, decision, why, label) => {
			const { entry, repeated } = blocked.record(call, decision, why, label);
			return { id: entry.id, repeated };
		},
		pathContext: (...args) => pathContext(...args),
		realCwdOf: (...args) => realCwdOf(...args),
		ownScratchDir: () => scratchState.dir,
		ownGrants: (...args) => ownGrants(...args),
		syncGrants: (...args) => syncGrants(...args),
		addReadDirs: (...args) => addReadDirs(...args),
		addGitRepos: (...args) => addGitRepos(...args),
		addRunDirs: (...args) => addRunDirs(...args),
		addSecretCalls: (...args) => addSecretCalls(...args),
		addFetchHosts: (...args) => addFetchHosts(...args),
		addToolGrant: (...args) => addToolGrant(...args),
		rememberForSession: (...args) => rememberForSession(...args),
		refreshStatus: (...args) => refreshStatus(...args),
		syncWorkingMessage: (...args) => syncWorkingMessage(...args),
		runModeShortcut: (...args) => runModeShortcut(...args),
		ask: (...args) => ask(...args),
	});

	const { noteCall, coverSources, allowNote, rememberTempEntries, rememberRunning, writesUnderRunningScript } = createCalls({
		grantState,
		runState,
		callsState,
		selfSubject: (...args) => selfSubject(...args),
		pathContext: (...args) => pathContext(...args),
		evalContext: (...args) => evalContext(...args),
		syncProject: (...args) => syncProject(...args),
		sharedRules: (...args) => sharedRules(...args),
		syncGrants: (...args) => syncGrants(...args),
		grantPatterns: (...args) => grantPatterns(...args),
	});

	const { modeMessageText, rulesMessageText, currentDelivery, refreshStatus, clearFlash, syncWorkingMessage, flashMode, switchNote } =
		createModeView({
			childMode,
			modeState,
			grantState,
			settingsState,
			scratchLine: (...args) => scratchLine(...args),
			laneLine: (...args) => laneLine(...args),
			laneHint: (...args) => laneHint(...args),
			syncProject: (...args) => syncProject(...args),
			sharedRules: (...args) => sharedRules(...args),
			ownGrants: (...args) => ownGrants(...args),
		});

	const { applyMode, nextMode, runModeShortcut, switchMode, noteChildLane, restoreState } = createModes({
		pi,
		childMode,
		modeState,
		settingsState,
		syncBridge: (...args) => syncBridge(...args),
		currentDelivery: (...args) => currentDelivery(...args),
		refreshStatus: (...args) => refreshStatus(...args),
		syncWorkingMessage: (...args) => syncWorkingMessage(...args),
		flashMode: (...args) => flashMode(...args),
		switchNote: (...args) => switchNote(...args),
		syncGrants: (...args) => syncGrants(...args),
		dropBlockedState: blocked.modeChanged,
	});

	const { denyReason, relaylessChildDeny, askTheParent, rejectionReason } = createDenials({
		pi,
		childMode,
		relaySeams,
		modeState,
		asksState,
		projectRulesState,
		settingsState,
		blockedText: (call, decision, ctx) =>
			blocked.unattended() ? blocked.withLimit(blocked.block(call, decision, pathContext(ctx), ctx)) : undefined,
	});

	const { ask } = createAsk({
		pi,
		childMode,
		asksState,
		grantState,
		runState,
		settingsState,
		selfSubject: (...args) => selfSubject(...args),
		pathContext: (...args) => pathContext(...args),
		evalContext: (...args) => evalContext(...args),
		hintsOf: (...args) => hintsOf(...args),
		ruleCheck: (toolName, input, ctx) => (rulesOff() ? undefined : dialogCheck(toolName, input, ctx, getAgentDir())),
		decide: (...args) => decide(...args),
		syncGrants: (...args) => syncGrants(...args),
		addReadDirs: (...args) => addReadDirs(...args),
		addGitRepos: (...args) => addGitRepos(...args),
		addRunDirs: (...args) => addRunDirs(...args),
		addSecretCalls: (...args) => addSecretCalls(...args),
		addFetchHosts: (...args) => addFetchHosts(...args),
		addToolGrant: (...args) => addToolGrant(...args),
		rememberVerbatim: (...args) => rememberVerbatim(...args),
		rememberForSession: (...args) => rememberForSession(...args),
		whileWaiting: (...args) => whileWaiting(...args),
		coverSources: (...args) => coverSources(...args),
		refreshStatus: (...args) => refreshStatus(...args),
		switchMode: (...args) => switchMode(...args),
		relaylessChildDeny: (...args) => relaylessChildDeny(...args),
		askTheParent: (...args) => askTheParent(...args),
		rejectionReason: (...args) => rejectionReason(...args),
		projectExactCommandsTokensOf: (...args) => projectExactCommandsTokensOf(...args),
		runsProgramOrWritesOutside: (...args) => runsProgramOrWritesOutside(...args),
		saveVerbatimToProject: (...args) => saveVerbatimToProject(...args),
		saveToProject: (...args) => saveToProject(...args),
		saveReadDirsToProject: (...args) => saveReadDirsToProject(...args),
		saveToolToProject: (...args) => saveToolToProject(...args),
		saveFetchHostsToProject: (...args) => saveFetchHostsToProject(...args),
	});

	const {
		projectExactCommandsTokensOf,
		runsProgramOrWritesOutside,
		saveVerbatimToProject,
		saveToProject,
		saveReadDirsToProject,
		saveToolToProject,
		saveFetchHostsToProject,
	} = createProjectSaves({
		projectRulesState,
		pathContext: (...args) => pathContext(...args),
		allowActive: (...args) => allowActive(...args),
		syncProject: (...args) => syncProject(...args),
		addReadDirs: (...args) => addReadDirs(...args),
		addFetchHosts: (...args) => addFetchHosts(...args),
		addToolGrant: (...args) => addToolGrant(...args),
		rememberVerbatim: (...args) => rememberVerbatim(...args),
		rememberForSession: (...args) => rememberForSession(...args),
	});

	const { judgeToolCall } = createJudge({
		crossSession,
		pi,
		modeState,
		dialogsState,
		runState,
		decide: (...args) => decide(...args),
		cwdProblem: (...args) => cwdProblem(...args),
		noteCall: (...args) => noteCall(...args),
		allowNote: (...args) => allowNote(...args),
		denyReason: (...args) => denyReason(...args),
		rejectionReason: (...args) => rejectionReason(...args),
		blocked,
		asksByMail: () => childMode !== undefined && asksState.parentAsks && findUiRelay() === undefined,
		pathContext: (...args) => pathContext(...args),
		ask: (...args) => ask(...args),
	});

	const { askAbout } = registerAskApprovalTool({
		pi,
		childMode,
		modeState,
		settingsState,
		dialogsState,
		blockedState,
		blocked,
		selfSubject: (...args) => selfSubject(...args),
		decide: (...args) => decide(...args),
		denyReason: (...args) => denyReason(...args),
		runModeShortcut: (...args) => runModeShortcut(...args),
		ask: (...args) => ask(...args),
	});

	if (childMode === undefined)
		registerBlockedCommand({ pi, modeState, blockedState, blocked, decide: (...args) => decide(...args), askAbout });

	registerCallEvents({
		pi,
		grantState,
		callsState,
		syncGrants: (...args) => syncGrants(...args),
		rememberTempEntries: (...args) => rememberTempEntries(...args),
		rememberRunning: (...args) => rememberRunning(...args),
		judgeToolCall: (...args) => judgeToolCall(...args),
	});

	registerRenderers({ pi, callsState });

	const { reviewPlan } = registerExitPlanTool({
		pi,
		onReviewed: (...args) => onReviewed(...args),
		showPlanRow: (...args) => showPlanRow(...args),
		endPlanRow: (...args) => endPlanRow(...args),
		modeState,
		pathContext: (...args) => pathContext(...args),
		rememberForSession: (...args) => rememberForSession(...args),
		whileWaiting: (...args) => whileWaiting(...args),
		applyMode: (...args) => applyMode(...args),
		nextMode: (...args) => nextMode(...args),
		switchMode: (...args) => switchMode(...args),
		noteChildLane: (...args) => noteChildLane(...args),
		modeMessageText: (...args) => modeMessageText(...args),
	});

	registerModeCommands({
		pi,
		childMode,
		modeState,
		asksState,
		switchMode: (...args) => switchMode(...args),
		selectMode: (...args) => selectMode(...args),
		showPlan: (...args) => showPlan(...args),
		openPlan: (...args) => openPlan(...args),
		reviewNow: (...args) => reviewNow(...args),
	});

	const { selectMode, showPlan, openPlan } = createPlanView({
		modeState,
		projectRulesState,
		grantState,
		keyOf: (...args) => keyOf(...args),
		allowActive: (...args) => allowActive(...args),
		syncProject: (...args) => syncProject(...args),
		runModeShortcut: (...args) => runModeShortcut(...args),
		switchMode: (...args) => switchMode(...args),
	});

	registerRuleProbe({ pi, off: rulesOff, agentDir: getAgentDir });

	const { permissionEntries, addPermission } = createPermissions({
		projectRulesState,
		grantState,
		runState,
		keyOf: (...args) => keyOf(...args),
		allowActive: (...args) => allowActive(...args),
		syncProject: (...args) => syncProject(...args),
		syncGrants: (...args) => syncGrants(...args),
		refreshStatus: (...args) => refreshStatus(...args),
	});

	registerPermissionsCommand({
		pi,
		permissionEntries: (...args) => permissionEntries(...args),
		addPermission: (...args) => addPermission(...args),
	});

	const { offerCcExtensionsFix, flowSettings, flowPanelSections, applyFlowSetting, applyFlowSettingOutLoud, setFlowSetting } =
		createFlowSettings({
			crossSession,
			pi,
			childMode,
			settingsState,
			syncGrants: (...args) => syncGrants(...args),
			currentThinkingLevel: (...args) => currentThinkingLevel(...args),
			syncBridge: (...args) => syncBridge(...args),
			startAsks: (...args) => startAsks(...args),
			refreshStatus: (...args) => refreshStatus(...args),
			syncWorkingMessage: (...args) => syncWorkingMessage(...args),
		});

	registerKeeperCommand({
		pi,
		flowSettings: (...args) => flowSettings(...args),
		flowPanelSections: (...args) => flowPanelSections(...args),
		applyFlowSetting: (...args) => applyFlowSetting(...args),
		applyFlowSettingOutLoud: (...args) => applyFlowSettingOutLoud(...args),
		setFlowSetting: (...args) => setFlowSetting(...args),
	});

	registerShortcuts({
		pi,
		keys: settingsState.config.modeShortcuts,
		nextMode: (...args) => nextMode(...args),
		switchMode: (...args) => switchMode(...args),
	});

	registerRulebookEvents({
		pi,
		off: rulesOff,
		state: rulebookState,
		syncRulebook: (...args) => syncRulebook(...args),
		config: () => settingsState.config,
		getAgentDir,
	});

	registerSessionEvents({
		crossSession,
		PROMPT_VERSION,
		pi,
		childMode,
		modeState,
		asksState,
		projectRulesState,
		scratchState,
		grantState,
		publicationState,
		runState,
		callsState,
		settingsState,
		scratchLine: (...args) => scratchLine(...args),
		restoreScratch: (...args) => restoreScratch(...args),
		laneLine: (...args) => laneLine(...args),
		reviewProject: (...args) => reviewProject(...args),
		reviewRules: (...args) => reviewRules(...args),
		syncGrants: (...args) => syncGrants(...args),
		currentThinkingLevel: (...args) => currentThinkingLevel(...args),
		applyChildThinking: (...args) => applyChildThinking(...args),
		syncRelay: (...args) => syncRelay(...args),
		startAsks: (...args) => startAsks(...args),
		stopAsks: (...args) => stopAsks(...args),
		modeMessageText: (...args) => modeMessageText(...args),
		rulesMessageText: (...args) => rulesMessageText(...args),
		currentDelivery: (...args) => currentDelivery(...args),
		clearFlash: (...args) => clearFlash(...args),
		restoreState: (...args) => restoreState(...args),
		restoreBlocked: blocked.restore,
		offerCcExtensionsFix: (...args) => offerCcExtensionsFix(...args),
	});

	// after the session events: it reads the plan file path they restore
	const { onReviewed, reviewNow, showPlanRow, endPlanRow } = registerPlanFallback({
		pi,
		childMode,
		modeState,
		runState,
		reviewPlan: (...args) => reviewPlan(...args),
	});
}
