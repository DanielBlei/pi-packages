/** The /permissions command. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeForTerminal } from "../preview.ts";
import { REMOVE, CANCEL } from "./shared.ts";
import { userDialog } from "./pure.ts";
import { LISTS, distinctLabels } from "./settings-values.ts";
import type { PermissionEntry } from "./settings-values.ts";

export interface PermissionsCommandDeps {
	pi: ExtensionAPI;
	permissionEntries: (ctx: ExtensionContext) => PermissionEntry[];
	addPermission: (rest: string, ctx: ExtensionContext) => void;
}

export function registerPermissionsCommand({ pi, permissionEntries, addPermission }: PermissionsCommandDeps) {
	pi.registerCommand("permissions", {
		description: "List, remove and add permission rules (/permissions add <allow|ask|deny> <pattern>)",
		getArgumentCompletions: (prefix) => {
			const words = prefix.replace(/^\s+/, "").split(/\s+/);
			if (words.length === 1) {
				return "add".startsWith(words[0]) ? [{ value: "add ", label: "add", description: "Add a project rule" }] : null;
			}
			if (words.length === 2 && words[0] === "add") {
				const items = LISTS.filter((l) => l.startsWith(words[1])).map((l) => ({ value: `add ${l} `, label: l }));
				return items.length > 0 ? items : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			const text = args.trim();
			if (text.startsWith("add ") || text === "add") {
				addPermission(text.slice(3), ctx);
				return;
			}
			if (text !== "") {
				ctx.ui.notify("Usage: /permissions [add <allow|ask|deny> <pattern>]", "error");
				return;
			}
			for (;;) {
				const entries = permissionEntries(ctx);
				if (entries.length === 0) {
					ctx.ui.notify("No session or project rules. Add one with /permissions add <allow|ask|deny> <pattern>.", "info");
					return;
				}
				if (!ctx.hasUI) {
					ctx.ui.notify(sanitizeForTerminal(entries.map((e) => e.label).join("\n")), "info");
					return;
				}
				const labels = distinctLabels(entries.map((e) => sanitizeForTerminal(e.label)));
				const picked = await userDialog(ctx, () =>
					ctx.ui.select(
						"Permission rules (select one to remove it, Esc to close)",
						labels,
						ctx.signal === undefined ? undefined : { signal: ctx.signal },
					),
				);
				const entry = picked === undefined ? undefined : entries[labels.indexOf(picked)];
				if (entry === undefined) return;
				const action = await userDialog(ctx, () =>
					ctx.ui.select(
						sanitizeForTerminal(entry.detail ?? entry.label),
						[REMOVE, CANCEL],
						ctx.signal === undefined ? undefined : { signal: ctx.signal },
					),
				);
				if (action !== REMOVE) continue;
				try {
					entry.remove();
				} catch (error) {
					ctx.ui.notify(sanitizeForTerminal(`Could not remove: ${error instanceof Error ? error.message : String(error)}`), "error");
				}
			}
		},
	});
}
