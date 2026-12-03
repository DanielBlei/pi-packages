/** Saving rules to the project file. */

import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { commandEffects } from "../bash/segment.ts";
import { scratchOf } from "../bash/paths.ts";
import { exactRuleTokens, deriveCommandPrefixes } from "../bash/prefix-grants.ts";
import type { PathContext } from "../bash/scan.ts";
import { parseRule, verbatimRuleFor, RULES_FILE, readDirRuleFor, fetchRuleFor, type ProjectPermissions } from "../project-rules/parse.ts";
import { exactRuleFor, saveRules, ruleFor } from "../project-rules/store.ts";
import type { UiRelay } from "../ui-relay.ts";
import { sanitizeForTerminal } from "../preview.ts";
import type { AskSubject, AskUI, Pattern } from "./shared.ts";
import { shareGrant } from "./pure.ts";
import type { ProjectRulesState } from "./state.ts";
import type { LoadedRules } from "../project-rules/store.ts";
import type { ProjectState } from "./shared.ts";

export interface ProjectSavesDeps {
	projectRulesState: Pick<ProjectRulesState, "state">;
	pathContext: (ctx: ExtensionContext, subject?: AskSubject, project?: ProjectPermissions) => PathContext;
	allowActive: (loaded: LoadedRules) => boolean;
	syncProject: (ctx: { cwd: string }) => ProjectState;
	addReadDirs: (dirs: readonly string[]) => void;
	addFetchHosts: (hosts: readonly string[]) => void;
	addToolGrant: (key: string) => void;
	rememberVerbatim: (command: string) => void;
	rememberForSession: (patterns: readonly Pattern[]) => void;
}

