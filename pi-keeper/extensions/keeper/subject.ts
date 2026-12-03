/** Who a call is judged as, and the context it is judged in. */

import { type ExtensionContext, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { LAUNCH_TOOLS } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { MODES, GLOBAL_RULES } from "../modes/table.ts";
import { evaluate } from "../rules/evaluate.ts";
import { type ToolCall, pathOf } from "../rules/calls.ts";
import { launchNestedCalls, launchNestedHazards } from "../rules/launch.ts";
import { type EvalContext, type ToolHints, type Decision, SEVERITY } from "../rules/types.ts";
import { createScratchDir, isSubagentOutputPath } from "../bash/paths.ts";
import { readGrantDir } from "../bash/outside-reads.ts";
import type { PathContext } from "../bash/scan.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";
import { findUiRelay } from "../ui-relay.ts";
import { type AskSubject, describe, type AskUI } from "./shared.ts";
import { relayUi } from "./pure.ts";
import type { ModeState, AsksState, ScratchState, GrantedState, CallsState, SettingsState } from "./state.ts";
import type { ProjectState } from "./shared.ts";
import type { SessionGitRules } from "../session-grants.ts";

export interface SubjectsDeps {
	skillDirsOf: (prompt: string) => readonly string[];
	currentSystemPrompt: (ctx: ExtensionContext) => string;
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	modeState: Pick<ModeState, "current" | "planFilePath">;
	asksState: Pick<AsksState, "parentAsks" | "bridge">;
	scratchState: ScratchState;
	grantState: GrantedState;
	callsState: Pick<CallsState, "running">;
	settingsState: Pick<SettingsState, "config" | "hintsCache">;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	sharedRules: () => SessionGitRules | undefined;
	grantPatterns: () => { prefixes: string[][]; exact: string[][] };
	ctxUi: (ctx: ExtensionContext) => AskUI;
	writesUnderRunningScript: (call: ToolCall, ctx: ExtensionContext) => boolean;
}

export function createSubjects({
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
	syncProject,
	sharedRules,
	grantPatterns,
	ctxUi,
	writesUnderRunningScript,
}: SubjectsDeps) {
	/** This session's own subject (live: the mode and scratch dir may change while a dialog is open). */
	function selfSubject(ctx: ExtensionContext): AskSubject {
		const relay = childMode !== undefined ? findUiRelay() : undefined;
		return {
			get mode() {
				return modeState.current;
			},
			child: childMode !== undefined,
			cwd: ctx.cwd,
			get scratchDir() {
				return scratchState.dir;
			},
			get planFile() {
				return modeState.planFilePath;
			},
			relay,
			// a child asks through the relay or not at all; the parent through its own UI, when it has one
			ui: relay !== undefined ? relayUi(relay, ctx) : childMode === undefined && ctx.hasUI ? ctxUi(ctx) : undefined,
			get signal() {
				return ctx.signal;
			},
			remote: undefined,
		};
	}

	/**
	 * The paths a call may touch. `project` is passed in by the caller that already resolved
	 * the project rules (evalContext does, once per decision): resolving them again here would
	 * re-walk the directory tree to find the project root on every call.
	 */
	function pathContext(
		ctx: ExtensionContext,
		subject: AskSubject = selfSubject(ctx),
		project: ProjectPermissions = syncProject(subject).permissions,
	): PathContext {
		// a child also honours the directories granted in the parent (a background request is judged with the parent's own grants)
		const shared = subject.remote === undefined ? sharedRules() : undefined;
		// ...and the project's trusted Read(<dir>/**) rules (realpath-checked again: the file is user-editable)
		const dirs = [
			...grantState.grants.outsideReadDirs,
			...(shared?.outsideReadDirs ?? []),
			...project.readDirs.flatMap((dir) => readGrantDir(dir, "/") ?? []),
		];
		// fetch grants: this session's, the parent's (a child), and the project's trusted Fetch(<host>) rules
		const hosts = [...grantState.grants.fetchHosts, ...(shared?.fetchHosts ?? []), ...project.fetchHosts];
		// git repos granted in this session, and the parent's (a child): git in them is judged like git in the cwd's repo
		const gitRepos = [...grantState.grants.gitRepos, ...(shared?.gitRepos ?? [])];
		// directories granted for running commands in; running covers reading there
		const runDirs = [...grantState.grants.runDirs, ...(shared?.runDirs ?? [])];
		const secretCalls = [...grantState.grants.secretCalls, ...(shared?.secretCalls ?? [])];
		return {
			cwd: subject.cwd,
			agentDir: getAgentDir(),
			planFile: subject.planFile,
			scratchDir: subject.scratchDir,
			sharedScratch: subject.mode !== "plan",
			outsideReadDirs: [...dirs, ...runDirs],
			outsideRunDirs: runDirs,
			secretCalls,
			skillDirs: skillDirsOf(currentSystemPrompt(ctx)),
			fetchHosts: hosts,
			gitRepos,
		};
	}

	/** The session scratch dir (0700 under the OS temp dir), created lazily; undefined if it can't be. */
	function ensureScratch(): string | undefined {
		if (scratchState.dir === undefined) {
			try {
				scratchState.dir = createScratchDir();
			} catch {
				// no scratch dir: scratch rules stay inactive
			}
		}
		return scratchState.dir;
	}

	function scratchLine(): string {
		const dir = ensureScratch();
		if (dir === undefined) return "";
		// a default child whose asks reach no one can write nowhere else: its lane line says to stage deliverables here
		const stagesHere = childMode === "default" && findUiRelay() === undefined && !asksState.parentAsks;
		return `Scratch dir: ${dir}\nYou may create and edit files there in any mode (notes, repros, cloned references).${stagesHere ? "" : " Don't put deliverables there."}`;
	}

	function evalContext(ctx: ExtensionContext, subject: AskSubject = selfSubject(ctx)): EvalContext {
		// An in-process child shares the parent's session-scope rules (its asks
		// are answered in the parent's UI, so "for this session" spans the pi
		// session, parent and children alike). A background request is judged in
		// the parent, whose grants those are: they are `grants` and `sessionEdits`.
		const remote = subject.remote !== undefined;
		const shared = remote ? undefined : sharedRules();
		// resolved once: this is the hot path, one call per tool call
		const project = syncProject(subject).permissions;
		return {
			...pathContext(ctx, subject, project),
			remembered: shared === undefined ? grantState.grants.prefixes : [...grantState.grants.prefixes, ...shared.prefixes],
			rememberedExact: shared === undefined ? grantState.grants.exact : [...grantState.grants.exact, ...shared.exact],
			// an exact-command grant and a workflow command's grants are the parent user's own: a child never sees them;
			// the project's trusted BashExact entries apply everywhere (strictest wins in rules/evaluate.ts)
			rememberedVerbatim: [...(remote ? [] : grantState.grants.verbatim), ...(project.allow.verbatim ?? [])],
			readOnlyTools: settingsState.config.readOnlyTools,
			tempEntries: [...grantState.grants.tempEntries, ...(shared?.tempEntries ?? [])],
			outsideReadsAllowed: grantState.grants.outsideReadsAllowed || (shared?.outsideReads ?? false),
			sessionEdits: grantState.edits || (shared?.edits ?? false),
			// a background request is judged in the parent, with the parent's own grant (the request carries none)
			loopGlobs: grantState.grants.loopGlobs || shared?.loopGlobs === true,
			pythonWhile: grantState.grants.pythonWhile || shared?.pythonWhile === true,
			// tool grants: this session's, and the parent's for an in-process or background child (a background request is judged in the parent with its own)
			busyDirs: remote ? [] : [...callsState.running.values()].flatMap((entry) => entry.writes),
			toolGrants: shared?.tools === undefined ? grantState.grants.tools : [...grantState.grants.tools, ...shared.tools],
			project,
			commandGrants: remote ? { prefixes: [], exact: [] } : grantPatterns(),
			annotationsOf: hintsOf,
			// a child inherits the bridge from its parent's snapshot
			subagentBridge: subject.child || asksState.bridge?.isCurrent() === true,
			child: subject.child,
		};
	}

	/** Annotations a tool declares (MCP hints), cached per name. */
	function hintsOf(toolName: string): ToolHints | undefined {
		if (!settingsState.hintsCache.has(toolName)) {
			settingsState.hintsCache = new Map(pi.getAllTools().map((tool) => [tool.name, tool.annotations]));
			if (!settingsState.hintsCache.has(toolName)) settingsState.hintsCache.set(toolName, undefined);
		}
		return settingsState.hintsCache.get(toolName);
	}

	function decide(call: ToolCall, ctx: ExtensionContext, subject: AskSubject = selfSubject(ctx)): Decision {
		const evalCtx = evalContext(ctx, subject);
		const mode = MODES[subject.mode].permissions;
		const judged = evaluate(mode, GLOBAL_RULES, call, evalCtx);
		// auto runs unread code by design; elsewhere a write beside a running analyzed script asks (ADR 0006)
		const decision: Decision =
			judged.action === "allow" && subject.mode !== "auto" && subject.remote === undefined && writesUnderRunningScript(call, ctx)
				? { action: "ask" }
				: judged;
		if (!LAUNCH_TOOLS.includes(call.toolName)) return decision;
		// A launch also runs what the child leaves behind: its gate and acceptance commands,
		// and the write of its output file. Judge those as if this session ran them, and keep
		// the strictest answer, so no workflow can run a command or write a file that the mode
		// would have asked about.
		let strictest = decision;
		for (const nested of launchNestedCalls(call)) {
			// the file the child writes for its `output`: its own lane may write a report there in every
			// mode, and pi-subagents creates the run's directory only after this check, so the path is
			// judged from its text (isSubagentOutputPath)
			if (nested.toolName === "write" && isSubagentOutputPath(pathOf(nested.input), evalCtx)) continue;
			const nestedDecision = evaluate(mode, GLOBAL_RULES, nested, evalCtx);
			if (SEVERITY[nestedDecision.action] <= SEVERITY[strictest.action]) continue;
			strictest = {
				action: nestedDecision.action,
				rule: { tools: [call.toolName], match: "launchNested", action: nestedDecision.action },
				detail: describe(nested),
			};
		}
		// what the nested calls cannot say (a command's env, a cwd outside the project, a shape we
		// cannot read) asks in every mode: the rules would judge it as something it is not
		const hazard = launchNestedHazards(call, evalCtx)[0];
		if (hazard !== undefined && SEVERITY.ask > SEVERITY[strictest.action]) {
			strictest = { action: "ask", rule: { tools: [call.toolName], match: "launchNested", action: "ask" }, detail: hazard };
		}
		return strictest;
	}

	return { selfSubject, pathContext, scratchLine, evalContext, hintsOf, decide };
}
