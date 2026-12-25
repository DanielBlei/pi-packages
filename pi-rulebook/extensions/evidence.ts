/**
 * Evidence for `unless-ran` rules (docs/adr/0002-rules-and-evidence.md, RB-3 to RB-5): what
 * ran in this session, read back from the branch, and whether a command that
 * proves a claim succeeded after the last edit. Pi-free, like rulebook.ts.
 *
 * Every judgement here fails toward firing: a command line that cannot be read
 * with confidence is no evidence and, if it may write, an edit.
 */

import { tmpdir } from "node:os";
import { posix } from "node:path";
import { atStart, type Command, commandsIn, forms, type Step, stepsOf } from "./commands.ts";
import { withDeadline } from "./deadline.ts";
import { launchedCommand, lexLine, type LineToken as Token } from "./shell-line.ts";

/** `customType` of one tool call that ran: `{ command?, ok, edit }`, appended at `tool_result`. */
export const RAN_ENTRY = "pi-rulebook-ran";
/** pi-keeper's records count too, so evidence survives the change of package (FILE-6). */
const RAN_TYPES = new Set([RAN_ENTRY, "pi-keeper-ran"]);

/** Longest command kept in a ran record. A test line is far shorter; of a longer one the two ends are kept, and it is never evidence (RB-4). */
export const RAN_COMMAND_CAP = 4_000;

export interface RanRecord {
	/** The bash or PowerShell line that ran; absent for file tools. */
	readonly command?: string;
	/** Not `isError`: for bash, a zero exit code. */
	readonly ok: boolean;
	/** The call changed files (RB-5). */
	readonly edit: boolean;
	/** The end of the output, kept only for a command a judged rule may read (RB-8). */
	readonly output?: string;
	/** The command was longer than `RAN_COMMAND_CAP`: what was cut off could hide its exit code, so it proves nothing. */
	readonly cut?: true;
}

/** `unless-ran` patterns that met the deadline. */
const slowPatterns = new WeakSet<RegExp>();

