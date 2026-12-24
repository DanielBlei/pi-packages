/**
 * A rule's pattern runs with a deadline (docs/adr/0002-rules-and-evidence.md, RB-29). JavaScript cannot stop a running regex, but
 * `node:vm` can stop the script that started it. Pi-free, like rulebook.ts.
 */

import { createContext, Script } from "node:vm";

/** Far above any sane pattern, so a busy machine does not turn a rule off. */
export const MATCH_DEADLINE_MS = 1_000;

export const TOO_SLOW = `its regex is too slow: it ran for over ${MATCH_DEADLINE_MS / 1_000} s on one text. Simplify it (a repeat inside a repeat, such as (\\w+\\s?)+, is the usual cause)`;

const box: { run: (() => unknown) | undefined } = { run: undefined };
const context = createContext(box);
const script = new Script("run()");

/** `run`'s result; undefined and `late` when it took too long. Not for use inside itself. */
export function withDeadline<T>(run: () => T, ms = MATCH_DEADLINE_MS): { readonly value: T } | { readonly late: true } {
	box.run = run;
	try {
		return { value: script.runInContext(context, { timeout: ms }) as T };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return { late: true };
		throw error;
	} finally {
		box.run = undefined;
	}
}
