/** The rows in the transcript: a rule that fired, and a rule file that was checked. Custom entries never reach the model. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { PROBED_TYPES } from "./probe-events.ts";
import { FIRED_TYPES, type RuleFireRecord } from "./rulebook.ts";
import { sanitizeForTerminal } from "./terminal.ts";

export function registerCards(pi: ExtensionAPI): void {
	for (const type of FIRED_TYPES)
		pi.registerEntryRenderer(type, (entry, options, theme) => {
			const data = entry.data as Partial<RuleFireRecord> | undefined;
			if (data === undefined || typeof data.rule !== "string") return undefined;
			// the sentence is model text and the rest comes from a rule file: neither reaches the terminal raw
			const why =
				typeof data.description === "string" && data.description !== ""
					? theme.fg("dim", ` — ${sanitizeForTerminal(data.description)}`)
					: "";
			const head = data.action === "block" ? "⚠ rule blocked a command: " : "⚠ rule fired: ";
			const lines = [`${theme.fg("warning", head)}${sanitizeForTerminal(data.rule)}${why}`];
			if (typeof data.sentence === "string" && data.sentence !== "")
				lines.push(theme.fg("dim", `  “${sanitizeForTerminal(data.sentence)}”`));
			if (options.expanded)
				lines.push(
					theme.fg(
						"dim",
						sanitizeForTerminal(
							`${data.kind ?? "user"} rule · ${typeof data.at === "string" ? data.at : ""} · ${data.action === "block" ? "the command did not run, and the model was told why" : "the correction went to the model as a hidden message"} (see /rules ${data.rule})`,
						),
					),
				);
			return new Text(lines.join("\n"), 0, 0);
		});
	for (const type of PROBED_TYPES)
		pi.registerEntryRenderer(type, (entry, _options, theme) => {
			const data = entry.data as { rule?: unknown; lines?: unknown } | undefined;
			if (data === undefined || typeof data.rule !== "string" || !Array.isArray(data.lines)) return undefined;
			const lines = data.lines.filter((line): line is string => typeof line === "string").map(sanitizeForTerminal);
			const [head = "", ...rest] = lines;
			return new Text([`${theme.fg("accent", "✎ rule checked: ")}${head}`, ...rest.map((line) => theme.fg("dim", line))].join("\n"), 0, 0);
		});
}
