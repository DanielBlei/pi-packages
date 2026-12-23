import { sanitizeForTerminal } from "../preview.ts";
/** Rows in the transcript: why a call ran, and which rule fired. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, Text } from "@earendil-works/pi-tui";
import { RULE_FIRED_ENTRY, type RuleFireRecord } from "../rulebook/rulebook.ts";
import { RULE_PROBED_ENTRY } from "../rulebook/probe-events.ts";
import type { CallsState } from "./state.ts";

export interface RenderersDeps {
	pi: ExtensionAPI;
	callsState: Pick<CallsState, "callNotes">;
}

export function registerRenderers({ pi, callsState }: RenderersDeps) {
	/** The bash call row plus a dim line saying why it ran without asking; the note is read at render time. */
	class NotedCall implements Component {
		inner!: Component;
		toolCallId = "";
		dim: (text: string) => string = (text) => text;
		// pi-tui's own return type (string[] before 1.8, readonly string[] since), so it typechecks against either
		render(width: number): ReturnType<Component["render"]> {
			const lines = this.inner.render(width);
			const note = callsState.callNotes.get(this.toolCallId);
			return note === undefined ? lines : [...lines, truncateToWidth(this.dim(`  ${note}`), width)];
		}
		invalidate(): void {
			this.inner.invalidate();
		}
	}

	// Older Pi versions exposed registerToolRenderer for wrapping built-in rows.
	// Keep the enhancement when that optional API exists, but do not make the
	// extension fail to load against newer APIs where it was removed.
	interface LegacyToolRendererAPI {
		registerToolRenderer(resolver: (toolName: string, next: () => any) => any): void;
	}

	const legacyRendererAPI = pi as ExtensionAPI & Partial<LegacyToolRendererAPI>;

	if (legacyRendererAPI.registerToolRenderer !== undefined) {
		legacyRendererAPI.registerToolRenderer((toolName: string, next: () => any) => {
			const inner = next();
			const renderCall = inner?.renderCall;
			if (toolName !== "bash" || inner === undefined || renderCall === undefined) return inner;
			return {
				...inner,
				renderCall(args: any, theme: any, context: any) {
					const previous = context.lastComponent instanceof NotedCall ? context.lastComponent : undefined;
					const wrapper = previous ?? new NotedCall();
					wrapper.inner = renderCall(args, theme, { ...context, lastComponent: previous?.inner });
					wrapper.toolCallId = context.toolCallId;
					wrapper.dim = (text: string) => theme.fg("dim", text);
					return wrapper;
				},
			};
		});
	}

	/**
	 * The rule-fire card. One `custom` entry per fired rule is both the session
	 * record and the row, so nothing can disagree about what fired; custom entries
	 * never reach the model. TUI only — a headless session reads `/rules`.
	 */
	const entryRenderers = pi as ExtensionAPI & {
		registerEntryRenderer?: (
			customType: string,
			renderer: (
				entry: { data?: unknown },
				options: { expanded: boolean },
				theme: { fg(color: string, text: string): string },
			) => Component,
		) => void;
	};

	if (entryRenderers.registerEntryRenderer !== undefined) {
		entryRenderers.registerEntryRenderer(RULE_FIRED_ENTRY, (entry, options, theme) => {
			const data = entry.data as Partial<RuleFireRecord> | undefined;
			if (data === undefined || typeof data.rule !== "string") return undefined;
			// the sentence is model text and the rest comes from a rule file: neither reaches the terminal raw
			const why =
				typeof data.description === "string" && data.description !== ""
					? theme.fg("dim", ` — ${sanitizeForTerminal(data.description)}`)
					: "";
			const lines = [`${theme.fg("warning", "⚠ rule fired: ")}${sanitizeForTerminal(data.rule)}${why}`];
			if (typeof data.sentence === "string" && data.sentence !== "")
				lines.push(theme.fg("dim", `  “${sanitizeForTerminal(data.sentence)}”`));
			if (options.expanded)
				lines.push(
					theme.fg(
						"dim",
						sanitizeForTerminal(
							`${data.kind ?? "user"} rule · ${typeof data.at === "string" ? data.at : ""} · the correction went to the model as a hidden message (see /rules ${data.rule})`,
						),
					),
				);
			return new Text(lines.join("\n"), 0, 0);
		});
		// RB-26: what a rule file change does to recent answers; the sentences are model text
		entryRenderers.registerEntryRenderer(RULE_PROBED_ENTRY, (entry, _options, theme) => {
			const data = entry.data as { rule?: unknown; lines?: unknown } | undefined;
			if (data === undefined || typeof data.rule !== "string" || !Array.isArray(data.lines)) return undefined;
			const lines = data.lines.filter((line): line is string => typeof line === "string").map(sanitizeForTerminal);
			const [head = "", ...rest] = lines;
			return new Text([`${theme.fg("accent", "✎ rule checked: ")}${head}`, ...rest.map((line) => theme.fg("dim", line))].join("\n"), 0, 0);
		});
	}
}
