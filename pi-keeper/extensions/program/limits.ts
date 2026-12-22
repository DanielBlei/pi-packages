import { MAX_COMMAND_LENGTH, type Scratch } from "../bash/paths.ts";
import { unparseableReason } from "../bash/segment.ts";

export interface ExpandOptions {
	cwd: string;
	scratch?: Scratch;
	env: Readonly<Record<string, string | undefined>>;
	/** Expand `for` loops over unquoted globs against `cwd` (a session grant). Without it such a loop is refused. */
	globs?: boolean;
	/** Accept `while` loops in inline python (a session grant). */
	pythonWhile?: boolean;
	/** Directories a grant lets the session read (every one with `allReads`): analyzed python may run there. */
	readDirs?: readonly string[];
	allReads?: boolean;
	/** Where calls that are still running may be writing; undefined in the list is anywhere. */
	busyDirs?: readonly (string | undefined)[];
	/** The text is only for hazard checks: output redirects are kept, so `d=.git; echo > $d/x` expands. Allow rules never read it. */
	hazard?: boolean;
	/** Unroll loops up to `MAX_ROOMY_BODIES` rounds: nobody reads the result, it is only judged. */
	roomy?: boolean;
}

export interface Program {
	text: string;
	changed: boolean;
	problem?: string;
	/** The problem is the size of a loop: nothing in it was judged. */
	oversize?: boolean;
	/** Directories whose files the analyzed python would load: a write there while it runs is not judged by this text. */
	modules?: readonly string[];
}

export const MAX_LOOP_WORDS = 16;

export const MAX_LOOP_BODIES = 64;

/** The rounds a loop may have when no user is there to read it (AGENT-11). */
export const MAX_ROOMY_BODIES = 1024;

/** A loop over a glob may have this many words in all. */
export const MAX_GLOB_WORDS = 64;

