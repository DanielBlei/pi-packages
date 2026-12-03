/** The command, path and spelling of a tool call. */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../bash/paths.ts";

/** How a whole command is remembered and compared: trimmed, otherwise as typed. */
export function verbatimKey(command: string): string {
	return command.trim();
}

export interface ToolCall {
	toolName: string;
	input: unknown;
}

/** Command text of a shell tool call. */
export function commandOf(input: unknown): string {
	const command = (input as { command?: unknown } | undefined)?.command;
	return typeof command === "string" ? command : "";
}

/** The spaces pi's file tools turn into a plain space (`utils/paths.js`). */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Where a `file://` URL that cannot be read points: outside every project, so the call asks. */
const UNREADABLE_URL_ROOT = "/unreadable-file-url/";

/**
 * Target path of a file tool call (`path`, or `file_path` in some tools), as pi's
 * file tools will read it: unicode spaces become spaces, one leading `@` is
 * dropped and a `file://` URL becomes its path (percent escapes decoded). `~` is
 * left for the path checks, which expand it themselves.
 */
export function pathOf(input: unknown): string {
	const value = input as { path?: unknown; file_path?: unknown } | undefined;
	const path = value?.path ?? value?.file_path;
	if (typeof path !== "string") return "";
	return AS_SPELLED.has(value as object) ? path : toolPath(path);
}

/** Inputs `readSpelling` made: their path is already the file on disk (a model's own input is never in here). */
const AS_SPELLED = new WeakSet<object>();

function toolPath(raw: string): string {
	let path = raw.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (!path.startsWith("file://")) return path;
	try {
		return fileURLToPath(path);
	} catch {
		return UNREADABLE_URL_ROOT + path.slice("file://".length);
	}
}

/**
 * The spelling pi's read tool opens when the typed name does not exist: it
 * retries with a narrow space before AM/PM, the decomposed (NFD) form and a
 * curly apostrophe (`tools/path-utils.js`). The call is judged by that file.
 */
export function readSpelling(call: ToolCall, cwd: string): ToolCall {
	const path = pathOf(call.input);
	if (call.toolName !== "read" || path === "") return call;
	const exists = (candidate: string): boolean => existsSync(resolve(cwd, expandHome(candidate, homedir(), cwd)));
	if (exists(path)) return call;
	const nfd = path.normalize("NFD");
	const curly = (value: string): string => value.replace(/'/g, "\u2019");
	const found = [path.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, curly(path), curly(nfd)].find(
		(candidate) => candidate !== path && exists(candidate),
	);
	if (found === undefined) return call;
	const input = { path: found };
	AS_SPELLED.add(input);
	return { toolName: call.toolName, input };
}
