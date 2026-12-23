/**
 * Whether this extension runs the rules in a session (docs/adr/0003-beside-pi-keeper.md, OWN and CHILD):
 * pi-keeper up to 0.3 has a rulebook too, and a subagent is not policed.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The question another extension asks: `emit(PRESENCE, { active: false })`, then it reads `active`. */
export const PRESENCE = "pi-rulebook.presence.v1";

/** The main sessions of this process. Every copy of this module sees them. */
const MAIN_SESSIONS = Symbol.for("pi-rulebook.owners.v1");

/** `main` runs the rules; `child` is a subagent; `yields` leaves them to an old pi-keeper. */
export type Role = "main" | "child" | "yields";

function mainSessions(): Set<unknown> {
	const root = globalThis as Record<symbol, unknown>;
	const found = root[MAIN_SESSIONS];
	if (found instanceof Set) return found;
	const created = new Set<unknown>();
	root[MAIN_SESSIONS] = created;
	return created;
}

/** A pi-keeper that cannot stand down: one extension with both commands before anybody asked it to (OWN-3). */
export function oldKeeperLoaded(pi: Pick<ExtensionAPI, "getCommands">): boolean {
	const owners = (name: string): string[] =>
		pi
			.getCommands()
			.filter((command) => command.source === "extension" && command.name.replace(/:\d+$/, "") === name)
			.map((command) => command.sourceInfo.path);
	const rules = new Set(owners("rules"));
	return owners("keeper").some((path) => rules.has(path));
}

export function isChild(
	ctx: Pick<ExtensionContext, "mode" | "hasUI">,
	otherMainSessions: number,
	env: NodeJS.ProcessEnv = process.env,
	pid = process.pid,
): boolean {
	const runner = env.PI_SUBAGENT_RUNNER_PID;
	const background = env.PI_SUBAGENT_CHILD === "1" && (runner === undefined || runner === "" || runner === String(pid));
	return background || (ctx.mode === "print" && !ctx.hasUI && otherMainSessions > 0);
}

export interface Owner {
	/** Decided once, at the first call. */
	role(ctx: ExtensionContext): Role;
	/** Leave the main sessions; returns whether this was one. */
	leave(): boolean;
}

/** Call it in the extension's factory: pi-keeper can ask before this extension's `session_start`. */
export function createOwner(pi: ExtensionAPI): Owner {
	const self = Symbol("session");
	let role: Role | undefined;
	pi.events.on(PRESENCE, (question) => {
		if (typeof question !== "object" || question === null) return;
		if (role === undefined ? !oldKeeperLoaded(pi) : role !== "yields") (question as { active?: boolean }).active = true;
	});
	return {
		role(ctx) {
			if (role === undefined) {
				const sessions = mainSessions();
				if (isChild(ctx, sessions.size)) role = "child";
				else {
					sessions.add(self);
					role = oldKeeperLoaded(pi) ? "yields" : "main";
				}
			}
			return role;
		},
		leave: () => mainSessions().delete(self),
	};
}