/** Redirect targets that write no file. */
const NO_FILE = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** An output redirect to a file, read loosely: used only when the lexer gives up (a heredoc, a substitution). */
const LOOSE_REDIRECT = /(?:^|[^<>&\d])\d?>>?\|?[ \t]*(?!&|\/dev\/(?:null|stdout|stderr)\b)['"]?[^\s;&|<>'"]/;

const SED_IN_PLACE = /(?:^|[\s;&|(])sed\b[^\n;&|]*\s(?:-[a-zA-Z]*i|--in-place)/;

const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder.replace(/\/$/, "")}/`);

/** RB-5: a redirect target in temp, outside the project. */
function isTemp(target: string, project: string | undefined): boolean {
	const path = posix.normalize(target.replace(/^\$(?:TMPDIR(?!\w)|\{TMPDIR(?::-\/tmp)?\})/, () => tmpdir()));
	if (project !== undefined && inside(path, project)) return false;
	return ["/tmp", tmpdir()].some((folder) => inside(path, folder));
}

const writes =
	(project: string | undefined) =>
	({ words, redirects }: Step): boolean =>
		redirects.some((target) => !NO_FILE.test(target) && !isTemp(target, project)) || SED_IN_PLACE.test(words.join(" "));

/** RB-5: a bash line edits when it redirects output to a file or runs `sed -i`. Other writes (`cp`, a script) are not counted. */
export function bashEdits(command: string, project?: string): boolean {
	if (SED_IN_PLACE.test(command)) return true;
	const scripts = stepsOf(command);
	if (scripts === undefined) return LOOSE_REDIRECT.test(command.replace(/'[^']*'/g, "''"));
	return scripts.some((steps) => steps.some(writes(project)));
}

/**
 * RB-37: whether the line edits before a command that `acts` names, so that earlier evidence says nothing about what
 * that command sees. A redirect of the command itself, or after it, does not. Doubt counts as before.
 */
export function editsBefore(line: string, acts: (command: Command) => boolean, project?: string): boolean {
	if (!bashEdits(line, project)) return false;
	const scripts = stepsOf(line);
	const top = scripts?.pop();
	if (scripts === undefined || top === undefined) return true;
	const edits = writes(project);
	const acting = (step: Step): boolean => forms(step.words).some(acts);
	// substitutions and heredocs are read apart from the line, so their place in it is not known
	if (scripts.some((steps) => steps.some(edits))) return true;
	if (scripts.some((steps) => steps.some(acting))) return top.some(edits);
	const last = top.map(acting).lastIndexOf(true);
	return last === -1 || top.slice(0, last).some(edits);
}

/** The simple commands of a line, the operators joining each to the next, and the operator that ends the line. */
function chain(tokens: readonly Token[]): { commands: string[][]; joins: string[]; trailing: string } {
	const commands: string[][] = [];
	const joins: string[] = [];
	let words: string[] = [];
	let pending = "";
	for (const token of tokens) {
		if ("word" in token) {
			if (words.length === 0 && commands.length > 0) joins.push(pending);
			words.push(token.word);
			pending = "";
		} else if ("op" in token) {
			if (words.length > 0) commands.push(words);
			// a line break after `||`, `&&` or `|` continues the command: it reaches the lexer as `;`, and must not hide the operator
			else if (pending !== "" && pending !== ";" && token.op === ";") continue;
			words = [];
			pending = token.op;
		}
	}
	if (words.length > 0) {
		commands.push(words);
		pending = "";
	}
	return { commands, joins, trailing: pending };
}

/**
 * RB-4: true when `pattern` names the command that decides this line's exit code.
 * The match must start the command (after wrappers such as `rtk`, `env`, `timeout`),
 * every command before it must be joined by `&&` or `;`, every one after it by
 * `&&`, and the line must not end in `&`. So `npm test | tail`, `npm test || true`,
 * `npm test; echo done` and `echo npm test` are not evidence.
 */
export function provesClaim(command: string, pattern: RegExp): boolean {
	if (slowPatterns.has(pattern)) return false;
	const tokens = lexLine(command);
	if (tokens === null) return false;
	const { commands, joins, trailing } = chain(tokens);
	if (trailing !== "" && trailing !== ";") return false;
	const proves = withDeadline(() =>
		commands.some((words, i) => {
			// `!` stays in front of the launched command, so `time ! npm test`, which succeeds when the tests fail, matches nothing
			if (!atStart(pattern, launchedCommand(words).join(" "))) return false;
			return joins.slice(0, i).every((op) => op === "&&" || op === ";") && joins.slice(i).every((op) => op === "&&");
		}),
	);
	// too slow is no evidence, and it is not tried on the next command (RB-29)
	if ("late" in proves) slowPatterns.add(pattern);
	else return proves.value;
	return false;
}

/** RB-3: a successful command that proves the claim, after the last edit. */
export function evidenceSince(records: readonly RanRecord[], pattern: RegExp): boolean {
	return evidenceRecord(records, pattern) !== undefined;
}

/** The latest record `evidenceSince` found. */
export function evidenceRecord(records: readonly RanRecord[], pattern: RegExp): RanRecord | undefined {
	return evidenceRecords(records, pattern, 1)[0];
}

/** How many proofs the judge reads (RB-8): enough for a suite run in parts, few enough to stay a short prompt. */
export const JUDGE_PROOFS = 3;

/** The last `limit` records that are evidence since the last edit, oldest first (RB-8). */
export function evidenceRecords(records: readonly RanRecord[], pattern: RegExp, limit = JUDGE_PROOFS): RanRecord[] {
	let lastEdit = -1;
	for (let i = 0; i < records.length; i++) if (records[i].edit) lastEdit = i;
	const found: RanRecord[] = [];
	for (let i = records.length - 1; i > lastEdit && found.length < limit; i--) {
		const record = records[i];
		if (record.ok && record.command !== undefined && record.cut !== true && provesClaim(record.command, pattern)) found.unshift(record);
	}
	return found;
}

/** The ran records of a branch, in order. Payloads of the wrong shape are skipped. */
export function ranFromBranch(branch: readonly { type?: string; customType?: string; data?: unknown }[]): RanRecord[] {
	const records: RanRecord[] = [];
	for (const entry of branch) {
		if (entry.type !== "custom" || !RAN_TYPES.has(entry.customType ?? "")) continue;
		const data = entry.data as Partial<RanRecord> | undefined;
		if (data === undefined || typeof data.ok !== "boolean" || typeof data.edit !== "boolean") continue;
		if (data.command !== undefined && typeof data.command !== "string") continue;
		records.push({
			...(typeof data.command === "string" ? { command: data.command } : {}),
			ok: data.ok,
			edit: data.edit,
			...(typeof data.output === "string" ? { output: data.output } : {}),
			...(data.cut === true ? { cut: true as const } : {}),
		});
	}
	return records;
}

/** Tools whose calls are recorded: the shells, whose lines may prove a claim or edit, and the file tools, which edit. */
export const SHELL_TOOLS = new Set(["bash", "powershell"]);
export const EDIT_TOOLS = new Set(["edit", "write"]);
/** A subagent may change files with calls this session never sees, so its launch counts as an edit (RB-5). */
export const SUBAGENT_TOOLS = new Set(["subagent", "subagent_launch"]);

/**
 * RB-4: the two ends of a long command, so that what it did still ends a request (RB-39). The end is kept from a line
 * or command boundary that adds no command the whole line does not run, and dropped when there is none.
 */
function ends(command: string): string {
	const half = RAN_COMMAND_CAP / 2;
	const head = command.slice(0, half).replace(/(?<=\s)\S*$/, "");
	const tail = command.slice(-half);
	// compared by outline: an argument that was cut is still one argument of several words
	const real = commandsIn(command).map(({ outline }) => outline);
	for (const boundary of tail.matchAll(/\n|&&|;/g)) {
		const joined = `${head}\n${tail.slice(boundary.index + boundary[0].length)}`;
		if (commandsIn(joined).every(({ outline }) => real.some((one) => one === outline || one.startsWith(`${outline} `)))) return joined;
	}
	return command.slice(0, half);
}

/** The record for one finished call, or `undefined` for a tool that neither edits nor can prove anything. */
export function ranRecord(toolName: string, input: Record<string, unknown>, isError: boolean, project?: string): RanRecord | undefined {
	if (EDIT_TOOLS.has(toolName)) return { ok: !isError, edit: !isError };
	if (SUBAGENT_TOOLS.has(toolName)) return { ok: !isError, edit: true };
	if (!SHELL_TOOLS.has(toolName) || typeof input.command !== "string") return undefined;
	const edit = bashEdits(input.command, project);
	if (input.command.length <= RAN_COMMAND_CAP) return { command: input.command, ok: !isError, edit };
	return { command: ends(input.command), ok: !isError, edit, cut: true };
}

/** Whether a call that has not run yet will edit (RB-5). */
export const willEdit = (toolName: string, input: Record<string, unknown>, project?: string): boolean =>
	EDIT_TOOLS.has(toolName) ||
	SUBAGENT_TOOLS.has(toolName) ||
	(SHELL_TOOLS.has(toolName) && typeof input.command === "string" && bashEdits(input.command, project));
