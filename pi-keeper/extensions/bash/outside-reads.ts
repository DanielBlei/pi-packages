/** Reads outside the working directory. */

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { expandHome, isInside, isOutsideCwd, isSamePath, lstatOk, otherUserTilde, realpathLoose, resolvePath } from "./paths.ts";
import { expandGlob } from "./glob.ts";
import { scanUnits, type PathContext } from "./scan.ts";
import { templateFilePath } from "./tool-blockers.ts";
import { DIR_CHANGERS, flatUnit, isInTempDir, physicalPath, quotedLiteralWords, walkUnits } from "./walk.ts";
import { CLOSING_WORDS } from "./places.ts";

/** Commands whose arguments are not paths they read. */
export const NON_READING_COMMANDS = new Set(["echo", "printf", "which", "type", "command", "true", "false"]);

/**
 * Existing paths outside the cwd that the command reads (`cat /etc/hosts`,
 * `ls ~`, `rg x ../other`, `--file=/x`, and `cd ../other && cat notes.md`).
 * Only words that look like paths (`/`, `~`, `..`) and exist on disk count,
 * so `rg '/api/v1'` doesn't.
 *
 * A `cd` target is not a read: changing directory is what the read-only
 * analysis calls a plain command, so the ask belongs to the fallback (where a
 * `cd` rule covers it) instead of the outside-reads gate, which only a
 * directory grant lifts. The commands run after the `cd` are still judged:
 * one running in a directory outside the cwd reads there whatever it names,
 * so that directory is reported for it.
 */
