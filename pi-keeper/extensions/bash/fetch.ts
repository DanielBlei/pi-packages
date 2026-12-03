/** Fetches and commands that write their output. */

import { OUTPUT_WRITERS } from "../modes/write-flags.ts";
import type { Target } from "./git-and-flags.ts";
import { expandOldTar, isRemoteSpec, scanOptions, writeOutTargets } from "./option-targets.ts";

/**
 * Write targets of an OUTPUT_WRITERS command (the files and directories it
 * writes or extracts into), [] when it writes nothing (`curl URL` prints,
 * `tar -t` lists), null when they can't be known (an unlisted flag, a missing
 * value, no mode). What the flags mean:
 * - curl: the output flags; `-O`/`--remote-name[-all]` saves into the cwd.
 * - wget: the output flags; without `-O` and `-P` it saves into the cwd.
 * - tar: creating (`c r u A`) writes `-f`; extracting (`x`) writes `-C` or
 *   the cwd; listing/diffing (`t d`) writes nothing; any other mix is unknown.
 * - zip: the archive operand (or `-O`), plus `-b`.
 * - unzip: `-d`, else the cwd; `-l -t -p -v` write nothing.
 * - rsync: the destination (the last operand of two or more), plus the
 *   backup, temp, partial-dir, log and batch outputs.
 */
export function outputWriterTargets(name: string, args: string[], globs: boolean[]): Target[] | null {
	const spec = OUTPUT_WRITERS[name];
	let argv = args;
	let marks = globs;
	if (name === "tar") {
		const expanded = expandOldTar(args, globs);
		if (expanded === null) return null;
		argv = expanded.args;
		marks = expanded.globs;
	}
	const scan = scanOptions(spec, argv, marks);
	if (scan === null) return null;
	const has = (...flags: string[]): boolean => flags.some((f) => scan.present.has(f));
	const get = (...flags: string[]): Target[] => flags.flatMap((f) => scan.values.get(f) ?? []);
	const cwd: Target = { word: ".", glob: false };
	const outs = [...spec.outFlags].flatMap((c) => get(`-${c}`)).concat(spec.outLongs.flatMap((l) => get(`--${l}`)));
	switch (name) {
		case "curl": {
			const saved = has("-O", "--remote-name", "--remote-name-all") && get("--output-dir").length === 0 ? [...outs, cwd] : outs;
			return [...saved, ...writeOutTargets(get("-w", "--write-out"))];
		}
		case "wget":
			return has("-O", "--output-document") || get("-P", "--directory-prefix").length > 0 ? outs : [...outs, cwd];
		case "tar": {
			const creating = has("-c", "-r", "-u", "-A", "--create", "--append", "--update", "--catenate", "--concatenate");
			const extracting = has("-x", "--extract", "--get");
			const reading = has("-t", "-d", "--list", "--diff", "--compare");
			if (Number(creating) + Number(extracting) + Number(reading) !== 1) return null;
			if (reading) return [];
			if (creating) return get("-f", "--file").length > 0 ? get("-f", "--file") : null;
			return get("-C", "--directory").length > 0 ? get("-C", "--directory") : [cwd];
		}
		case "zip": {
			const archive = get("-O", "--output-file");
			const written = archive.length > 0 ? archive : scan.operands.slice(0, 1);
			return written.length === 0 ? null : [...written, ...get("-b", "--temp-path")];
		}
		case "unzip":
			if (has("-l", "-t", "-p", "-v")) return [];
			return get("-d").length > 0 ? get("-d") : [cwd];
		case "rsync": {
			const dest = scan.operands.length >= 2 ? scan.operands[scan.operands.length - 1] : undefined;
			return dest === undefined ? outs : [...outs, { ...dest, remote: isRemoteSpec(dest.word) }];
		}
		default:
			return null;
	}
}

/** Flags that send something besides the URL (a body, a local file, a cookie file) or move the request elsewhere. */
export const FETCH_SENDING_FLAGS: Record<"curl" | "wget", readonly string[]> = {
	curl: [
		"-d",
		"-F",
		"-T",
		"-b",
		"-x",
		"--data",
		"--data-raw",
		"--data-binary",
		"--data-ascii",
		"--data-urlencode",
		"--json",
		"--form",
		"--form-string",
		"--upload-file",
		"--cookie",
		"--proxy",
		"--resolve",
		"--connect-to",
		"--unix-socket",
		"--quote",
		"--request-target",
	],
	wget: [
		"-i",
		"-B",
		"--post-data",
		"--post-file",
		"--body-data",
		"--body-file",
		"--input-file",
		"--base",
		"--load-cookies",
		"--save-cookies",
		"-r",
		"--recursive",
		"--mirror",
		"-p",
		"--page-requisites",
		"--span-hosts",
	],
};

/**
 * curl flags that also disqualify an auto-allowed fetch: local key material
 * (`-E`, `--cert`, `--key`) and `--location-trusted` (forwards credentials to
 * redirect hosts). Together with FETCH_SENDING_FLAGS.curl this classifies every
 * curl flag that takes a value or changes where credentials go; the rest are
 * allowed. A test pins that each OUTPUT_WRITERS.curl entry is in one list or
 * the other, so a new flag can't slip in unjudged.
 */
export const CURL_FETCH_DISQUALIFIERS: readonly string[] = [
	...FETCH_SENDING_FLAGS.curl,
	"-E",
	"-Q",
	"--cert",
	"--key",
	"--location-trusted",
];

/** The lowercase host of an absolute http(s) URL word, undefined for anything else. */
export function urlHost(word: string): string | undefined {
	// strict authority: curl and WHATWG disagree on `\`, `@`, `%` and non-ASCII hosts, so only plain ones pass
	if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?([/?#]|$)/i.test(word) || /[$`\s]/.test(word)) return undefined;
	try {
		const url = new URL(word);
		return url.username === "" && url.password === "" ? url.hostname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}
