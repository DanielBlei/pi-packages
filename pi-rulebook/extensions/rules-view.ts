/**
 * The `/rules` view: the rulebook, in colours from the active theme.
 *
 * `ctx.ui.notify` renders its text muted, and it cannot carry per-token colour
 * (the message goes through `sanitizeForTerminal`), so a listing that should
 * read like the rest of the UI is a small TUI component instead: name, source
 * and fire count in their own colours, then the rule's description. Enter on a
 * rule hands it back to `/rules` (rules-command.ts), which opens it as a
 * settings panel (rule-panel.ts); Enter on "New rule" hands that back too.
 *
 * `rulesRows` and `renderRulesList` are pure and take a narrow theme, so the
 * layout and the colours are unit-tested without a session
 * (tests/unit/rules-view.test.ts). The component adds only key handling.
 */

import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { withDialogLock } from "./dialog-lock.ts";
import { shownUserRuleDir } from "./paths.ts";
import type { RulebookRule } from "./rulebook.ts";
import { sanitizeForTerminal } from "./terminal.ts";

/** The part of pi's theme this view uses; a fake object is enough to test it. */
export interface RulesTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** One line of the list, before colours. */
export type RulesRow =
	| { readonly kind: "rule"; readonly rule: RulebookRule; readonly fired: boolean; readonly count: number; readonly acted?: number }
	/** A project rule file waiting for its one-time review. */
	| { readonly kind: "untrusted"; readonly file: string }
	/** A rule file that could not be read at all. */
	| { readonly kind: "problem"; readonly file: string; readonly problem: string }
	/** Write a new rule with the model (`/new-rule`). */
	| { readonly kind: "new" };

/** What the list was closed with: a rule to open, a new rule to write, or nothing (Esc). */
export type RulesPick = { readonly kind: "open"; readonly rule: RulebookRule } | { readonly kind: "new" } | undefined;

export interface RulesViewInput {
	readonly rules: readonly RulebookRule[];
	readonly untrusted: readonly { readonly file: string }[];
	readonly problems: readonly { readonly file: string; readonly problem: string }[];
	/** Rule names that fired this session. */
	readonly fired: ReadonlySet<string>;
	/** Lifetime fires by rule name: a user rule's across all projects, a project rule's in this project. */
	readonly lifetime?: ReadonlyMap<string, number>;
	/** Lifetime acted-on fires of `unless-ran` rules, by rule name (RB-6). */
	readonly acted?: ReadonlyMap<string, number>;
	/** Rules turned off (RB-16): listed after the others, marked off. */
	readonly disabled?: readonly RulebookRule[];
}

/** The rows to show: every rule, then the files that did not become one. */
export function rulesRows({ rules, untrusted, problems, fired, lifetime, acted, disabled = [] }: RulesViewInput): RulesRow[] {
	return [
		...[...rules, ...disabled].map(
			(rule): RulesRow => ({
				kind: "rule",
				rule,
				fired: fired.has(rule.name),
				count: lifetime?.get(rule.name) ?? 0,
				...(rule.unlessRan === undefined ? {} : { acted: acted?.get(rule.name) ?? 0 }),
			}),
		),
		...untrusted.map((entry): RulesRow => ({ kind: "untrusted", file: entry.file })),
		...problems.map((entry): RulesRow => ({ kind: "problem", file: entry.file, problem: entry.problem })),
	];
}

const SEP = " · ";
/**
 * "12 fires · 9 acted · fired this session", "12 fires", "not fired yet". A fire this session counts even if the
 * store could not be written. `acted` is given for `unless-ran` rules only (RB-6).
 */
export function fireText(count: number, fired: boolean, acted?: number): string {
	const total = Math.max(count, fired ? 1 : 0);
	if (total === 0) return "not fired yet";
	return `${total} ${total === 1 ? "fire" : "fires"}${acted === undefined ? "" : ` · ${acted} acted`}${fired ? " · fired this session" : ""}`;
}

