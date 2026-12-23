import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import type { ModeName } from "../modes/table.ts";
import { setModeShortcutKeys } from "./pure.ts";

export interface ShortcutsDeps {
	pi: ExtensionAPI;
	/** The `modeShortcuts` setting as loaded: pi binds shortcuts once, so a change applies after /reload. */
	keys: readonly string[];
	nextMode: () => ModeName;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
}

export function registerShortcuts({ pi, keys, nextMode, switchMode }: ShortcutsDeps) {
	const cycle = async (ctx: ExtensionContext): Promise<void> => {
		switchMode(nextMode(), ctx);
	};

	// The default pair: Ctrl+Shift+M needs the kitty/CSI-u keyboard protocol (otherwise
	// it is Enter); Alt+M works everywhere. config.ts checked every key is a pi key id.
	setModeShortcutKeys(keys); // the plan review and other custom dialogs match the same keys
	for (const key of keys)
		pi.registerShortcut(key as KeyId, { description: "Cycle pi-keeper mode (default -> auto -> agentic -> plan)", handler: cycle });
}
