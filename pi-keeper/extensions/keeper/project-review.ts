/** The project rules: reading them and asking the user to load them. */

import { getAgentDir, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compilePermissions, RULES_FILE } from "../project-rules/parse.ts";
import { type LoadedRules, loadProjectRules } from "../project-rules/store.ts";
import { rulesPath, fileSignature } from "../project-rules/files.ts";
import { recordTrust } from "../project-rules/trust.ts";
import { countWork } from "../perf.ts";
import { guardedSelect } from "../dialog.ts";
import { withDialogLock } from "../dialog-lock.ts";
import { logRulesReview } from "../telemetry.ts";
import { sanitizeForTerminal } from "../preview.ts";
import { type ProjectState, LOAD_RULES, IGNORE_RULES } from "./shared.ts";
import { attention } from "./pure.ts";
import type { ProjectRulesState } from "./state.ts";

export interface ProjectReviewDeps {
	pi: ExtensionAPI;
	projectRulesState: ProjectRulesState;
	whileWaiting: <T>(ctx: ExtensionContext, run: () => Promise<T>) => Promise<T>;
}

export function createProjectReview({ pi, projectRulesState, whileWaiting }: ProjectReviewDeps) {
	const keyOf = (loaded: LoadedRules): string => `${loaded.file}:${loaded.hash ?? ""}`;

	/** allow rules apply only for a hash we recorded or the user approved; a file changed mid-run is untrusted. */
	const allowActive = (loaded: LoadedRules): boolean => loaded.trusted || projectRulesState.approvedKey === keyOf(loaded);

	/** The project rules, re-read only when the file's stat signature changes: runs on every decision. */
	function syncProject(ctx: { cwd: string }): ProjectState {
		countWork("projectSync");
		const file = rulesPath(ctx.cwd);
		const signature = fileSignature(file);
		if (projectRulesState.state?.file === file && projectRulesState.state.signature === signature) return projectRulesState.state;
		const loaded = loadProjectRules(ctx.cwd, getAgentDir());
		projectRulesState.state = {
			file,
			signature,
			loaded,
			permissions: compilePermissions(loaded.rules, allowActive(loaded), loaded.broken),
		};
		return projectRulesState.state;
	}

	/** Warn about malformed entries; ask whether to load allow rules we haven't seen. */
	async function reviewProject(ctx: ExtensionContext): Promise<void> {
		const { loaded } = syncProject(ctx);
		const key = keyOf(loaded);
		const problems = [
			...loaded.rules.warnings,
			...(loaded.broken === undefined ? [] : [`every shell command asks until the file is fixed: ${loaded.broken}`]),
		];
		if (ctx.hasUI && problems.length > 0 && projectRulesState.warnedKey !== key) {
			projectRulesState.warnedKey = key;
			ctx.ui.notify(sanitizeForTerminal(`pi-keeper: ignored in ${loaded.file}:\n${problems.join("\n")}`), "warning");
		}
		// command, read and fetch rules all take effect only once the file is trusted
		const allow = [
			...loaded.rules.allow,
			...loaded.rules.readDirs,
			...loaded.rules.fetchHosts,
			...loaded.rules.allowVerbatim,
			...loaded.rules.allowTools,
		];
		if (allow.length === 0 || allowActive(loaded) || projectRulesState.ignoredKey === key || !ctx.hasUI) return;
		const shown = allow.slice(0, 20).map((r) => `  ${r.text}`);
		if (allow.length > 20) shown.push(`  …and ${allow.length - 20} more`);
		attention(ctx, "pi: rules need review");
		const choice = await whileWaiting(ctx, () =>
			withDialogLock(
				ctx,
				() =>
					guardedSelect(
						ctx,
						`Load ${allow.length} allow rule${allow.length === 1 ? "" : "s"} from ${RULES_FILE}?\n(The file was not written by pi-keeper or changed since; allowed commands, reads, fetches and tool calls run without asking.)`,
						[LOAD_RULES, IGNORE_RULES],
						"ignore for this session",
						{ label: "allow rules", text: shown.join("\n") },
					),
				ctx.signal,
			),
		);
		if (choice === LOAD_RULES) {
			logRulesReview(pi, "load", allow.length);
			projectRulesState.approvedKey = key;
			try {
				recordTrust(getAgentDir(), loaded.file, loaded.hash ?? "");
			} catch (error) {
				// approved for this session only
				if (ctx.hasUI) ctx.ui.notify(sanitizeForTerminal((error as Error).message), "warning");
			}
			ctx.ui.notify(`Loaded ${allow.length} allow rule${allow.length === 1 ? "" : "s"} from ${RULES_FILE}`, "info");
		} else {
			logRulesReview(pi, "ignore", allow.length);
			projectRulesState.ignoredKey = key;
		}
		projectRulesState.state = undefined;
	}

	return { keyOf, allowActive, syncProject, reviewProject };
}
