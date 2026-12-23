/** The permission dialog and what its answers grant. */

import { type ExtensionContext, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { MODES, GLOBAL_RULES, runsFreely, type ModeName } from "../modes/table.ts";
import { programOf, evaluate, asksForSecret, secretCallKey, coversCommand } from "../rules/evaluate.ts";
import { bashWhy } from "../rules/why.ts";
import { type ToolCall, commandOf } from "../rules/calls.ts";
import type { Decision, ToolHints } from "../rules/types.ts";
import { PROBLEMS } from "../program/limits.ts";
import { PYTHON_PROBLEMS } from "../python.ts";
import { gitRepoRootOf, scratchOf } from "../bash/paths.ts";
import {
	deriveCommandPrefixes,
	isRememberablePrefix,
	scopeSuffix,
	patternLadder,
	exactRuleTokens,
	gitGrantRoots,
	type PatternChoice,
} from "../bash/prefix-grants.ts";
import { fetchGrantHosts } from "../bash/verdict.ts";
import { hasRemoval } from "../bash/scan.ts";
import { viaRtkToo } from "../bash/prefix.ts";
import { parsePattern } from "../project-rules/parse.ts";
import { canAskParent } from "../remote-relay.ts";
import { backgroundAsksEnabled } from "../config.ts";
import { grantableTool } from "../tool-grants.ts";
import { dialogTitle, seg, blankLine, commandLines, type DialogTitle } from "../title.ts";
import { targetOf, logChoice, type ChoiceOutcome, type ChoiceEvent, redactCommand, type SessionGrant, logPattern } from "../telemetry.ts";
import {
	REMEMBER_EXACT_SHARED,
	REMEMBER_EXACT,
	dialogOptions,
	readGrantLabel,
	projectReadGrantLabel,
	fetchGrantLabel,
	projectFetchGrantLabel,
	gitGrantLabel,
	runGrantLabel,
	toolGrantLabel,
	projectToolGrantLabel,
	MORE,
	ALLOW_ONCE,
	ALLOW_EDITS,
	ALLOW_EDITS_SHARED,
	ALLOW_LOOP_GLOBS,
	ALLOW_LOOP_GLOBS_SHARED,
	ALLOW_PYTHON_WHILE,
	ALLOW_PYTHON_WHILE_SHARED,
	SWITCH_TO_AUTO,
	ALLOW_OUTSIDE_READS,
	secretGrantLabel,
	REJECT_WITH_FEEDBACK,
	OTHER_PATTERN,
	PROJECT_EXACT,
} from "../options.ts";
import { previewFor, sanitizeForTerminal, DESCRIBE_COMMAND_LIMIT } from "../preview.ts";
import {
	type AskSubject,
	type ToolCallBlock,
	describe,
	type AskUI,
	readGrantDirsOf,
	workGrantOffer,
	askHint,
	describeParts,
	TYPE_PATTERN,
	type Pattern,
	patternText,
	SCOPE_SESSION,
	SCOPE_PROJECT,
} from "./shared.ts";
import { deny, projectVerbatimOf, attention, shareGrant } from "./pure.ts";
import type { AsksState, GrantedState, RunState, SettingsState } from "./state.ts";
import type { ProjectPermissions } from "../project-rules/parse.ts";
import type { PathContext } from "../bash/scan.ts";
import type { EvalContext } from "../rules/types.ts";
import type { CoverSource } from "../bash/verdict.ts";
import type { UiRelay } from "../ui-relay.ts";

export interface AskDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	asksState: Pick<AsksState, "parentAsks">;
	grantState: GrantedState;
	runState: Pick<RunState, "rejectedThisRun">;
	settingsState: Pick<SettingsState, "config">;
	selfSubject: (ctx: ExtensionContext) => AskSubject;
	pathContext: (ctx: ExtensionContext, subject?: AskSubject, project?: ProjectPermissions) => PathContext;
	evalContext: (ctx: ExtensionContext, subject?: AskSubject) => EvalContext;
	hintsOf: (toolName: string) => ToolHints | undefined;
	/** Lines the rulebook adds to the dialog of a call that writes a rule file (docs/adr/0010, RB-26). */
	ruleCheck?: (toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) => readonly string[] | undefined;
	decide: (call: ToolCall, ctx: ExtensionContext, subject?: AskSubject) => Decision;
	syncGrants: () => void;
	addReadDirs: (dirs: readonly string[]) => void;
	addGitRepos: (roots: readonly string[]) => void;
	addRunDirs: (dirs: readonly string[]) => void;
	addSecretCalls: (keys: readonly string[]) => void;
	addFetchHosts: (hosts: readonly string[]) => void;
	addToolGrant: (key: string) => void;
	rememberVerbatim: (command: string) => void;
	rememberForSession: (patterns: readonly Pattern[]) => void;
	whileWaiting: <T>(ctx: ExtensionContext, run: () => Promise<T>) => Promise<T>;
	coverSources: (ctx: ExtensionContext, subject?: AskSubject) => Array<CoverSource & { badge: string }>;
	refreshStatus: (ctx: ExtensionContext) => void;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
	relaylessChildDeny: (description: string, why?: string) => string;
	askTheParent: (
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject: AskSubject,
	) => Promise<ToolCallBlock | undefined>;
	rejectionReason: (description: string, child?: boolean) => string;
	projectExactCommandsTokensOf: (command: string, ctx: ExtensionContext, subject: AskSubject) => string[] | undefined;
	runsProgramOrWritesOutside: (command: string, ctx: ExtensionContext, subject: AskSubject) => boolean;
	saveVerbatimToProject: (where: { cwd: string }, ui: AskUI, command: string) => void;
	saveToProject: (where: { cwd: string }, ui: AskUI, patterns: readonly Pattern[]) => void;
	saveReadDirsToProject: (where: { cwd: string }, ui: AskUI, dirs: readonly string[]) => void;
	saveToolToProject: (where: { cwd: string }, ui: AskUI, key: string, relay: UiRelay | undefined) => void;
	saveFetchHostsToProject: (where: { cwd: string }, ui: AskUI, hosts: readonly string[]) => void;
}

