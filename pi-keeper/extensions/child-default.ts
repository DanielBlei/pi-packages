/**
 * Entry point pi-subagents loads in children of a parent in default or auto mode
 * (registered by subagents-bridge.ts). Not listed in package.json: pi must
 * not load it itself.
 *
 * Default mode while the child's asks can reach the parent's user (UI relay, or mailbox for a background child).
 * Otherwise every ask is denied, unless `background-auto-fallback` runs the child in auto, where dangerous commands,
 * secrets and protected paths are still denied. The choice is relaylessChildMode.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import keeperExtension from "./index.ts";
import { loadConfig } from "./config.ts";
import { canAskParent } from "./remote-relay.ts";
import { relaylessChildMode } from "./subagents-bridge.ts";
import { findUiRelay } from "./ui-relay.ts";

export default function childDefault(pi: ExtensionAPI): void {
	let childMode: "default" | "auto" = "default";
	if (findUiRelay() === undefined) {
		const config = loadConfig(getAgentDir());
		childMode = relaylessChildMode("default", {
			backgroundAsks: canAskParent(config, getAgentDir()),
			backgroundAutoFallback: config.backgroundAutoFallback,
		});
	}
	keeperExtension(pi, { childMode });
}