/** The optional fields of a rule, one `name: value` line each, for the detail views. */
export function ruleFieldLines(rule: RulebookRule): string[] {
	const lines: string[] = [];
	if (rule.on.join() !== "reply") lines.push(`on: ${rule.on.join(", ")}`);
	if (rule.action !== "correct") lines.push(`action: ${rule.action}`);
	if (rule.intent !== undefined) lines.push(`intent: ${rule.intent}`);
	if (rule.except !== undefined) lines.push(`except: ${rule.except.source}`);
	if (rule.unlessRan !== undefined) lines.push(`unless-ran: ${rule.unlessRan.source}`);
	if (rule.request !== undefined) lines.push(`${rule.request.mode}: ${rule.request.pattern.source}`);
	if (rule.judge !== "off") lines.push(`judge: ${rule.judge}`);
	if (rule.refire) lines.push("refire: true");
	const examples = rule.examples.fires.length + rule.examples.quiet.length;
	if (examples > 0) lines.push(`examples: ${rule.examples.fires.length} fire, ${rule.examples.quiet.length} quiet`);
	const messages = rule.examples.asked.length + rule.examples.notAsked.length;
	if (messages > 0) lines.push(`messages: ${rule.examples.asked.length} asked, ${rule.examples.notAsked.length} not asked`);
	return lines;
}
const baseName = (file: string): string => file.split("/").pop() ?? file;

/**
 * Wrap one logical line to `width`. pi-tui throws when a rendered line is wider
 * than the terminal, and a rule's description, regex, file path or problem text
 * is user-written and can be any length; nothing here may emit a long line.
 * Continuation lines get `indent`. A single token longer than the width (a regex
 * has no spaces) is broken by the wrapper; the final clamp is a safety net.
 */
export function wrapLine(text: string, width: number, indent = ""): string[] {
	const room = Math.max(1, width - visibleWidth(indent));
	const parts = wrapTextWithAnsi(text, Math.max(1, width));
	const lines: string[] = [];
	for (const [index, part] of parts.entries()) {
		if (index === 0) lines.push(part);
		else lines.push(...wrapTextWithAnsi(part, room).map((piece) => `${indent}${piece}`));
	}
	return (lines.length === 0 ? [""] : lines).map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
}

/** The coloured list, one line per row. `selected` is skipped when it points at a non-rule row. */
export function renderRulesList(theme: RulesTheme, rows: readonly RulesRow[], selected: number, width: number): string[] {
	const sep = theme.fg("dim", SEP);
	const out: string[] = [];
	for (const [index, row] of rows.entries()) {
		const cursor = index === selected ? theme.fg("accent", "> ") : "  ";
		if (row.kind === "untrusted") {
			out.push(
				...wrapLine(
					`${cursor}${theme.fg("warning", baseName(sanitizeForTerminal(row.file)))}${sep}${theme.fg("warning", "needs review")}${sep}${theme.fg("text", "a project rule file; asked on the next prompt")}`,
					width,
					"    ",
				),
			);
			continue;
		}
		if (row.kind === "problem") {
			out.push(
				...wrapLine(
					`${cursor}${theme.fg("error", baseName(sanitizeForTerminal(row.file)))}${sep}${theme.fg("error", "skipped")}${sep}${theme.fg("text", sanitizeForTerminal(row.problem))}`,
					width,
					"    ",
				),
			);
			continue;
		}
		if (row.kind === "new") {
			out.push(
				...wrapLine(
					`${cursor}${theme.bold(theme.fg(index === selected ? "accent" : "mdLink", "+ New rule…"))}${sep}${theme.fg("text", "describe what must not happen; the model writes the rule (/new-rule)")}`,
					width,
					"    ",
				),
			);
			continue;
		}
		const name = theme.bold(theme.fg(index === selected ? "accent" : "mdLink", sanitizeForTerminal(row.rule.name)));
		const source = row.rule.kind === "user" ? theme.fg("success", "user") : theme.fg("warning", "project");
		const fires = row.rule.enabled
			? theme.fg(row.fired || row.count > 0 ? "success" : "muted", fireText(row.count, row.fired, row.acted))
			: theme.fg("muted", "off");
		out.push(
			...wrapLine(
				`${cursor}${name}${sep}${source}${sep}${fires}${sep}${theme.fg("text", sanitizeForTerminal(row.rule.description))}`,
				width,
				"    ",
			),
		);
	}
	return out;
}

/** One rule in full: where it lives, what makes it fire, and what it says. */
export function renderRuleDetail(
	theme: RulesTheme,
	rule: RulebookRule,
	fired: boolean,
	width: number,
	count = 0,
	acted?: number,
): string[] {
	const lines: string[] = [
		...wrapLine(
			`${theme.bold(theme.fg("accent", sanitizeForTerminal(rule.name)))}${theme.fg("dim", SEP)}${rule.kind === "user" ? theme.fg("success", "user") : theme.fg("warning", "project")}${theme.fg("dim", SEP)}${theme.fg(fired || count > 0 ? "success" : "muted", fireText(count, fired, rule.unlessRan === undefined ? undefined : (acted ?? 0)))}`,
			width,
		),
		...wrapLine(theme.fg("text", sanitizeForTerminal(rule.description)), width),
		"",
		...wrapLine(theme.fg("dim", "condition"), width),
		...wrapLine(theme.fg("mdCode", sanitizeForTerminal(rule.condition)), width, "  "),
		...ruleFieldLines(rule).flatMap((line) => wrapLine(theme.fg("dim", sanitizeForTerminal(line)), width, "  ")),
		...wrapLine(theme.fg("dim", "file"), width),
		...wrapLine(theme.fg("dim", sanitizeForTerminal(rule.file)), width, "  "),
		"",
	];
	for (const line of sanitizeForTerminal(rule.body).split("\n"))
		lines.push(...(line === "" ? [""] : wrapLine(theme.fg("text", line), width)));
	return lines;
}

