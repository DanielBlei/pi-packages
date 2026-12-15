import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { ensureUserRuleDir, userRuleDir } from "../rulebook.ts";
import { fireText, ruleFieldLines, rulesPanel, rulesText } from "../rules-view.ts";
import { ruleActedCounts, ruleFireCounts } from "../rule-fires.ts";
import { sanitizeForTerminal } from "../preview.ts";
import type { RulebookState, PublicationState } from "./state.ts";
import type { LoadedRulebook, RulebookRule } from "../rulebook.ts";

export interface RulesCommandDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	rulebookState: Pick<RulebookState, "fired">;
	publicationState: Pick<PublicationState, "cwd">;
	syncRulebook: (ctx: { cwd: string }) => LoadedRulebook;
}

export function registerRulesCommand({ pi, childMode, rulebookState, publicationState, syncRulebook }: RulesCommandDeps) {
	// The rulebook (rulebook.ts): behaviour rules that fire on the model's finished
	// answer. Read-only, so it lists and explains; permission rules are /permissions.
	pi.registerCommand("rules", {
		description: "List the rulebook rules (behaviour rules that fire on a bad answer) and their fires; /rules <name> shows one",
		getArgumentCompletions: (prefix) => {
			const wanted = prefix.trim().toLowerCase();
			const book = childMode === undefined ? syncRulebook({ cwd: publicationState.cwd ?? process.cwd() }) : undefined;
			const items = (book?.rules ?? [])
				.filter((rule) => rule.name.toLowerCase().startsWith(wanted))
				.map((rule) => ({ value: rule.name, label: rule.name, description: rule.description }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			ensureUserRuleDir(getAgentDir()); // first use: create the folder and an example rule
			const book = syncRulebook(ctx);
			const wanted = args.trim().toLowerCase();
			const stored = ruleFireCounts(getAgentDir(), ctx.cwd);
			const lifetime = new Map(book.rules.map((r) => [r.name, (r.kind === "user" ? stored.user : stored.project)[r.name] ?? 0]));
			const storedActed = ruleActedCounts(getAgentDir(), ctx.cwd);
			const acted = new Map(book.rules.map((r) => [r.name, (r.kind === "user" ? storedActed.user : storedActed.project)[r.name] ?? 0]));
			const fires = (rule: RulebookRule): string =>
				fireText(
					lifetime.get(rule.name) ?? 0,
					rulebookState.fired.has(rule.name),
					rule.unlessRan === undefined ? undefined : acted.get(rule.name),
				);
			if (wanted !== "") {
				const rule = book.rules.find((r) => r.name.toLowerCase() === wanted);
				if (rule === undefined) {
					const names = book.rules.map((r) => r.name);
					ctx.ui.notify(
						sanitizeForTerminal(
							names.length === 0
								? `No rulebook rule is named ${args.trim()}.`
								: `No rulebook rule is named ${args.trim()}. Known: ${names.join(", ")}`,
						),
						"error",
					);
					return;
				}
				ctx.ui.notify(
					sanitizeForTerminal(
						[
							`${rule.name} (${rule.kind}) — ${fires(rule)}`,
							rule.description,
							`condition: ${rule.condition}`,
							...ruleFieldLines(rule),
							`file: ${rule.file}`,
							"",
							rule.body,
						].join("\n"),
					),
					"info",
				);
				return;
			}
			if (book.rules.length === 0 && book.problems.length === 0 && book.untrusted.length === 0) {
				ctx.ui.notify(
					sanitizeForTerminal(
						`No rulebook rules. Put one .md file per rule in ${userRuleDir(getAgentDir())}/ (all projects) or <project>/.pi/rules/ (one project):\n\n---\ndescription: One line on what must not happen.\ncondition: (?i)\\bshould work\\b\n---\nDo not say "should work". Run it and quote the result.\n\n"condition" is a JavaScript regex matched against the end of the model's answer; the text below the dashes is the correction the model receives.`,
					),
					"info",
				);
				return;
			}
			// a TUI gets the coloured view (rules-view.ts); anything else the plain listing
			const view = { rules: book.rules, untrusted: book.untrusted, problems: book.problems, fired: rulebookState.fired, lifetime, acted };
			if (ctx.mode === "tui") {
				await rulesPanel(ctx, view);
				return;
			}
			ctx.ui.notify(sanitizeForTerminal(rulesText(view)), "info");
		},
	});
}