/** Longest reason of the model's own shown in an escalation dialog. */
const CLAIM_LIMIT = 600;

interface Settled {
	block: ToolCallBlock | undefined | Promise<ToolCallBlock | undefined>;
}

const ALLOWED: Settled = { block: undefined };

export function createAsk({
	pi,
	childMode,
	asksState,
	grantState,
	runState,
	settingsState,
	selfSubject,
	pathContext,
	evalContext,
	hintsOf,
	ruleCheck,
	decide,
	syncGrants,
	addReadDirs,
	addGitRepos,
	addRunDirs,
	addSecretCalls,
	addFetchHosts,
	addToolGrant,
	rememberVerbatim,
	rememberForSession,
	whileWaiting,
	coverSources,
	refreshStatus,
	switchMode,
	relaylessChildDeny,
	askTheParent,
	rejectionReason,
	projectExactCommandsTokensOf,
	runsProgramOrWritesOutside,
	saveVerbatimToProject,
	saveToProject,
	saveReadDirsToProject,
	saveToolToProject,
	saveFetchHostsToProject,
}: AskDeps) {
	/**
	 * Whether to offer "allow loops over globs this session": a bash call whose expansion stops only at
	 * PROBLEMS.globNeedsGrant (judged WITHOUT the grant), and whose dry run WITH the grant would allow.
	 * Every hard limit (a `-` match, a write earlier, the scratch dir, a body that is not read-only, no match)
	 * either changes the problem or keeps the dry run from allowing, so the option never appears for them.
	 */
	function offerLoopGlobs(call: ToolCall, decision: Decision, ctx: ExtensionContext, subject: AskSubject): boolean {
		if (call.toolName !== "bash" || runsFreely(subject.mode) || decision.action !== "ask") return false;
		try {
			const evalCtx = evalContext(ctx, subject);
			if (evalCtx.loopGlobs === true) return false;
			if (programOf(commandOf(call.input), evalCtx).problem !== PROBLEMS.globNeedsGrant) return false;
			return evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, call, { ...evalCtx, loopGlobs: true }).action === "allow";
		} catch {
			return false;
		}
	}

	/**
	 * The key a "yes, exactly this call, this session" answer would remember: the call asks for a secret, and a dry
	 * run with the answer would allow it (so it is never offered over a dangerous, outside or project ask).
	 */
	function offerSecretCall(call: ToolCall, decision: Decision, ctx: ExtensionContext, subject: AskSubject): string | undefined {
		if (decision.action !== "ask") return undefined;
		try {
			const evalCtx = evalContext(ctx, subject);
			const mode = MODES[subject.mode].permissions;
			if (!asksForSecret(mode, call, evalCtx)) return undefined;
			const key = secretCallKey(mode, call, subject.cwd);
			const granted = { ...evalCtx, secretCalls: [...(evalCtx.secretCalls ?? []), key] };
			return evaluate(mode, GLOBAL_RULES, call, granted).action === "allow" ? key : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether to offer "allow python `while` loops this session": a bash call whose expansion stops only at
	 * PYTHON_PROBLEMS.whileNeedsGrant() (judged WITHOUT the grant), and whose dry run WITH the grant would allow.
	 */
	function offerPythonWhile(call: ToolCall, decision: Decision, ctx: ExtensionContext, subject: AskSubject): boolean {
		if (call.toolName !== "bash" || runsFreely(subject.mode) || decision.action !== "ask") return false;
		try {
			const evalCtx = evalContext(ctx, subject);
			if (evalCtx.pythonWhile === true) return false;
			if (programOf(commandOf(call.input), evalCtx).problem !== PYTHON_PROBLEMS.whileNeedsGrant()) return false;
			return evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, call, { ...evalCtx, pythonWhile: true }).action === "allow";
		} catch {
			return false;
		}
	}

	/** Whether reading `dirs` is all the ask is about (never beside a write, a run or a secret). */
	function readingSettles(call: ToolCall, dirs: readonly string[], ctx: ExtensionContext, subject: AskSubject): boolean {
		try {
			const evalCtx = evalContext(ctx, subject);
			return (
				evaluate(MODES[subject.mode].permissions, GLOBAL_RULES, call, {
					...evalCtx,
					outsideReadDirs: [...(evalCtx.outsideReadDirs ?? []), ...dirs],
				}).action === "allow"
			);
		} catch {
			return false;
		}
	}

	/**
	 * The directories a read grant would name for this ask. Plan asks about any line that is not read-only before it
	 * comes to outside reads, so there the grant is offered when it would settle the ask. Git needs its whole repository.
	 */
	function readOffer(call: ToolCall, decision: Decision, ctx: ExtensionContext, subject: AskSubject): string[] | undefined {
		const match = decision.rule?.match;
		if (match !== "outsideCwdRead" && !(match === "unapprovedBash" && call.toolName === "bash")) return undefined;
		const dirs = readGrantDirsOf(call, pathContext(ctx, subject));
		if (dirs === undefined) return undefined;
		const repos = [...new Set(dirs.map((dir) => gitRepoRootOf(dir) ?? dir))];
		return [dirs, repos].find((named) => readingSettles(call, named, ctx, subject)) ?? (match === "outsideCwdRead" ? dirs : undefined);
	}

	/** What an ask offers: the options of the dialog, and what each of them would grant. */
	function offersOf(call: ToolCall, decision: Decision, ctx: ExtensionContext, subject: AskSubject) {
		// Plain "not read-only" bash asks (default's fallback, plan's
		// unapprovedBash) explain why and offer to remember the command;
		// dangerous/secret asks never do, they must keep asking.
		const notReadOnly =
			call.toolName === "bash" &&
			((subject.mode === "default" && decision.rule === undefined) ||
				(subject.mode === "plan" && decision.rule?.match === "unapprovedBash"));
		const typedCommand = commandOf(call.input);
		// a loop or variable that unrolled (and was not refused): the grant covers what it runs, so the options come from the expanded text
		const program = notReadOnly ? programOf(typedCommand, evalContext(ctx, subject)) : undefined;
		const expanded = program !== undefined && program.changed && program.problem === undefined ? program.text : undefined;
		const typedPrefixes = notReadOnly ? deriveCommandPrefixes(typedCommand, pathContext(ctx, subject)) : undefined;
		const grantText = expanded ?? typedCommand;
		const derived = !notReadOnly
			? undefined
			: expanded === undefined
				? typedPrefixes
				: deriveCommandPrefixes(expanded, pathContext(ctx, subject));
		// unrolled copies repeat their prefixes; a prefix the rule store would refuse is never offered
		const unique = derived?.filter((p, i) => derived.findIndex((q) => q.join(" ") === p.join(" ")) === i);
		const prefixes =
			unique === undefined || unique.length === 0 || (expanded !== undefined && !unique.every((p) => isRememberablePrefix(p)))
				? undefined
				: unique;
		const commands = prefixes?.map((p) => `\`${p.join(" ")}\``).join(", ");
		// a rule for a command that writes files covers it only while its targets stay in the project
		const scope = prefixes === undefined ? "" : scopeSuffix(grantText, pathContext(ctx, subject));
		const sessionLabel =
			prefixes === undefined
				? undefined
				: `Yes, and don't ask again for ${commands} this session${subject.child ? ", for me and my subagents" : ""}${prefixes.some(viaRtkToo) ? " (also via rtk)" : ""}${scope}`;
		// project allow rules don't apply in plan mode, so only default offers them
		const projectLabel =
			settingsState.config.projectCommandApprovals && prefixes !== undefined && subject.mode === "default"
				? `Yes, and always allow ${commands} in this project${scope}`
				: undefined;
		// one segment needing approval: let the user pick the granularity (same conditions as the session option)
		const ladder = sessionLabel !== undefined ? patternLadder(grantText, pathContext(ctx, subject)) : undefined;
		// No prefix can cover it: offer this exact text for the session, but never a command that removes things.
		// A child's answer is stored as an exact *pattern* in this session's list (which its siblings read too), so its
		// tokens must be writable as one; the verbatim list stays the parent user's own.
		const exactTokens = subject.child ? exactRuleTokens(commandOf(call.input), pathContext(ctx, subject)) : undefined;
		const exactCommand =
			notReadOnly &&
			typedPrefixes === undefined &&
			subject.mode === "default" &&
			!hasRemoval(commandOf(call.input)) &&
			(!subject.child || exactTokens !== undefined);
		const exactLabel = subject.child ? REMEMBER_EXACT_SHARED : REMEMBER_EXACT;
		// The persistent variant (a /keeper setting), also for children: saved to the child's own project. Without a token
		// rule (quoted text, a loop) the exact text is saved. Never for a program-running flag or an outside write.
		const projectExactAllowed =
			settingsState.config.projectExactCommands && exactCommand && !runsProgramOrWritesOutside(commandOf(call.input), ctx, subject);
		const projectExactCommandsTokens = projectExactAllowed ? projectExactCommandsTokensOf(commandOf(call.input), ctx, subject) : undefined;
		const projectExactVerbatim =
			projectExactAllowed && projectExactCommandsTokens === undefined ? projectVerbatimOf(commandOf(call.input)) : undefined;
		const projectExactOffered = projectExactCommandsTokens !== undefined || projectExactVerbatim !== undefined;
		// an outside read: offer to allow the directories (not for "/" or the home dir; those take the all-reads option)
		const grantDirs = readOffer(call, decision, ctx, subject);
		// a curl/wget GET to a host not yet allowed: offer the host (only when that is all the ask is about)
		const fetchMatch = decision.rule?.match === undefined || decision.rule.match === "unapprovedBash";
		const hostContext = call.toolName === "bash" && fetchMatch ? pathContext(ctx, subject) : undefined;
		const grantHosts = hostContext
			? fetchGrantHosts(commandOf(call.input), subject.cwd, scratchOf(hostContext), hostContext.fetchHosts)
			: [];
		const hostGrant = grantHosts.length > 0 ? grantHosts : undefined;
		// a cd into another git repository (CD_GIT_REASON): offer its repo roots; only where a plain bash ask or the default fallback reaches
		const gitContext =
			call.toolName === "bash" && (decision.rule === undefined || decision.rule.match === "unapprovedBash")
				? pathContext(ctx, subject)
				: undefined;
		const gitRoots = gitContext ? gitGrantRoots(commandOf(call.input), subject.cwd, scratchOf(gitContext), gitContext.gitRepos) : undefined;
		// running, writing or deleting in another directory (auto): offer to work in it for the session
		const runDirs = runsFreely(subject.mode) ? workGrantOffer(call, decision.rule?.match, pathContext(ctx, subject)) : undefined;
		// a `for` loop over a glob that only the loop-glob grant keeps from running: offer the grant when a dry run with it would allow
		const loopGlobsOffer = offerLoopGlobs(call, decision, ctx, subject);
		const pythonWhileOffer = offerPythonWhile(call, decision, ctx, subject);
		// a tool that is not built in, or a gateway call, that fell to default mode's fallback: offer its key for the session and the project
		const toolOffer =
			call.toolName !== "bash" && decision.rule === undefined && subject.mode === "default"
				? grantableTool(call.toolName, call.input, hintsOf(call.toolName))
				: undefined;
		// a secret ask: a session "yes" for this command or file, offered only when it would settle it (never over a dangerous one)
		const secretKey = offerSecretCall(call, decision, ctx, subject);
		const { primary, secondary } = dialogOptions({
			mode: subject.mode,
			toolName: call.toolName,
			ruleMatch: decision.rule?.match,
			sessionLabel: secretKey === undefined ? sessionLabel : undefined,
			projectLabel: secretKey === undefined ? projectLabel : undefined,
			exactCommand: secretKey === undefined && exactCommand,
			projectExactCommands: secretKey === undefined && projectExactOffered,
			readGrantLabel: grantDirs === undefined ? undefined : readGrantLabel(grantDirs),
			projectReadGrantLabel:
				grantDirs === undefined || !settingsState.config.projectReadApprovals || !readingSettles(call, grantDirs, ctx, subject)
					? undefined
					: projectReadGrantLabel(grantDirs),
			fetchGrantLabel: hostGrant === undefined ? undefined : fetchGrantLabel(hostGrant),
			projectFetchGrantLabel:
				hostGrant === undefined || !settingsState.config.projectCommandApprovals ? undefined : projectFetchGrantLabel(hostGrant),
			gitGrantLabel: gitRoots === undefined ? undefined : gitGrantLabel(gitRoots),
			runGrantLabel: runDirs === undefined ? undefined : runGrantLabel(runDirs),
			secretGrant: secretKey !== undefined,
			toolGrantLabel: toolOffer === undefined ? undefined : toolGrantLabel(toolOffer.key, toolOffer.risky, subject.child),
			projectToolGrantLabel:
				toolOffer === undefined || !settingsState.config.projectCommandApprovals
					? undefined
					: projectToolGrantLabel(toolOffer.key, toolOffer.risky),
			hasLadder: ladder !== undefined,
			child: subject.child,
			// a background child's reply carries no text back, so there is nowhere for feedback to go
			feedback: subject.remote === undefined,
			sharedEdits: subject.remote !== undefined,
			loopGlobsGrant: loopGlobsOffer,
			pythonWhileGrant: pythonWhileOffer,
		});
		return {
			notReadOnly,
			grantText,
			prefixes,
			sessionLabel,
			projectLabel,
			ladder,
			exactTokens,
			exactCommand,
			exactLabel,
			projectExactCommandsTokens,
			projectExactVerbatim,
			projectExactOffered,
			grantDirs,
			hostGrant,
			gitRoots,
			runDirs,
			toolOffer,
			secretKey,
			primary,
			secondary,
		};
	}

	/** Answers that allow once, switch the mode, or grant edits, reads, hosts, directories or tools; undefined when the choice is none of them. */
	function grantAnswer(answer: Answer): Settled | undefined {
		const { call, ctx, toolCallId, subject, recheck, relay, ui, choice, covered, report } = answer;
		const { grantDirs, hostGrant, gitRoots, runDirs, toolOffer, secretKey, primary } = answer.offers;
		if (choice === ALLOW_ONCE) {
			report(covered ? "covered" : "allow-once");
			return ALLOWED;
		}
		if ((choice === ALLOW_EDITS || choice === ALLOW_EDITS_SHARED) && primary.includes(choice)) {
			report("allow-edits", { grant: { kind: "edits" } });
			shareGrant(relay === undefined ? undefined : () => relay.setSessionFlag("edits"), () => {
				grantState.edits = true;
				syncGrants();
			});
			refreshStatus(ctx);
			ui.notify(
				"Edits in the working directory allowed for this session (until /new, /resume, fork or exit). Protected paths, outside paths and secrets still ask.",
				"info",
			);
			return ALLOWED;
		}
		if ((choice === ALLOW_LOOP_GLOBS || choice === ALLOW_LOOP_GLOBS_SHARED) && primary.includes(choice)) {
			report("remember-session", { remembered: "loops over globs", scope: "session", grant: { kind: "loop-globs" } });
			shareGrant(relay?.grantLoopGlobs === undefined ? undefined : () => relay.grantLoopGlobs?.(), () => {
				grantState.grants.allowLoopGlobs();
				syncGrants();
			});
			ui.notify(
				"Loops over globs allowed for this session (read-only bodies; a match starting with '-', a write or cd earlier in the command, and the scratch dir still ask). /permissions lists and removes it.",
				"info",
			);
			return ALLOWED;
		}
		if ((choice === ALLOW_PYTHON_WHILE || choice === ALLOW_PYTHON_WHILE_SHARED) && primary.includes(choice)) {
			report("remember-session", { remembered: "python while loops", scope: "session", grant: { kind: "python-while" } });
			shareGrant(relay?.grantPythonWhile === undefined ? undefined : () => relay.grantPythonWhile?.(), () => {
				grantState.grants.allowPythonWhile();
				syncGrants();
			});
			ui.notify(
				"Python `while` loops allowed for this session (a loop may not end or may fill memory; everything else the script does is still judged). /permissions lists and removes it.",
				"info",
			);
			return ALLOWED;
		}
		if (choice === SWITCH_TO_AUTO) {
			report("switch-auto");
			switchMode("auto", ctx);
			return ALLOWED;
		}
		if (choice === ALLOW_OUTSIDE_READS) {
			report("outside-reads", { grant: { kind: "outside-reads" } });
			shareGrant(relay === undefined ? undefined : () => relay.setSessionFlag("outsideReads"), () => {
				grantState.grants.allowOutsideReads();
				syncGrants();
			});
			ui.notify("Reads outside the working directory allowed for this session. Secrets still ask.", "info");
			return ALLOWED;
		}
		if (grantDirs !== undefined && choice === readGrantLabel(grantDirs)) {
			report("outside-read-dirs", { grant: { kind: "read-dirs", dirs: grantDirs } });
			shareGrant(relay?.grantReadDirs === undefined ? undefined : () => relay.grantReadDirs?.(grantDirs), () => addReadDirs(grantDirs));
			ui.notify(
				`Reads from ${grantDirs.map((d) => sanitizeForTerminal(`${d}/`)).join(", ")} allowed for this session. Secrets still ask; /permissions lists and removes it.`,
				"info",
			);
			return ALLOWED;
		}
		if (grantDirs !== undefined && settingsState.config.projectReadApprovals && choice === projectReadGrantLabel(grantDirs)) {
			report("project-read-approvals");
			saveReadDirsToProject(subject, ui, grantDirs);
			return ALLOWED;
		}
		if (hostGrant !== undefined && choice === fetchGrantLabel(hostGrant)) {
			report("fetch-hosts");
			shareGrant(relay?.grantFetchHosts === undefined ? undefined : () => relay.grantFetchHosts?.(hostGrant), () =>
				addFetchHosts(hostGrant),
			);
			ui.notify(
				`Fetches (curl/wget GET) from ${hostGrant.map((h) => sanitizeForTerminal(h)).join(", ")} allowed for this session; /permissions lists and removes it.`,
				"info",
			);
			return ALLOWED;
		}
		if (hostGrant !== undefined && settingsState.config.projectCommandApprovals && choice === projectFetchGrantLabel(hostGrant)) {
			report("project-fetch-hosts");
			saveFetchHostsToProject(subject, ui, hostGrant);
			return ALLOWED;
		}
		if (secretKey !== undefined && choice === secretGrantLabel(call.toolName)) {
			const covered = call.toolName === "bash" || call.toolName === "powershell" ? "this exact command" : `${call.toolName} on this path`;
			report("remember-session", { remembered: `${covered}, for the secret it touches`, scope: "session", grant: { kind: "secret-call" } });
			shareGrant(relay?.grantSecretCalls === undefined ? undefined : () => relay.grantSecretCalls?.([secretKey]), () =>
				addSecretCalls([secretKey]),
			);
			return ALLOWED;
		}
		if (runDirs !== undefined && choice === runGrantLabel(runDirs)) {
			report("remember-session", {
				remembered: `work in ${runDirs.map((r) => sanitizeForTerminal(`${r}/`)).join(", ")}`,
				scope: "session",
				grant: { kind: "run-dirs", dirs: runDirs },
			});
			shareGrant(relay?.grantRunDirs === undefined ? undefined : () => relay.grantRunDirs?.(runDirs), () => addRunDirs(runDirs));
			ui.notify(
				`Working in ${runDirs.map((r) => sanitizeForTerminal(`${r}/`)).join(", ")} is allowed for this session: read, write, run and delete there. Dangerous commands, secrets and protected paths still ask; /permissions lists and removes it.`,
				"info",
			);
			// judged again: the rest of the command may still need an answer
			const again = decide(call, ctx, subject);
			return again.action === "allow" ? ALLOWED : { block: ask(call, again, ctx, toolCallId, subject, recheck) };
		}
		if (gitRoots !== undefined && choice === gitGrantLabel(gitRoots)) {
			report("remember-session", {
				remembered: `git in ${gitRoots.map((r) => sanitizeForTerminal(`${r}/`)).join(", ")}`,
				scope: "session",
				grant: { kind: "git-dirs", dirs: gitRoots },
			});
			shareGrant(relay?.grantGitRepos === undefined ? undefined : () => relay.grantGitRepos?.(gitRoots), () => addGitRepos(gitRoots));
			ui.notify(
				`Git allowed in ${gitRoots.map((r) => sanitizeForTerminal(`${r}/`)).join(", ")} for this session. Dangerous git commands still ask.`,
				"info",
			);
			// judged again: the rest of the command may still need an answer
			const again = decide(call, ctx, subject);
			return again.action === "allow" ? ALLOWED : { block: ask(call, again, ctx, toolCallId, subject, recheck) };
		}
		if (toolOffer !== undefined && choice === toolGrantLabel(toolOffer.key, toolOffer.risky, subject.child)) {
			report("remember-session", { remembered: toolOffer.key, scope: "session" });
			shareGrant(relay?.grantTool === undefined ? undefined : () => relay.grantTool?.(toolOffer.key), () => addToolGrant(toolOffer.key));
			ui.notify(
				`Allowed for this session: ${toolOffer.key}${subject.child ? " (the parent and its subagents too)" : " (its subagents too)"}. /permissions lists and removes it.`,
				"info",
			);
			return ALLOWED;
		}
		if (
			toolOffer !== undefined &&
			settingsState.config.projectCommandApprovals &&
			choice === projectToolGrantLabel(toolOffer.key, toolOffer.risky)
		) {
			report("remember-project", { remembered: toolOffer.key, scope: "project" });
			saveToolToProject(subject, ui, toolOffer.key, relay);
			return ALLOWED;
		}
		return undefined;
	}

	/** Answers that remember the command; undefined when the choice is none of them. */
	function commandAnswer(answer: Answer): Settled | undefined {
		const { call, subject, ui, choice, report } = answer;
		const {
			prefixes,
			sessionLabel,
			projectLabel,
			exactTokens,
			exactCommand,
			exactLabel,
			projectExactCommandsTokens,
			projectExactVerbatim,
			projectExactOffered,
		} = answer.offers;
		if (choice === exactLabel && exactCommand) {
			const command = commandOf(call.input);
			// redacted before it is cut: a cut inside a quoted secret would leave a half that no rule can see
			const shown = redactCommand(command);
			report("remember-session", {
				remembered: `exact: ${shown.length > 80 ? `${shown.slice(0, 80)}\u2026` : shown}`,
				scope: "session",
				grant: { kind: "exact", ...(exactTokens === undefined ? {} : { tokens: true as const }) },
			});
			if (exactTokens === undefined) rememberVerbatim(command);
			else rememberForSession([{ tokens: exactTokens, exact: true }]);
			ui.notify(
				"Allowed for this session: this exact command, character for character. Plan mode still asks; /permissions lists and removes it.",
				"warning",
			);
			return ALLOWED;
		}
		if (choice === PROJECT_EXACT && projectExactOffered) {
			const shown = redactCommand(commandOf(call.input));
			report("remember-project", { remembered: `exact: ${shown.length > 80 ? `${shown.slice(0, 80)}\u2026` : shown}`, scope: "project" });
			if (projectExactCommandsTokens !== undefined) saveToProject(subject, ui, [{ tokens: projectExactCommandsTokens, exact: true }]);
			else if (projectExactVerbatim !== undefined) saveVerbatimToProject(subject, ui, projectExactVerbatim);
			return ALLOWED;
		}
		if (choice !== undefined && choice === sessionLabel && prefixes !== undefined) {
			report("remember-session", {
				remembered: prefixes.map((p) => `${p.join(" ")} *`).join(", "),
				scope: "session",
				grant: { kind: "prefixes", prefixes },
			});
			// Accepted with the Enter that chose the option — no second prompt.
			rememberForSession(prefixes.map((tokens) => ({ tokens, exact: false })));
			// The list is shared with plan mode: say so, since a remembered
			// command that writes (`git commit`) then runs there unasked too
			ui.notify(
				`Allowed for this session: ${prefixes.map((p) => p.join(" ")).join(", ")}\nThis also runs without asking in plan mode; /permissions lists it.`,
				"warning",
			);
			return ALLOWED;
		}
		if (choice !== undefined && choice === projectLabel && prefixes !== undefined) {
			report("remember-project", { remembered: prefixes.map((p) => `${p.join(" ")} *`).join(", "), scope: "project" });
			saveToProject(
				subject,
				ui,
				prefixes.map((tokens) => ({ tokens, exact: false })),
			);
			return ALLOWED;
		}
		return undefined;
	}

	interface Answer {
		call: ToolCall;
		ctx: ExtensionContext;
		toolCallId: string;
		subject: AskSubject;
		recheck: (() => boolean) | undefined;
		relay: AskSubject["relay"];
		ui: AskUI;
		choice: string | undefined;
		covered: boolean;
		report: (outcome: ChoiceOutcome, extra?: Partial<ChoiceEvent>) => void;
		offers: ReturnType<typeof offersOf>;
	}

	/** Permission dialog for an "ask" decision. Runs serialized. */
	async function ask(
		call: ToolCall,
		decision: Decision,
		ctx: ExtensionContext,
		toolCallId: string,
		subject: AskSubject = selfSubject(ctx),
		recheck?: () => boolean,
	): Promise<ToolCallBlock | undefined> {
		const description = describe(call);
		const mode = subject.mode;
		const matcher = decision.rule?.match ?? null;
		const target = targetOf(call);
		// A child never uses its own UI (the parent's user can't see it): a foreground child asks through the relay, a
		// background child through the parent's mailbox (askTheParent). When neither reaches a user, the ask is denied.
		const relay = subject.relay;
		if (
			subject.ui === undefined &&
			subject.child &&
			subject.remote === undefined &&
			childMode !== undefined &&
			canAskParent(settingsState.config, getAgentDir())
		) {
			return askTheParent(call, decision, ctx, toolCallId, subject);
		}
		if (subject.ui === undefined) {
			logChoice(pi, {
				toolCallId,
				tool: call.toolName,
				mode,
				target,
				matcher,
				options: { primary: [], secondary: [] },
				choice: null,
				outcome: "no-ui",
				waitMs: 0,
			});
			if (subject.child)
				return deny(
					relaylessChildDeny(
						description,
						asksState.parentAsks && backgroundAsksEnabled(settingsState.config) ? "the parent session has ended" : undefined,
					),
				);
			return deny(
				`"${description}" requires user approval, but no interactive user is available. Do not retry it. Continue with the parts of the task that need no approval, and say in your reply what you needed and why.`,
			);
		}
		const ui: AskUI = subject.ui;

		const offers = offersOf(call, decision, ctx, subject);
		const { notReadOnly, primary, secondary } = offers;

		// the claims come from the same expanded text the rules judged (bashWhy); the title below stays the typed command.
		// A background child's verified scratch claim shapes these reasons and nothing else: the offers above and every
		// re-decision below judge `subject`, which never carries it (docs/adr/0009-subagents.md, "The child's scratch dir").
		const judged = pathContext(ctx, subject);
		const explained = subject.explainScratchDir === undefined ? judged : { ...judged, scratchDir: subject.explainScratchDir };
		const why = notReadOnly ? bashWhy(commandOf(call.input), explained, coverSources(ctx, subject)) : [];
		// a rule file change shows what it does to recent answers before it is written; a failed check shows nothing
		let ruleLines: readonly string[] = [];
		try {
			ruleLines = subject.child ? [] : (ruleCheck?.(call.toolName, call.input as Record<string, unknown>, ctx) ?? []);
		} catch {
			ruleLines = [];
		}
		const hints = [...why, askHint(decision.rule?.match, commandOf(call.input), explained, decision.detail), ...ruleLines].filter(
			(line) => line !== undefined,
		);
		// the model's words, marked as its claim and on one line, so they can't pass for pi-keeper's own reason
		const claim = subject.escalation?.reason?.replace(/\s+/g, " ").trim().slice(0, CLAIM_LIMIT);
		if (claim) hints.push(`The model says: ${claim}`);
		// The command/path is model-controlled: segments are sanitized for the terminal (title.ts)
		const { label, main, lang } = describeParts(call);
		const title = dialogTitle([
			[seg(`Permission required (${subject.child ? "subagent, " : ""}${subject.mode} mode)`, "bold")],
			blankLine(),
			...commandLines(`  ${label}`, main, lang),
			...(hints.length === 0 ? [] : [blankLine(), ...hints.map((hint) => [seg(hint, "dim")])]),
		]);
		/** The More… list: same lines; the plain text notes where Esc goes (the TUI hints line says "Esc back"). */
		const backTitle = (): DialogTitle => ({ lines: title.lines, plain: title.plain.replace(/\n*$/, "\n\n  Esc goes back\n") });
		// Computed now, so a queued call sees the file as earlier answers left it; a cancelled ask must not wait for it
		const preview = await Promise.race([
			previewFor(call, subject.cwd).catch(() => undefined),
			new Promise<undefined>((resolve) => {
				if (subject.signal?.aborted === true) resolve(undefined);
				else subject.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			}),
		]);
		// a recheck that answers the dialog is logged as "covered", not as the user's answer
		let covered = false;
		const watched = recheck === undefined ? undefined : (): boolean => (covered = recheck());
		const show = (options: string[], back: boolean): Promise<string | undefined> =>
			ui.dialog(back ? backTitle() : title, preview, options, back ? "back" : "reject", watched);
		// The relayed dialog rings and sets the parent's working row itself; a background request
		// rings from the ask server, when it decides to open
		if (!subject.child && subject.remote === undefined) attention(ctx, "pi: permission needed");
		const askedAt = Date.now();
		const runDialogs = async (): Promise<string | undefined> => {
			for (;;) {
				const picked = await show(primary, false);
				if (picked !== MORE) return picked;
				// re-opened with the preview, so the diff or command stays visible
				const sub = await show(secondary, true);
				// Esc in the More list goes back; an abort ends the dialog
				if (sub !== undefined || subject.signal?.aborted === true) return sub;
			}
		};
		const choice = relay === undefined ? await whileWaiting(ctx, runDialogs) : await runDialogs();
		const waitMs = Date.now() - askedAt;
		/** One telemetry entry for the answer, whichever branch resolved it. */
		const report = (outcome: ChoiceOutcome, extra?: Partial<ChoiceEvent>): void => {
			if (subject.remote !== undefined) {
				// a request that ended some other way (cancelled, session over) is logged by the ask server
				if (subject.signal?.aborted === true) return;
				const denied = outcome === "reject" || outcome === "reject-feedback";
				const remoteOutcome: ChoiceOutcome = outcome === "covered" ? "covered" : denied ? "remote-denied" : "remote-allowed";
				logChoice(pi, {
					toolCallId,
					tool: call.toolName,
					mode,
					target,
					matcher,
					options: { primary, secondary },
					choice: choice ?? null,
					outcome: remoteOutcome,
					waitMs: Date.now() - subject.remote.receivedAt,
					via: "background",
					...extra,
				});
				return;
			}
			const refused = outcome === "reject" || outcome === "reject-feedback";
			logChoice(pi, {
				toolCallId,
				tool: call.toolName,
				mode,
				target,
				matcher,
				options: { primary, secondary },
				choice: choice ?? null,
				outcome:
					subject.escalation === undefined || outcome === "covered"
						? outcome
						: !refused
							? "escalated-allowed"
							: subject.signal?.aborted === true
								? "escalated-unanswered"
								: "escalated-denied",
				waitMs,
				...(childMode !== undefined ? { via: "child-relay" as const } : {}),
				...extra,
			});
		};

		const answer: Answer = { call, ctx, toolCallId, subject, recheck, relay, ui, choice, covered, report, offers };
		const granted = grantAnswer(answer);
		if (granted !== undefined) return granted.block;
		if (choice === REJECT_WITH_FEEDBACK) {
			const feedback = (await ui.input("What should pi do instead? (empty: just say no)"))?.trim();
			// With feedback the agent continues with it; without, a plain reject
			if (feedback !== undefined && feedback !== "") {
				report("reject-feedback", { feedback });
				subject.escalation?.onNote(feedback);
				return deny(`The user rejected "${description}" and said: ${feedback}\nFollow this instead of retrying the same call.`);
			}
		}
		if (choice === OTHER_PATTERN && offers.ladder !== undefined) {
			const saved = await patternFlow(subject, ui, offers.grantText, offers.ladder, toolCallId);
			if (saved !== undefined) {
				report("pattern-flow", saved);
				return undefined;
			}
			// Esc in the picker falls through to the reject below
		}
		const remembered = commandAnswer(answer);
		if (remembered !== undefined) return remembered.block;
		report("reject");
		// a background child's No ends that call only: it has no run of the parent's to stop
		if (subject.remote === undefined && subject.escalation === undefined) runState.rejectedThisRun = true;
		return deny(rejectionReason(description, subject.child), true);
	}

	/**
	 * "Allow a different command pattern…": pick or type a pattern, then a
	 * scope. true = the call is allowed (also when a typed pattern was invalid:
	 * allowed once); false = Esc at a step, which rejects like the main dialog.
	 */
	async function patternFlow(
		subject: AskSubject,
		ui: AskUI,
		command: string,
		ladder: readonly PatternChoice[],
		toolCallId: string,
	): Promise<{ grant?: SessionGrant } | undefined> {
		const shown = command.length > DESCRIBE_COMMAND_LIMIT ? `${command.slice(0, DESCRIBE_COMMAND_LIMIT)}\u2026` : command;
		const ladderTitle = dialogTitle([[seg("Which commands should be allowed?", "bold")], blankLine(), ...commandLines("  ", shown)]);
		const picked = await ui.dialog(ladderTitle, undefined, [...ladder.map((c) => c.label), TYPE_PATTERN], "reject");
		if (picked === undefined) return undefined;
		let pattern: Pattern;
		if (picked === TYPE_PATTERN) {
			const typed = await ui.input("Command pattern (e.g. git commit * or npm test)");
			if (typed === undefined) return undefined;
			const parsed = typed.trim() === "" ? { error: "empty pattern" } : parsePattern(typed, "allow");
			if ("error" in parsed) {
				ui.notify(sanitizeForTerminal(`Pattern not accepted (${parsed.error}); allowed once`), "warning");
				return {};
			}
			pattern = { tokens: parsed.tokens, exact: parsed.exact };
			const covers = coversCommand(
				command,
				{ cwd: subject.cwd, scratchDir: subject.scratchDir, sharedScratch: subject.mode !== "plan" },
				pattern.exact ? [] : [[...pattern.tokens]],
				pattern.exact ? [[...pattern.tokens]] : [],
			);
			if (!covers)
				ui.notify(sanitizeForTerminal(`\`${patternText(pattern)}\` doesn't cover this command; allowed once, rule still saved`), "warning");
		} else {
			const choice = ladder.find((c) => c.label === picked);
			if (choice === undefined) return undefined;
			pattern = { tokens: choice.tokens, exact: choice.exact };
		}
		const scopes = subject.mode === "default" ? [SCOPE_SESSION, SCOPE_PROJECT] : [SCOPE_SESSION];
		const scopeTitle = dialogTitle([[seg("Allow ", "bold"), seg(`\`${patternText(pattern)}\``, "command")]]);
		const scope = await ui.dialog(scopeTitle, undefined, scopes, "reject");
		if (scope === undefined) return undefined;
		if (scope === SCOPE_PROJECT) {
			logPattern(pi, toolCallId, patternText(pattern), "project");
			saveToProject(subject, ui, [pattern]);
			return {};
		}
		logPattern(pi, toolCallId, patternText(pattern), "session");
		rememberForSession([pattern]);
		ui.notify(
			sanitizeForTerminal(
				`Allowed for this session: ${patternText(pattern)}\nThis also runs without asking in plan mode; /permissions lists it.`,
			),
			"warning",
		);
		if (!pattern.exact) return { grant: { kind: "prefixes", prefixes: [pattern.tokens] } };
		// a typed exact pattern may name another command, which the kind alone cannot say
		return picked === TYPE_PATTERN ? {} : { grant: { kind: "exact", tokens: true } };
	}

	return { ask };
}