export function outsideCwdReadPaths(command: string, ctx: PathContext): string[] {
	const found = new Set<string>();
	const quoted = quotedLiteralWords(command);
	const outside = (path: string): boolean => isOutsideCwdRead(path, ctx);
	// every unit of the flat split is judged from the session cwd as well as wherever the walk puts it
	for (const { unit, dirs } of [...walkUnits(command, ctx.cwd), ...scanUnits(command).map((flat) => flatUnit(flat, ctx.cwd))]) {
		const [root, ...args] = unit;
		if (root === undefined) continue;
		const name = basename(root);
		if (DIR_CHANGERS.has(name)) {
			// `cd ~root` or `cd ~-` enters another account's directory: an outside read whatever follows
			const target = args.find((a) => !a.startsWith("-") || a === "-");
			if (target !== undefined && otherUserTilde(target)) found.add(target);
			continue;
		}
		if (NON_READING_COMMANDS.has(name)) continue;
		// every directory it may run in: a `cd` that may not run, or may fail, leaves the shell where it was
		for (const dir of dirs) {
			const from = dir ?? ctx.cwd;
			const moved = dir !== undefined && !isSamePath(dir, ctx.cwd, ctx.cwd);
			// the command runs outside the cwd (after a `cd`): the directory it reads in
			const away = moved && outside(dir);
			// a loop header or closing word runs nothing there: only where the line lands, as for outsideRunTargets
			if (away && (dir === dirs[0] || !CLOSING_WORDS.has(name))) found.add(dir);
			// a relative word is reported as the path it names, so a grant is offered for the right directory
			const shown = (value: string): string => (from === ctx.cwd || /^[/~]/.test(value) ? value : resolve(from, value));
			for (const typed of args) {
				const arg = templateFilePath(typed);
				const raw = arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1) : arg;
				// another account's home is outside whether or not the path exists here
				if (otherUserTilde(raw)) {
					found.add(raw);
					continue;
				}
				// $HOME is expanded first, so `$HOME/x` is judged like `~/x`; a `..` segment can climb out of the cwd anywhere in the word
				const value = expandHome(raw, homedir(), from);
				// a glob is outside when the directory above its first glob character is (`/etc/pass*`); its matches are not walked
				const globbed = /[*?[{]/.test(value) ? globDirectory(value) : undefined;
				const physical = globbed === undefined ? physicalPath(value, from) : undefined;
				if (globbed !== undefined && dir !== undefined && outside(resolvePath(globbed, dir))) found.add(shown(value));
				else if (/^(\/|~|\.\.)|(^|\/)\.\.(\/|$)/.test(value) && outside(resolvePath(value, from))) found.add(shown(value));
				else if (physical !== undefined && outside(physical)) found.add(physical);
				// a relative path or glob can still be, or match, a link that leads out
				// (a directory that is itself outside is already reported)
				else if (dir !== undefined && !away && !arg.startsWith("-")) {
					const leadsOut = (path: string): boolean => outside(resolvePath(path, dir));
					if (/[*?[{]/.test(arg)) {
						const matches = expandGlob(arg, dir, !quoted.has(arg));
						if (matches === null) found.add(shown(arg));
						else for (const match of matches) if (leadsOut(match)) found.add(shown(match));
					} else if (lstatOk(resolvePath(arg, dir)) && leadsOut(arg)) found.add(shown(arg));
				}
			}
		}
	}
	return [...found];
}

/** The directory above a glob word's first glob character (`/etc` for `/etc/pass*`, `.` for `*.py`). */
export function globDirectory(word: string): string | undefined {
	const glob = word.search(/[*?[{]/);
	if (glob === -1) return undefined;
	const slash = word.lastIndexOf("/", glob);
	return slash === -1 ? "." : slash === 0 ? "/" : word.slice(0, slash);
}

/**
 * The directory a read grant would cover for `path`: the realpath of the
 * directory itself, or of the parent for a file. Undefined when the path
 * doesn't exist, or the directory is too broad to grant ("/", the home dir
 * or one of its ancestors): those keep asking, or take the all-reads option.
 */
export function readGrantDir(path: string, cwd: string): string | undefined {
	try {
		const real = realpathSync(resolvePath(path, cwd));
		const dir = statSync(real).isDirectory() ? real : dirname(real);
		const home = realpathLoose(homedir());
		// "/", the home dir, and any ancestor of it (/home) are too broad
		if (dir === dirname(dir) || isInside(home, dir)) return undefined;
		return dir;
	} catch {
		return undefined;
	}
}

/**
 * A read outside the cwd that asks until the user allows them for the
 * session: an existing path, not the plan file, not /dev, not pi's agent dir
 * (skills and prompts are read from there; auth.json is a secret and asks
 * separately), not pi's own output files, and not inside a directory the user
 * granted (judged by realpath, so a link out of a granted dir isn't covered).
 */
export function isOutsideCwdRead(target: string, ctx: PathContext): boolean {
	if (!isOutsideCwd(target, ctx)) return false;
	const resolved = resolvePath(target, ctx.cwd);
	if (isInside(resolved, "/dev")) return false;
	if (ctx.agentDir !== undefined && isInside(resolved, resolve(ctx.agentDir))) return false;
	if (!existsSync(resolved)) return false;
	if (isInTempDir(resolved)) return false;
	if (ctx.outsideReadDirs !== undefined && ctx.outsideReadDirs.length > 0) {
		const real = realpathLoose(resolved);
		if (ctx.outsideReadDirs.some((dir) => isInside(real, dir))) return false;
	}
	if (ctx.skillDirs !== undefined && ctx.skillDirs.length > 0) {
		const real = realpathLoose(resolved);
		if (ctx.skillDirs.some((dir) => isInside(real, dir))) return false;
	}
	return true;
}

/**
 * The skill directories a system prompt names: every `<location>` of the
 * `<available_skills>` block pi adds (see `formatSkillsForPrompt` in pi), as
 * the realpath of its `dirname`. The model is told to read exactly those
 * files, so the directories holding them are not outside-cwd reads. Empty
 * when the prompt has no catalog (a child without inherited skills, a
 * parent with no skills installed).
 */
export function skillDirsFromPrompt(prompt: string): string[] {
	if (prompt === "" || !prompt.includes("<available_skills>")) return [];
	const start = prompt.indexOf("<available_skills>");
	const end = prompt.indexOf("</available_skills>", start);
	const block = end === -1 ? prompt.slice(start) : prompt.slice(start, end);
	const dirs: string[] = [];
	for (const match of block.matchAll(/<location>([\s\S]*?)<\/location>/g)) {
		const location = unescapeXmlText(match[1] ?? "").trim();
		if (location === "" || !location.startsWith("/")) continue;
		const dir = realpathLoose(dirname(location));
		if (!dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}

/** Undo the five XML entities pi escapes in a skill's name, description and location. */
function unescapeXmlText(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}
