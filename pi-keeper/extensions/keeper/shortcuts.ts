/** The shortcuts that cycle the mode. */

import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import type { ModeName } from "../modes/table.ts";

export interface ShortcutsDeps {
	pi: ExtensionAPI;
	nextMode: () => ModeName;
	switchMode: (mode: ModeName, ctx: ExtensionContext, options?: { announce?: boolean }) => void;
}

export function registerShortcuts({ pi, nextMode, switchMode }: ShortcutsDeps) {
	const cycle = async (ctx: ExtensionContext): Promise<void> => {
		switchMode(nextMode(), ctx);
	};

	// Ctrl+Shift+M needs the kitty/CSI-u keyboard protocol (otherwise it is
	// Enter); Alt+M works everywhere.
	pi.registerShortcut(Key.ctrlShift("m"), { description: "Cycle pi-keeper mode (default -> auto -> plan)", handler: cycle });

	pi.registerShortcut(Key.alt("m"), { description: "Cycle pi-keeper mode (default -> auto -> plan)", handler: cycle });
}
