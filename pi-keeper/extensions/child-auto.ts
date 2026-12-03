/**
 * Entry point pi-subagents loads in children of a parent in auto mode with the
 * `/keeper` setting enabled (registered by subagents-bridge.ts). Not
 * listed in package.json: pi must not load it itself.
 *
 * Auto where the child's asks can reach the parent's user: through the UI relay (foreground) or the parent's mailbox
 * (background asks, on by default). Otherwise default mode, or auto with `background-auto-fallback`, where asks are
 * still denied (fail-closed). The choice is relaylessChildMode.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import keeperExtension from "./index.ts";
import { loadConfig } from "./config.ts";
import { canAskParent } from "./remote-relay.ts";
import { relaylessChildMode } from "./subagents-bridge.ts";
import { findUiRelay } from "./ui-relay.ts";

export default function childAuto(pi: ExtensionAPI): void {
	let childMode: "default" | "auto" = "auto";
	if (findUiRelay() === undefined) {
		const config = loadConfig(getAgentDir());
		childMode = relaylessChildMode("auto", {
			backgroundAsks: canAskParent(config, getAgentDir()),
			backgroundAutoFallback: config.backgroundAutoFallback,
		});
	}
	keeperExtension(pi, { childMode });
}