/** Problem texts. Tests assert these exactly. */
export const PROBLEMS = {
	chars: "non-ASCII or control characters are not supported",
	substitution: "command substitution (`$(` or a backtick) is not supported",
	output: (name: string) => `what \`$(…)\` prints decides what \`${name}\` acts on, and that is not known before it runs`,
	heredoc: "`<<` is not supported",
	dollarQuote: "`$'` and `$\"` quoting is not supported",
	braceOperator: "`${` with an operator is not supported",
	brackets: "`{`, `}`, `(` and `)` are not supported outside `${name}`",
	ifs: "assigning IFS is not supported",
	envVar: (key: string) => `\`${key}\` is set in the environment, so word splitting or startup files may differ`,
	backslash: "the command ends in a backslash",
	continuation: "a line continued inside a variable name or an operator is not supported",
	quote: "the command has an unterminated quote",
	separator: (op: string) => `\`${op}\` is not a supported separator`,
	empty: "an empty command next to a separator is not supported",
	onlyRedirect: "a command with only redirections is not supported",
	dangling: (op: string) => `the command ends after \`${op}\``,
	inputForm: "`<&`, `<>` and a descriptor before `<` are not supported",
	inputMany: "more than one `<` input redirection in a command is not supported",
	inputPath: "the `<` input is not a plain literal path",
	inputPipe: "`<` in a later stage of a pipe is not supported",
	redirectTarget: "a redirection has no target",
	redirectDup: "`>&` needs a file descriptor or `-`",
	rootBuiltin: (name: string) => `\`${name}\` can change variables or the shell, so it is not supported with variables or loops`,
	printfV: "`printf -v` sets a variable, so it is not supported with variables or loops",
	keyword: (word: string) => `\`${word}\` is a compound command that is not read (only \`for\`, \`if\` and \`while read\` are)`,
	ifSyntax: "the `if` is not of the form `if command; then body; else body; fi`",
	ifPosition: "an `if` that reads from a pipe is not supported",
	blockTrailer: (word: string) =>
		`after \`${word}\` only \`/dev/null\` and a pipe into a command that reads text, like \`head\` or \`grep\`, are supported`,
	whileForm: "only `while read -r name` over a pipe or a file is read: any other `while` may never end",
	whileBody: (name: string) =>
		`\`${name}\` in a \`while read\` loop may act on names that are not known before it runs (only \`echo\` and \`printf\` run unasked there)`,
	branchMkdir: "a folder made in one branch of an `if` may not be there for a `cd`",
	branchCd: (word: string) => `\`${word}\` in one branch of an \`if\` leaves the directory of what follows unknown`,
	array: "an array element assignment is not supported",
	assignMany: "an assignment together with other words, redirections or assignments is not supported",
	nameForm: (name: string) => `\`${name}\` is not a plain lowercase variable name`,
	nameUnderscore: "`_` is a special shell variable",
	nameEnv: (name: string) => `\`${name}\` is set in the environment`,
	nameSpecial: (name: string) => `\`${name}\` is a special shell variable`,
	plusEquals: (name: string) => `\`${name}+=\` appends to a variable, so it is not supported`,
	value: (name: string) => `the value of \`${name}\` is not a plain literal`,
	position: (name: string, op: string) => `\`${name}\` is set after \`${op}\`, so it may not be set when it is used`,
	follow: (name: string, op: string) => `\`${name}\` is followed by \`${op}\`, so it may not be set when it is used`,
	rebind: (name: string) => `\`${name}\` is set more than once`,
	use: (name: string) => `\`${name}\` is used outside the place where it is set`,
	joined: (name: string) => `\`$${name}\` is followed by a variable that would change its name`,
	tilde: (name: string) => `\`${name}\` is used right after \`~\``,
	digitRedirect: "a substitution would make a number into a redirection descriptor",
	newAssignment: "a substitution would create an assignment",
	bodyAssign: "an assignment in a loop body is not supported",
	branchAssign: "an assignment in one branch of an `if` may not happen, so the value is not known after it",
	loopPosition: (op: string) => `a \`for\` loop after \`${op}\` is not supported`,
	loopSyntax: "the loop is not of the form `for name in words; do body; done`",
	loopEmpty: "a `for` loop with no words is not supported",
	loopMany: (n: number) => `a \`for\` loop with ${n} words is not supported, the limit is ${MAX_LOOP_WORDS}`,
	loopWord: "a `for` loop word is not a plain literal",
	globNeedsGrant: "a `for` loop over a glob needs the loop-glob grant",
	globWord: "a glob in a `for` loop must be an unquoted plain pattern with a wildcard",
	globDir: "a glob in a `for` loop may have wildcards only in its last path segment",
	globStar: "`**` in a `for` loop glob is not supported",
	globClass: "a character class like `[:alpha:]` in a `for` loop glob is not supported",
	globCd: (word: string) => `\`${word}\` runs before a \`for\` loop over a glob, so the glob may match in another directory`,
	globWrite: (text: string) => `\`${text}\` is not read-only and runs before a \`for\` loop over a glob, so the glob may match other files`,
	globScratch: "a glob in a `for` loop may not list the scratch directory",
	globNone: (word: string) => `the glob \`${word}\` matches nothing`,
	globDash: (match: string) => `the glob match \`${match}\` starts with \`-\``,
	globChars: (match: string) => `the glob match \`${match}\` has a character that is not a plain path character`,
	globMany: (n: number) => `a \`for\` loop over a glob with ${n} words is not supported, the limit is ${MAX_GLOB_WORDS}`,
	loopJump: (word: string) => `\`${word}\` in a loop body is not supported`,
	loopBodies: `the loops unroll to more than ${MAX_LOOP_BODIES} bodies`,
	loopAfter: (op: string) => `a \`for\` loop followed by \`${op}\` is not supported`,
	loopTrailer: "only output redirections and one pipe may follow `done`",
	loopPipeCd: (word: string) => `\`${word}\` in the body of a piped loop would run in a subshell`,
	loopPipeTail: "the pipe tail of a loop must end at `;`, `&&`, `||` or a newline",
	pyDouble: "a double-quoted `python3 -c` script is analyzed only without `$`, a backtick or a backslash that bash rewrites",
	pyArgv: "`python3` with a script may only be followed by literal arguments, `2>&1` or `2>/dev/null`, and then `|`, `&&`, `||` or `;`",
	pyFile: (path: string, why: string) => `\`${path}\`: ${why}`,
	pyOther: "another command here may write what `python3` loads",
	pyXargs: "`xargs` would act on names that `python3` prints",
	pyBusy: "another call that is still running may write what `python3` loads",
	pyBackground: "`python3` followed by `&` is not analyzed",
	pyHeredoc:
		"a python heredoc needs a quoted plain-word delimiter (`<<'EOF'`, `<< 'EOF'` or `<<\"EOF\"`) with no `-`, `\\` or characters glued to the closing quote",
	pyHeredocWords:
		"after a python heredoc operator only `2>&1`, `2>/dev/null`, then `|`, `&&`, `||` or `;` and plain words (no quote, backslash, `#`, `$`, backtick or `<`) are analyzed",
	pySegments: "the python segments overlap",
	pyHeredocOpen: "the python heredoc has no closing delimiter line",
	pyPipe:
		"`python3` after a pipe is analyzed only as `cat <<'EOF' | python3`, any other producer feeds it input that is not in the command",
	pyDir: (word: string) => `\`${word}\` changes the directory, so the run directory of python3 may differ`,
	pyHidden: (word: string) =>
		`the command word \`${word}\` is a variable and may change the directory, so the run directory of python3 may differ`,
	pyPath: (path: string) => `the python path ${JSON.stringify(path)} cannot be written into the effect program`,
	leftover: (name: string) => `\`$${name}\` is still used in the expanded command`,
	tooLong: `the expanded command is longer than ${MAX_COMMAND_LENGTH} characters`,
	/** The classifier's own reason for the expanded text (`unparseableReason`). */
	notParsed: (expanded: string) => unparseableReason(expanded.trim()),
	mismatch: "the tokenizer splits the command differently than the expander",
	internal: "the expander failed",
};

export class Refusal extends Error {}

/** A loop with too many words or rounds to unroll. */
export class OversizeRefusal extends Refusal {}
