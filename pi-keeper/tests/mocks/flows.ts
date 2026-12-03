/**
 * Helpers the end-to-end flow tests share.
 */

import { type Sandbox, makeSandbox, type Harness } from "./pi.ts";
import { after } from "node:test";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const PERMISSION = /Permission required/;

/** A sandbox that is removed when the enclosing describe finishes, pass or fail. */
export function sandboxed(): Sandbox {
	const sandbox = makeSandbox();
	after(() => sandbox.cleanup());
	return sandbox;
}

export type Event = Record<string, unknown>;

/** The permission telemetry entries (`pi-keeper-permission`), optionally of one phase. */
export function telemetry(h: Harness, phase?: string): Event[] {
	return h.entries
		.filter((e) => e.customType === "pi-keeper-permission")
		.map((e) => e.data as Event)
		.filter((d) => phase === undefined || d.phase === phase);
}

export const rulesFile = (sb: Sandbox): string => join(sb.cwd, ".pi", "settings.local.json");

export const writeRules = (sb: Sandbox, permissions: Record<string, string[]>): void => {
	mkdirSync(join(sb.cwd, ".pi"), { recursive: true });
	writeFileSync(rulesFile(sb), JSON.stringify({ "pi-keeper": { permissions } }, null, 2));
};

export const trustStore = (sb: Sandbox): Record<string, string> =>
	JSON.parse(readFileSync(join(sb.agentDir, "pi-keeper", "trusted-rules.json"), "utf8")) as Record<string, string>;

export const lastStatus = (h: Harness): string => String(h.statuses[h.statuses.length - 1]);

export const notes = (h: Harness): string[] => h.notifications.map((n) => n.message);
