import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildMode } from "../modes/prompts.ts";
import { ensureUserRuleDir, userRuleDir } from "../rulebook/rulebook.ts";
import { fireText, ruleFieldLines, rulesPanel, rulesText, type RulesViewInput } from "../rules-view.ts";
import { ruleActedCounts, ruleFireCounts } from "../rulebook/fires.ts";
import { sanitizeForTerminal } from "../preview.ts";
import type { KeeperConfig } from "../config.ts";
import { openRulePanel, sendToModel } from "./rule-panel.ts";
import { readRuleStats } from "../rulebook/stats.ts";
import type { PublicationState } from "./state.ts";
import type { RulebookState } from "../rulebook/state.ts";
import type { LoadedRulebook, RulebookRule } from "../rulebook/rulebook.ts";

export interface RulesCommandDeps {
	pi: ExtensionAPI;
	childMode: ChildMode | undefined;
	rulebookState: Pick<RulebookState, "fired" | "approved">;
	settingsState: { config: KeeperConfig };
	publicationState: Pick<PublicationState, "cwd">;
	syncRulebook: (ctx: { cwd: string }) => LoadedRulebook;
}

/** What the list shows, from one read of the rules. */
function view(
	state: { book: LoadedRulebook; lifetime: ReadonlyMap<string, number>; acted: ReadonlyMap<string, number> },
	fired: ReadonlySet<string>,
): RulesViewInput {
	return {
		rules: state.book.rules,
		disabled: state.book.disabled,
		untrusted: state.book.untrusted,
		problems: state.book.problems,
		fired,
		lifetime: state.lifetime,
		acted: state.acted,
	};
}

export function registerRulesCommand({ pi, childMode, rulebookState, settingsState, publicationState, syncRulebook }: RulesCommandDeps) {
	// The rulebook (rulebook.ts): behaviour rules that fire on the model's finished
	// answer. In a TUI a rule opens as a settings panel (rule-panel.ts); permission rules are /permissions.
	pi.registerCommand("rules", {
		description:
			"The rulebook rules (behaviour rules that fire on a bad answer): their fires, settings and New rule; /rules <name> opens one",
		getArgumentCompletions: (prefix) => {
			const wanted = prefix.trim().toLowerCase();
			const book = childMode === undefined ? syncRulebook({ cwd: publicationState.cwd ?? process.cwd() }) : undefined;
			const items = [...(book?.rules ?? []), ...(book?.disabled ?? [])]
				.filter((rule) => rule.name.toLowerCase().startsWith(wanted))
				.map((rule) => ({ value: rule.name, label: sanitizeForTerminal(rule.name), description: sanitizeForTerminal(rule.description) }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			ensureUserRuleDir(getAgentDir()); // first use: create the folder and an example rule
			const wanted = args.trim().toLowerCase();
			// read again on every screen: a turn or the panel itself may have changed the rules
			const read = () => {
				const book = syncRulebook(ctx);
				const all = [...book.rules, ...book.disabled];
				const stored = ruleFireCounts(getAgentDir(), ctx.cwd);
				const lifetime = new Map(all.map((r) => [r.name, (r.kind === "user" ? stored.user : stored.project)[r.name] ?? 0]));
				const storedActed = ruleActedCounts(getAgentDir(), ctx.cwd);
				const acted = new Map(all.map((r) => [r.name, (r.kind === "user" ? storedActed.user : storedActed.project)[r.name] ?? 0]));
				return { book, all, lifetime, acted };
			};
			const facts = (state: ReturnType<typeof read>, rule: RulebookRule) => ({
				stats: readRuleStats(getAgentDir(), ctx.cwd, rule.kind, rule.name),
				fired: rulebookState.fired.has(rule.name),
				count: state.lifetime.get(rule.name) ?? 0,
				...(rule.unlessRan === undefined ? {} : { acted: state.acted.get(rule.name) ?? 0 }),
			});
			const fires = (state: ReturnType<typeof read>, rule: RulebookRule): string =>
				rule.enabled
					? fireText(
							state.lifetime.get(rule.name) ?? 0,
							rulebookState.fired.has(rule.name),
							rule.unlessRan === undefined ? undefined : state.acted.get(rule.name),
						)
					: "off";
			const panelDeps = { pi, settingsState, rulebookState };
			let state = read();
			if (wanted !== "") {
				const rule = state.all.find((r) => r.name.toLowerCase() === wanted);
				if (rule === undefined) {
					const names = state.all.map((r) => r.name);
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
				if (ctx.mode === "tui") {
					await openRulePanel(ctx, panelDeps, rule, facts(state, rule));
					return;
				}
				ctx.ui.notify(
					sanitizeForTerminal(
						[
							`${rule.name} (${rule.kind}) — ${fires(state, rule)}`,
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
			if (ctx.mode !== "tui") {
				const { book } = state;
				if (book.rules.length === 0 && book.disabled.length === 0 && book.problems.length === 0 && book.untrusted.length === 0) {
					ctx.ui.notify(
						sanitizeForTerminal(
							`No rulebook rules. Put one .md file per rule in ${userRuleDir(getAgentDir())}/ (all projects) or <project>/.pi/rules/ (one project):\n\n---\ndescription: One line on what must not happen.\ncondition: (?i)\\bshould work\\b\n---\nDo not say "should work". Run it and quote the result.\n\n"condition" is a JavaScript regex matched against the end of the model's answer; the text below the dashes is the correction the model receives. /new-rule <what must not happen> has the model write one.`,
						),
						"info",
					);
					return;
				}
				ctx.ui.notify(sanitizeForTerminal(rulesText(view(state, rulebookState.fired))), "info");
				return;
			}
			// RB-21: the list, a rule, back to the list (read again), until Esc on the list
			let at: string | undefined;
			for (;;) {
				const pick = await rulesPanel(ctx, view(state, rulebookState.fired), at);
				if (pick === undefined) return;
				if (pick.kind === "new") {
					const words = (
						await ctx.ui.input(
							"New rule: what must the model not say or do?",
							"e.g. claims tests pass without running them; add 'project' for this project only",
						)
					)?.trim();
					if (words === undefined || words === "") {
						state = read();
						continue;
					}
					ctx.ui.notify(sendToModel(pi, ctx, `/new-rule ${words.replace(/\s+/g, " ")}`, true), "info");
					return;
				}
				at = pick.rule.name;
				// the rule as it is now, not as the list read it
				state = read();
				const rule = state.all.find((r) => r.file === pick.rule.file);
				if (rule === undefined) continue;
				if ((await openRulePanel(ctx, panelDeps, rule, facts(state, rule))) === "done") return;
				state = read();
			}
		},
	});
}
