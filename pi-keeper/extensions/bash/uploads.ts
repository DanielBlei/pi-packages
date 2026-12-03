/** Uploads of secret files. */

import { basename } from "node:path";
import { OUTPUT_WRITERS } from "../modes/write-flags.ts";
import { expandHome, isSecretFile, resolvePath, type SecretContext } from "./paths.ts";
import { GLOB_STAR_LIMIT, expandGlob, globToRegExp, starCount } from "./glob.ts";
import type { PathContext } from "./scan.ts";
import { endsLikeHomeSecret, unitsWithDirs } from "./walk.ts";
import { scanSearch, secretFilesUnder } from "./search.ts";

// ---------------------------------------------------------------------------
// Uploads of secret files
// ---------------------------------------------------------------------------

/** Files a curl command line sends: `-d @f`, `--data-binary @f`, `--data-urlencode name@f`, `-F name=@f` / `name=<f`, `-T f`. */
function curlUploadFiles(args: readonly string[]): string[] {
	const files: string[] = [];
	const spec = OUTPUT_WRITERS.curl;
	const fromData = (v: string): void => {
		if (v.startsWith("@")) files.push(v.slice(1));
	};
	const fromUrlencode = (v: string): void => {
		const m = /^[^=@]*@(.+)$/.exec(v);
		if (m !== null) files.push(m[1]);
	};
	const fromForm = (v: string): void => {
		const m = /^[^=]*=[@<]([^;]*)/.exec(v) ?? /^[@<]([^;]*)/.exec(v);
		if (m !== null) files.push(m[1], ...m[1].split(","));
	};
	const take = (flag: string, value: string): void => {
		if (flag === "d" || /^(data|data-raw|data-binary|data-ascii|json)$/.test(flag)) fromData(value);
		else if (flag === "data-urlencode") fromUrlencode(value);
		else if (flag === "F" || flag === "form") fromForm(value);
		else if (flag === "T" || flag === "upload-file") files.push(value);
	};
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const name = (eq === -1 ? a : a.slice(0, eq)).slice(2);
			const takesValue = spec.valueLongs.includes(name) || spec.outLongs.includes(name);
			const value = eq !== -1 ? a.slice(eq + 1) : takesValue ? args[++k] : undefined;
			if (value !== undefined) take(name, value);
		} else if (a.startsWith("-") && a !== "-") {
			for (let c = 1; c < a.length; c++) {
				const ch = a[c];
				if (spec.valueFlags.includes(ch) || spec.outFlags.includes(ch)) {
					const rest = a.slice(c + 1);
					const value = rest !== "" ? rest : args[++k];
					if (value !== undefined) take(ch, value);
					break;
				}
			}
		}
	}
	return files;
}

/** Files a wget command line sends: `--post-file`, `--body-file`. */
function wgetUploadFiles(args: readonly string[]): string[] {
	const files: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const m = /^--(post-file|body-file)(?:=(.*))?$/.exec(args[k]);
		if (m === null) continue;
		const value = m[2] ?? args[++k];
		if (value !== undefined) files.push(value);
	}
	return files;
}

/**
 * Secret files (isSecretFile, or a glob that can match a .env) that a curl or
 * wget command uploads (`curl -d @.env URL`, `-F f=@key.pem`, `-T id_rsa`,
 * `wget --post-file=.env`; also through `rtk curl`). For the `secretUpload`
 * ask in every mode, auto included. Uploads of other files are untouched.
 */
export const UNCHECKED_TREE = " (too large or unreadable to check)";

export function secretUploads(command: string, ctx: PathContext): string[] {
	const found: string[] = [];
	for (const { unit, dir } of unitsWithDirs(command, ctx)) {
		const name = basename(unit[0] ?? "");
		// `scp -r . host:/x` sends whatever secret the tree holds
		if (name === "scp" && unit.slice(1).some((a) => /^-[a-zA-Z0-9]*r/.test(a)) && /^[^/]*:/.test(unit.at(-1) ?? "")) {
			for (const source of unit.slice(1, -1).filter((a) => !a.startsWith("-") && !/^[^/]*:/.test(a))) {
				const { secrets, limit } = secretFilesUnder(resolvePath(source, dir ?? ctx.cwd), ctx, scanSearch("grep", ["-r", "x"]), true);
				found.push(...secrets);
				if (limit && secrets.length === 0) found.push(`${source}${UNCHECKED_TREE}`);
			}
		}
		const files = name === "curl" ? curlUploadFiles(unit.slice(1)) : name === "wget" ? wgetUploadFiles(unit.slice(1)) : [];
		for (const file of files) {
			const path = expandHome(file);
			if (isSecretFile(path, { cwd: dir, agentDir: ctx.agentDir }) || endsLikeHomeSecret(path, dir) || globMatchesSecretFile(path))
				found.push(file);
		}
	}
	return found;
}

const SECRET_FILE_SAMPLES = [".env", ".env.local", ".env.development", ".env.production", ".env.test"];

/** A glob whose basename can match a .env file. Leading `*`/`?`/`[` never match dotfiles. */
export function globMatchesSecretFile(word: string, capped = true): boolean {
	// too many stars to check: it may match anything, a secret included
	if (capped && starCount(word) > GLOB_STAR_LIMIT) return true;
	const name = basename(word);
	if (!name.startsWith(".") || !/[*?[]/.test(name)) return false;
	const pattern = globToRegExp(name, capped);
	return pattern === null || SECRET_FILE_SAMPLES.some((sample) => pattern.test(sample));
}

/**
 * True when an unquoted glob operand matches a secret file, or a link to one,
 * by looking at the directory: `conf/*` holding an `id_rsa` is a secret read
 * that no pattern on the word can show. Unreadable by the limit counts as one.
 */
export function globMatchesSecretOnDisk(word: string, ctx: SecretContext | undefined, capped = true): boolean {
	if (ctx?.cwd === undefined || !/[*?[{]/.test(word) || word.startsWith("-")) return false;
	const matches = expandGlob(word, ctx.cwd, capped);
	return matches === null || matches.some((match) => isSecretFile(match, ctx));
}
