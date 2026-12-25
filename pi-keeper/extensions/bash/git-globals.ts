/** git's global options that take the next word as their value (git 2.56; `--exec-path` does not). */
const VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"]);

export interface GitGlobals {
	/** Index of the subcommand in the words after `git`. */
	at: number;
	options: Array<{ flag: string; value?: string }>;
}

/**
 * The global options before git's subcommand, `--flag=value` split in two. Any other dash word is skipped, so this
 * is only for finding a hazard: whatever allows a command must reject the options it does not know.
 */
export function gitGlobals(args: readonly string[]): GitGlobals {
	const options: GitGlobals["options"] = [];
	let at = 0;
	for (; args[at]?.startsWith("-"); at++) {
		const word = args[at] as string;
		const eq = word.startsWith("--") ? word.indexOf("=") : -1;
		if (eq !== -1) options.push({ flag: word.slice(0, eq), value: word.slice(eq + 1) });
		else options.push({ flag: word, value: VALUE_FLAGS.has(word) ? args[++at] : undefined });
	}
	// a value flag cut off at the end must not put `at` past the words
	return { at: Math.min(at, args.length), options };
}
