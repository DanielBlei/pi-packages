/** Search hints, and whether rtk is installed. */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * The search nudge of this setup: rtk is the default way to grep/find/ls, and its
 * output is trimmed, so exact edit text comes from `read`. Constant text, never
 * keyed on the active tool set, because it sits in the system prompt; it is keyed
 * on whether rtk is installed, decided once (`RTK_INSTALLED`).
 * `rtk init -g --agent pi` installs ~/.pi/agent/extensions/rtk.ts, but that only
 * rewrites bash commands and tells the model nothing, so this is the only signal.
 */
export const RTK_SEARCH_HINT =
	"Search and list with rtk in bash: `rtk grep <pattern> [path]`, `rtk find <path> -name <glob>`, `rtk ls <dir>`. They don't prompt inside the working directory, but a curl GET asks until your user allows its host (printed to stdout, `curl -s https://<host>/...`).\nrtk grep already recurses (leave out -r/-R: those also read hidden files such as .env) and trims indentation, so take the exact text for an edit from the `read` tool.";

/**
 * The same nudge where rtk is not installed: the built-in search tools when they
 * are active (`--enable-builtin-tools`), plain `grep`/`find`/`ls` in bash
 * otherwise. Telling a model to run a binary that is not on PATH only costs it a
 * failed call, so the choice is made once, here (see `searchHint`).
 */
export const BUILTIN_SEARCH_HINT =
	"Search and list with the built-in `grep`, `find` and `ls` tools when they are active, else with plain `grep`, `find` and `ls` in bash (a bash search may prompt, and a curl GET asks until your user allows its host). Take the exact text for an edit from the `read` tool.";

/**
 * Is an `rtk` executable on PATH? `RTK_DISABLED=1` — rtk's own kill switch, the one
 * `rtk-rewrite.ts` honours — counts as absent. A plain PATH scan, so it costs no
 * process and works on the first prompt.
 */
export function rtkOnPath(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
	if (env.RTK_DISABLED === "1") return false;
	const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((dir) => dir !== "");
	const names = platform === "win32" ? ["rtk.exe", "rtk.cmd", "rtk.bat"] : ["rtk"];
	return dirs.some((dir) => names.some((name) => isExecutableFile(join(dir, name))));
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Whether this installation gets the rtk nudge, decided once at load: the hint sits
 * in the system prompt, which must be byte-identical for the whole session (a
 * changing section flushes the prompt cache).
 */
export const RTK_INSTALLED = rtkOnPath();

/**
 * The search nudge for this installation: rtk's when it is installed, else the
 * built-in one. `rtk` is the take, not the requirement — the extension works
 * either way.
 */
export function searchHint(rtk: boolean = RTK_INSTALLED): string {
	return rtk ? RTK_SEARCH_HINT : BUILTIN_SEARCH_HINT;
}
