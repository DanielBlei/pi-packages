/**
 * Whether this extension runs the rules in a session (docs/adr/0003-beside-pi-keeper.md, OWN and CHILD):
 * pi-keeper up to 0.3 has a rulebook too, and a subagent is not policed.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The question another extension asks: `emit(PRESENCE, { active: false })`, then it reads `active`. */
export const PRESENCE = "pi-rulebook.presence.v1";

/** The main sessions of this process. Every copy of this module sees them. */
const MAIN_SESSIONS = Symbol.for("pi-rulebook.owners.v1");

/** The copy of this extension that serves a session, by its session manager: a project and the user can both have it installed. */
const COPIES = Symbol.for("pi-rulebook.copies.v1");

/** `main` runs the rules; `child` is a subagent; `yields` leaves them to an old pi-keeper; `copy` to another pi-rulebook in this session. */
export type Role = "main" | "child" | "yields" | "copy";

interface MainSession {
	/** False once pi has discarded the session. The SDK's `dispose()` does that without a `session_shutdown`. */
	alive(): boolean;
}

function copies(): WeakMap<object, object> {
	const root = globalThis as Record<symbol, unknown>;
	const found = root[COPIES];
	if (found instanceof WeakMap) return found;
	const created = new WeakMap<object, object>();
	root[COPIES] = created;
	return created;
}

function mainSessions(): Set<MainSession> {
	const root = globalThis as Record<symbol, unknown>;
	const found = root[MAIN_SESSIONS];
	if (found instanceof Set) return found as Set<MainSession>;
	const created = new Set<MainSession>();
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
	/** Leave the main sessions. */
	leave(): void;
}

/** Call it in the extension's factory: pi-keeper can ask before this extension's `session_start`. */
export function createOwner(pi: ExtensionAPI): Owner {
	let self: MainSession | undefined;
	let role: Role | undefined;
	let served: object | undefined;
	const me = {};
	pi.events.on(PRESENCE, (question) => {
		if (typeof question !== "object" || question === null) return;
		if (role === undefined ? !oldKeeperLoaded(pi) : role !== "yields") (question as { active?: boolean }).active = true;
	});
	return {
		role(ctx) {
			if (role === undefined && copies().has(ctx.sessionManager)) role = "copy";
			if (role === undefined) {
				served = ctx.sessionManager;
				copies().set(served, me);
				const sessions = mainSessions();
				for (const session of sessions) if (!session.alive()) sessions.delete(session);
				if (isChild(ctx, sessions.size)) role = "child";
				else {
					self = {
						alive: () => {
							try {
								return ctx.sessionManager !== undefined;
							} catch {
								return false;
							}
						},
					};
					sessions.add(self);
					role = oldKeeperLoaded(pi) ? "yields" : "main";
				}
			}
			return role;
		},
		leave() {
			if (self !== undefined) mainSessions().delete(self);
			if (served !== undefined && copies().get(served) === me) copies().delete(served);
		},
	};
}
