/** Who a call is judged as, and the context it is judged in. */

import { type ExtensionContext, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { LAUNCH_TOOLS } from "../modes/tool-names.ts";
import type { ChildMode } from "../modes/prompts.ts";
import { MODES, GLOBAL_RULES, runsFreely } from "../modes/table.ts";
import { evaluate } from "../rules/evaluate.ts";
import { type ToolCall, pathOf } from "../rules/calls.ts";
import { launchCwd, launchNestedCalls, launchNestedHazards } from "../rules/launch.ts";
import { type EvalContext, type ToolHints, type Decision, SEVERITY } from "../rules/types.ts";
import { createScratchDir, isClaimableScratchDir, isSubagentOutputPath, resolvePath } from "../bash/paths.ts";
import { readGrantDir } from "../bash/outside-reads.ts";
import type { PathContext } from "../bash/scan.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";
import { childCwdProblem } from "../child-cwd.ts";
import { findUiRelay } from "../ui-relay.ts";
import { type AskSubject, describe, type AskUI, readGrantDirsOf, SCRATCH_ENTRY } from "./shared.ts";
import { listsNames, secretUnderRead } from "./outside-read.ts";
import { measure, TOO_LONG, tooLongToCheck } from "./oversize.ts";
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
	/** Asks are blocked now (agentic mode). */
	unattended: () => boolean;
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
	unattended,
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
			// re-checked on every read, so a dir replaced mid-run loses its own-dir treatment at the next call
			get scratchDir() {
				return liveScratchDir();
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

	/**
	 * The scratch dir a call may use as its own right now: the live dir while it passes the claim checks, else none.
	 * Every gate decision reads it (selfSubject), so a dir that vanished or was replaced mid-run — the path is known
	 * from the mode message, and a shared machine can put anything at a known temp path (another user's dir fails
	 * the uid check, a loosened one the group-write check, a symlink the no-link check) — stops counting as scratch
	 * at the next call, not at the next prompt. A parent also forgets it, so its next prompt makes a fresh dir; a
	 * child keeps the name its frozen prompt carries (see ensureScratch).
	 */
	function liveScratchDir(): string | undefined {
		const dir = scratchState.dir;
		if (dir === undefined || isClaimableScratchDir(dir)) return dir;
		if (childMode === undefined) {
			scratchState.dir = undefined;
			scratchState.recorded = undefined;
		}
		return undefined;
	}

	/**
	 * The session scratch dir (0700 under the OS temp dir), created lazily; undefined if it can't be. Re-checked on
	 * every use (liveScratchDir). A parent's dir that fails the checks is replaced: the scratch line changes, so the
	 * mode message re-sends once with the new path, and writes to the old path are judged like any path outside
	 * scratch. A child's dir is never replaced, because its path is in the child's forced system prompt and a prompt
	 * change is a prefix change (docs/adr/0008-frozen-prompt-prefix.md): a vanished one is made again at the same path
	 * (an atomic mkdir, 0700: it fails on anything already there), and one that still fails the checks keeps its name
	 * in the prompt but gives no own-dir treatment.
	 */
	function ensureScratch(): string | undefined {
		if (childMode !== undefined && scratchState.dir !== undefined) {
			if (!isClaimableScratchDir(scratchState.dir)) {
				try {
					mkdirSync(scratchState.dir, { mode: 0o700 });
				} catch {
					// something is there already (or the base is gone): liveScratchDir keeps refusing it
				}
			}
			return scratchState.dir;
		}
		liveScratchDir();
		if (scratchState.dir === undefined) {
			try {
				scratchState.dir = createScratchDir();
			} catch {
				// no scratch dir: scratch rules stay inactive
			}
		}
		recordScratch();
		return scratchState.dir;
	}

	/** Write the dir to the session when this branch holds no record for it: the entry is what a continued process restores. */
	function recordScratch(): void {
		const dir = scratchState.dir;
		if (childMode !== undefined || dir === undefined || scratchState.recorded === dir) return;
		try {
			pi.appendEntry(SCRATCH_ENTRY, { dir, sessionId: scratchState.sessionId });
			scratchState.recorded = dir;
		} catch {
			// no session to append to: the dir just is not restorable
		}
	}

	/** Mark a dir in use for the sweep: its mtime says "prompted recently". */
	function touchScratch(dir: string): void {
		try {
			utimesSync(dir, new Date(), new Date());
		} catch {
			// gone or not ours: a write fails visibly, and the next process makes a fresh dir
		}
	}

	/**
	 * Reuse the branch's recorded scratch dir: the newest `pi-keeper-scratch` entry decides, and only when it names
	 * this session (a fork gets a new id and a fresh dir) and the dir still passes the claim checks. `keepCurrent`
	 * (a `session_tree` branch switch, mid-process): a branch without a usable record keeps the live dir — churning
	 * it would strand the model's files — and the next `recordScratch` records it for that branch. At a `session_start`
	 * a failed restore simply leaves the dir unset: the next prompt makes a fresh one, and the mode message that
	 * names it is a correct resend.
	 */
	function restoreScratch(ctx: ExtensionContext, options: { keepCurrent: boolean }): void {
		if (childMode !== undefined) return;
		const entries = ctx.sessionManager.getBranch() as Array<{ type: string; customType?: string; data?: unknown }>;
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "custom" || entry.customType !== SCRATCH_ENTRY) continue;
			const data = entry.data as Partial<{ dir: unknown; sessionId: unknown }> | undefined;
			const dir = typeof data?.dir === "string" ? data.dir : "";
			const id = typeof data?.sessionId === "string" ? data.sessionId : undefined;
			if (dir !== "" && id === scratchState.sessionId && isClaimableScratchDir(dir)) {
				scratchState.dir = dir;
				scratchState.recorded = dir;
				touchScratch(dir);
			} else if (keepLiveScratch(options)) {
				scratchState.recorded = undefined;
			}
			return; // the newest record decides, usable or not
		}
		if (keepLiveScratch(options)) scratchState.recorded = undefined;
	}

	/** A branch switch keeps the live dir when it still holds, so the model's files stay reachable. */
	function keepLiveScratch(options: { keepCurrent: boolean }): boolean {
		return options.keepCurrent && scratchState.dir !== undefined && isClaimableScratchDir(scratchState.dir);
	}

	function scratchLine(): string {
		const dir = ensureScratch();
		if (dir === undefined) return "";
		// the sweep counts a dir in use when a prompt named it recently: scratchLine runs once per prompt
		if (childMode === undefined) touchScratch(dir);
		// a default child whose asks reach no one can write nowhere else: its lane line says to stage deliverables here
		const stagesHere = childMode === "default" && findUiRelay() === undefined && !asksState.parentAsks;
		return `Scratch dir: ${dir}\nYou may create and edit files there in any mode (notes, repros, cloned references); name files by absolute path instead of \`cd\`-ing into it.${stagesHere ? "" : " Don't put deliverables there."}`;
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
			// a background request uses the parent's own grants (it carries none): `shared` is undefined then
			loopGlobs: grantState.grants.loopGlobs || shared?.loopGlobs === true,
			pythonWhile: grantState.grants.pythonWhile || shared?.pythonWhile === true,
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

	/**
	 * Agentic: an outside read runs when its directories can be named and hold no secret (AGENT-2). They are granted for
	 * this one judgement, so everything else the call does is still judged.
	 */
	function readUnattended(call: ToolCall, decision: Decision, evalCtx: EvalContext, subject: AskSubject): Decision {
		// names are no content: nothing to scan, and home may be listed too
		if (listsNames(call)) return evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, call, { ...evalCtx, outsideReadsAllowed: true });
		const dirs = readGrantDirsOf(call, evalCtx);
		if (dirs === undefined) return { ...decision, detail: "Reads home, a directory above it, or a file directly in home." };
		const secret = secretUnderRead(call, evalCtx);
		if (secret !== undefined) return { ...decision, detail: secret };
		return evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, call, {
			...evalCtx,
			outsideReadDirs: [...(evalCtx.outsideReadDirs ?? []), ...dirs],
		});
	}

	const tooLarge = (call: ToolCall, detail: string): Decision => ({
		action: "ask",
		rule: { tools: [call.toolName], match: "oversize", action: "ask" },
		detail,
	});

	/** Agentic: the rules, and for what they allow, whether they could read all of it (AGENT-2, AGENT-11). */
	function evaluateUnattended(call: ToolCall, evalCtx: EvalContext, subject: AskSubject): Decision {
		if (tooLongToCheck(call)) return tooLarge(call, TOO_LONG);
		const rules = (judged: ToolCall): Decision => {
			const decision = evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, judged, evalCtx);
			return decision.action === "ask" && decision.rule?.match === "outsideCwdRead"
				? readUnattended(judged, decision, evalCtx, subject)
				: decision;
		};
		const decision = rules(call);
		if (decision.action !== "allow") return decision;
		const { tooLarge: detail, unrolled } = measure(call, evalCtx);
		if (detail !== undefined) return tooLarge(call, detail);
		return unrolled === undefined ? decision : rules({ toolName: call.toolName, input: { command: unrolled } });
	}

	/** The one decision: the rules, then the write-beside-a-running-script check, then a launch's nested calls. Strictest wins. */
	function decide(call: ToolCall, ctx: ExtensionContext, subject: AskSubject = selfSubject(ctx)): Decision {
		const evalCtx = evalContext(ctx, subject);
		const mode = MODES[subject.mode].permissions;
		const strict = runsFreely(subject.mode) && unattended();
		const judged = strict ? evaluateUnattended(call, evalCtx, subject) : evaluate(mode, GLOBAL_RULES, call, evalCtx);
		// auto runs unread code by design; elsewhere a write beside a running analyzed script asks (ADR 0006)
		const decision: Decision =
			judged.action === "allow" && !runsFreely(subject.mode) && subject.remote === undefined && writesUnderRunningScript(call, ctx)
				? { action: "ask" }
				: judged;
		if (!LAUNCH_TOOLS.includes(call.toolName)) return decision;
		// the child would lock itself at its first call (child-cwd.ts): say so now, while the launch can be corrected (SUB-9)
		const childCwd = launchCwd(call);
		if (childCwd !== undefined && decision.action !== "deny") {
			const at = resolvePath(childCwd, subject.cwd);
			const problem = existsSync(at) ? childCwdProblem(at, sharedRules()?.cwd ?? subject.cwd) : undefined;
			if (problem !== undefined)
				return { action: "deny", rule: { tools: [call.toolName], match: "launchCwd", action: "deny" }, detail: at };
		}
		// A launch also runs the child's gate and acceptance commands and writes its output file: judge those as if this
		// session ran them and keep the strictest answer, so no workflow gets past what the mode would ask about.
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

	return { selfSubject, pathContext, scratchLine, restoreScratch, evalContext, hintsOf, decide };
}
