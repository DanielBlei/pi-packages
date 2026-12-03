/** The store of rule files the user approved. */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NAMESPACE } from "./parse.ts";
import { atomicWrite } from "./files.ts";

function trustStorePath(agentDir: string): string {
	return join(agentDir, NAMESPACE, "trusted-rules.json");
}

/** The trust store: recorded approvals of project rule files, by absolute path. Absent or unusable reads as empty. */
export function readTrustStore(agentDir: string): Record<string, string> {
	try {
		const data: unknown = JSON.parse(readFileSync(trustStorePath(agentDir), "utf8"));
		if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
		return Object.fromEntries(Object.entries(data).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		return {};
	}
}

/** Throws when the trust store exists but is not a JSON object: recording over it would drop every other approval. */
function assertTrustStoreUsable(agentDir: string): void {
	const path = trustStorePath(agentDir);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error(`${path} cannot be read; fix or delete it`);
	}
	// an empty file holds no approval to lose
	if (text.trim() === "") return;
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		data = undefined;
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error(`${path} is not valid JSON; fix or delete it`);
}

/** Record `hash` as reviewed for `file`. Throws (and writes nothing) when the trust store is malformed. */
export function recordTrust(agentDir: string, file: string, hash: string): void {
	assertTrustStoreUsable(agentDir);
	const store = readTrustStore(agentDir);
	store[resolve(file)] = hash;
	atomicWrite(trustStorePath(agentDir), `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * The content hash last reviewed for `file`, if any. One store for every file
 * that can write model instructions: the project's permission rules here and
 * the project's rulebook files (rulebook.ts), keyed by absolute path.
 */
export function trustedHash(agentDir: string, file: string): string | undefined {
	return readTrustStore(agentDir)[resolve(file)];
}