export function createProjectSaves({
	projectRulesState,
	pathContext,
	allowActive,
	syncProject,
	addReadDirs,
	addFetchHosts,
	addToolGrant,
	rememberVerbatim,
	rememberForSession,
}: ProjectSavesDeps) {
	/**
	 * The tokens of a project exact rule for `command`, when one is
	 * representable: single segment needing approval, and a rule body the
	 * project file accepts (parseRule re-checks the same conditions saveRules
	 * will). Undefined otherwise — the dialog then offers the session option
	 * only.
	 */
	function projectExactCommandsTokensOf(command: string, ctx: ExtensionContext, subject: AskSubject): string[] | undefined {
		const tokens = exactRuleTokens(command, pathContext(ctx, subject));
		if (tokens === undefined || tokens.length === 0) return undefined;
		const parsed = parseRule(exactRuleFor(tokens), "allow");
		return "error" in parsed ? undefined : tokens;
	}

	/**
	 * A program-running flag (`sed '1e id'`, `git -c`, `find -exec`), or a write
	 * whose targets don't pass the project check (outside, protected, secret or
	 * unknown): no project exact rule for it. A write inside the project keeps
	 * the option (deriveCommandPrefixes is undefined exactly for the failing writes).
	 */
	function runsProgramOrWritesOutside(command: string, ctx: ExtensionContext, subject: AskSubject): boolean {
		const pc = pathContext(ctx, subject);
		const effects = commandEffects(command, pc.cwd, scratchOf(pc), pc.fetchHosts, pc.gitRepos);
		if (effects?.includes("exec") === true) return true;
		return effects?.includes("write") === true && deriveCommandPrefixes(command, pc) === undefined;
	}

	/**
	 * Write `BashExact(<command text>)` to the project file and tell the user.
	 * Like saveToProject: if the file holds unreviewed rules, or the write
	 * fails, the command applies for the session instead.
	 */
	function saveVerbatimToProject(where: { cwd: string }, ui: AskUI, command: string): void {
		const { loaded } = syncProject(where);
		try {
			const saved = saveRules(where.cwd, getAgentDir(), "allow", [verbatimRuleFor(command)], allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			if (saved.trusted) {
				ui.notify(`Saved to ${RULES_FILE} as this exact text, character for character (default mode only; /permissions lists it)`, "info");
			} else {
				// the file held rules nobody reviewed: don't bless them with our write
				rememberVerbatim(command);
				ui.notify(`Saved to ${RULES_FILE}, but it holds unreviewed rules, so this exact command applies only for this session`, "warning");
			}
		} catch (error) {
			rememberVerbatim(command);
			ui.notify(
				sanitizeForTerminal(
					`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}\nAllowed for this session instead.`,
				),
				"error",
			);
		}
	}

	/**
	 * Write allow rules to the project file and tell the user. If the file
	 * holds unreviewed rules, or the write fails, the rules apply for the
	 * session instead.
	 */
	function saveToProject(where: { cwd: string }, ui: AskUI, patterns: readonly Pattern[]): void {
		const { loaded } = syncProject(where);
		const names = patterns.map((p) => p.tokens.join(" ") + (p.exact ? " (exact)" : "")).join(", ");
		try {
			const entries = patterns.map((p) => (p.exact ? exactRuleFor(p.tokens) : ruleFor(p.tokens)));
			const saved = saveRules(where.cwd, getAgentDir(), "allow", entries, allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			if (saved.trusted) {
				ui.notify(`Saved to ${RULES_FILE}: ${names} (default mode only; /permissions lists them)`, "info");
			} else {
				// the file held rules nobody reviewed: don't bless them with our write
				rememberForSession(patterns);
				ui.notify(`Saved to ${RULES_FILE}, but it holds unreviewed rules, so these apply only for this session`, "warning");
			}
		} catch (error) {
			rememberForSession(patterns);
			ui.notify(
				sanitizeForTerminal(
					`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}\nAllowed for this session instead.`,
				),
				"error",
			);
		}
	}

	/** "Yes, and always allow reading from <dir>/ in this project": Read(<dir>/**) allow rules; the session grant when the file can't take them. */
	function saveReadDirsToProject(where: { cwd: string }, ui: AskUI, dirs: readonly string[]): void {
		const { loaded } = syncProject(where);
		const shown = dirs.map((d) => sanitizeForTerminal(`${d}/`)).join(", ");
		try {
			const saved = saveRules(where.cwd, getAgentDir(), "allow", dirs.map(readDirRuleFor), allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			if (saved.trusted) {
				ui.notify(`Saved to ${RULES_FILE}: reads from ${shown}. Secrets still ask; /permissions lists and removes it.`, "info");
			} else {
				addReadDirs(dirs);
				ui.notify(
					`Saved to ${RULES_FILE}, but it holds unreviewed rules, so reads from ${shown} are allowed only for this session`,
					"warning",
				);
			}
		} catch (error) {
			addReadDirs(dirs);
			ui.notify(
				sanitizeForTerminal(
					`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}\nReads from ${shown} allowed for this session instead.`,
				),
				"error",
			);
		}
	}

	/** "Yes, and always allow `<key>` in this project": the allow rule `Tool(x)` / `Mcp(server/tool)`; the session grant when the file can't take it. */
	function saveToolToProject(where: { cwd: string }, ui: AskUI, key: string, relay: UiRelay | undefined): void {
		const { loaded } = syncProject(where);
		const shared = (): void =>
			shareGrant(relay?.grantTool === undefined ? undefined : () => relay.grantTool?.(key), () => addToolGrant(key));
		try {
			const saved = saveRules(where.cwd, getAgentDir(), "allow", [key], allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			if (saved.trusted) {
				ui.notify(`Saved to ${RULES_FILE}: ${key}; /permissions lists and removes it.`, "info");
			} else {
				shared();
				ui.notify(`Saved to ${RULES_FILE}, but it holds unreviewed rules, so ${key} is allowed only for this session`, "warning");
			}
		} catch (error) {
			shared();
			ui.notify(
				sanitizeForTerminal(
					`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}\n${key} allowed for this session instead.`,
				),
				"error",
			);
		}
	}

	/** "Yes, and always allow fetching from <host> in this project": Fetch(<host>) allow rules; the session grant when the file can't take them. */
	function saveFetchHostsToProject(where: { cwd: string }, ui: AskUI, hosts: readonly string[]): void {
		const { loaded } = syncProject(where);
		const shown = hosts.map((h) => sanitizeForTerminal(h)).join(", ");
		try {
			const saved = saveRules(where.cwd, getAgentDir(), "allow", hosts.map(fetchRuleFor), allowActive(loaded) ? loaded.hash : undefined);
			projectRulesState.state = undefined;
			if (saved.trusted) {
				ui.notify(`Saved to ${RULES_FILE}: fetches from ${shown}; /permissions lists and removes it.`, "info");
			} else {
				addFetchHosts(hosts);
				ui.notify(
					`Saved to ${RULES_FILE}, but it holds unreviewed rules, so fetches from ${shown} are allowed only for this session`,
					"warning",
				);
			}
		} catch (error) {
			addFetchHosts(hosts);
			ui.notify(
				sanitizeForTerminal(
					`Could not save to ${RULES_FILE}: ${error instanceof Error ? error.message : String(error)}\nFetches from ${shown} allowed for this session instead.`,
				),
				"error",
			);
		}
	}

	return {
		projectExactCommandsTokensOf,
		runsProgramOrWritesOutside,
		saveVerbatimToProject,
		saveToProject,
		saveReadDirsToProject,
		saveToolToProject,
		saveFetchHostsToProject,
	};
}