function listScreen(theme: RulesTheme, rows: readonly RulesRow[], selected: number, width: number): string[] {
	const header = `${theme.bold(theme.fg("text", "Rulebook rules"))}${theme.fg("dim", " · behaviour rules for what the model says and runs")}`;
	const empty = rows.some((row) => row.kind !== "new")
		? []
		: [
				theme.fg("text", "No rulebook rules yet."),
				theme.fg(
					"dim",
					`Put one .md file per rule in ${shownUserRuleDir(getAgentDir())}/ (all projects) or <project>/.pi/rulebook/ (one project).`,
				),
				"",
			];
	const body = [...empty, ...renderRulesList(theme, rows, selected, width)];
	const footer = theme.fg("dim", "  ↑↓ select · Enter opens · Esc close");
	return [...wrapLine(header, width), "", ...body.flatMap((line) => wrapLine(line, width, "  ")), "", ...wrapLine(footer, width)];
}

/** The plain-text form for a session without a TUI: same facts, no colours. */
export function rulesText(input: RulesViewInput): string {
	const lines = ["Rulebook rules (behaviour rules for what the model says and runs):"];
	for (const row of rulesRows(input)) {
		if (row.kind === "new") continue;
		if (row.kind === "untrusted") lines.push(`  ${baseName(row.file)} · project · needs review (asked on the next prompt)`);
		else if (row.kind === "problem") lines.push(`  ${baseName(row.file)} · skipped: ${row.problem}`);
		else
			lines.push(
				`  ${row.rule.name} · ${row.rule.kind} · ${row.rule.enabled ? fireText(row.count, row.fired, row.acted) : "off"} · ${row.rule.description}`,
			);
	}
	lines.push(
		`A fired rule sends one hidden correction and shows a card. New rules go in ${shownUserRuleDir(getAgentDir())}/ or .pi/rulebook/. /rules <name> shows one.`,
	);
	return lines.join("\n");
}

/**
 * Open the list and resolve with what was picked when it closes (RB-21). A host
 * without a TUI (RPC, print) gets nothing here: the caller keeps its plain-text
 * path for those. `at` is the rule name to start on, so coming back from a rule
 * keeps the place.
 */
export async function rulesPanel(
	ctx: ExtensionContext,
	input: RulesViewInput,
	at: string | undefined,
	closed: AbortSignal,
): Promise<RulesPick> {
	if (ctx.mode !== "tui") return undefined;
	const rows: RulesRow[] = [...rulesRows(input), { kind: "new" }];
	const opens = (row: RulesRow | undefined): boolean => row?.kind === "rule" || row?.kind === "new";
	return withDialogLock(
		ctx,
		() =>
			ctx.ui.custom<RulesPick>((_tui, piTheme, _keybindings, finish) => {
				const theme = piTheme as unknown as RulesTheme;
				const named = rows.findIndex((row) => row.kind === "rule" && row.rule.name === at);
				// only rules and "New rule" open; a status row is informational
				let selected = named !== -1 ? named : rows.findIndex(opens);
				return {
					render(width: number): string[] {
						return listScreen(theme, rows, selected, width);
					},
					invalidate(): void {},
					handleInput(data: string): void {
						if (matchesKey(data, Key.escape) || data === "q") return finish(undefined);
						if (matchesKey(data, Key.up) || data === "k") {
							for (let index = selected - 1; index >= 0; index--)
								if (opens(rows[index])) {
									selected = index;
									break;
								}
							return;
						}
						if (matchesKey(data, Key.down) || data === "j") {
							const next = rows.findIndex((row, index) => index > selected && opens(row));
							selected = next === -1 ? selected : next;
							return;
						}
						if (matchesKey(data, Key.enter)) {
							const row = rows[selected];
							if (row?.kind === "rule") return finish({ kind: "open", rule: row.rule });
							if (row?.kind === "new") return finish({ kind: "new" });
						}
					},
				} satisfies Component;
			}),
		closed,
	);
}
