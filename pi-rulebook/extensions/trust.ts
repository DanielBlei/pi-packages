/** Which project rule files the user has reviewed: absolute path to the hash of the whole text (docs/adr/0004-trust.md, TRUST-1). */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isObject, stateFile, writeState } from "./files.ts";

export const TRUST_FILE = "trusted-rules.json";

/** The approvals; undefined when the file exists and cannot be used. */
function readStore(agentDir: string): Record<string, string> | undefined {
	let text: string;
	try {
		text = readFileSync(stateFile(agentDir, TRUST_FILE), "utf8");
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
	}
	if (text.trim() === "") return {};
	try {
		const data: unknown = JSON.parse(text);
		return isObject(data)
			? Object.fromEntries(Object.entries(data).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
			: undefined;
	} catch {
		return undefined;
	}
}

/** The hash last approved for `file`. An unusable store approves nothing. */
export function trustedHash(agentDir: string, file: string): string | undefined {
	return readStore(agentDir)?.[resolve(file)];
}

/** Approve `hash` for `file`. Throws, and writes nothing, when the store is damaged: writing would drop every other approval. */
export function recordTrust(agentDir: string, file: string, hash: string): void {
	const store = readStore(agentDir);
	if (store === undefined) throw new Error(`${stateFile(agentDir, TRUST_FILE)} is not usable; fix or delete it`);
	writeState(agentDir, TRUST_FILE, { ...store, [resolve(file)]: hash });
}
