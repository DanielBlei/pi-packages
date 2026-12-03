/** Flags and operands through which a command writes a file. */

/**
 * Flag matchers. `exact`/`prefixes` match whole args; `shortLetters` match
 * inside single-dash clusters (`-Hx` contains `x`).
 */
export interface FlagSpec {
	exact?: string[];
	prefixes?: string[];
	shortLetters?: string;
	/** Long options (`--name`): matched as `--name`, `--name=…` and any getopt abbreviation (`--use-c`). */
	longs?: string[];
}

export const CHECKSUM_COMMANDS = ["sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "md5sum", "b2sum", "cksum", "sum"];

/**
 * Flags that make an otherwise read-only command run a program, hang, or
 * write somewhere that can't be named (effect "exec": never covered by a
 * rule). The flags that write a nameable file (`sort -o`, `tree -o`) are in
 * OUTPUT_FLAGS instead.
 */
export const WRITE_FLAGS: Record<string, FlagSpec> = {
	find: { exact: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls"], prefixes: ["-fprint"] },
	fd: { exact: ["--exec", "--exec-batch"], prefixes: ["--exec=", "--exec-batch="], shortLetters: "xX" },
	// --hostname-bin runs its value to build hyperlinks
	rg: { exact: ["--pre", "--hostname-bin"], prefixes: ["--pre=", "--hostname-bin="] },
	// tree -R writes 00Tree.html files
	tree: { exact: ["--fromfile"], shortLetters: "R" },
	// --compress-program runs its value
	sort: { longs: ["--compress-program"] },
	file: {
		exact: ["--compile", "--magic-file", "--files-from"],
		prefixes: ["--magic-file=", "--files-from="],
		shortLetters: "Cmf",
	},
	tail: { exact: ["--follow"], prefixes: ["--follow="], shortLetters: "fF" },
	date: { exact: ["-s", "--set"], prefixes: ["--set=", "-s"] },
	printf: { exact: ["-v"] },
	// -c/--check reads the file names to hash from a file
	...Object.fromEntries(CHECKSUM_COMMANDS.map((name): [string, FlagSpec] => [name, { shortLetters: "c", longs: ["--check"] }])),
};

/**
 * Output-file flags of read-only commands: the value is a write target
 * (effect "write", coverable when the target is inside the project).
 * `valueShort` lists the other short options that take a value (their text
 * is not scanned for flags); `attached` allows `-ofile`.
 */
export const OUTPUT_FLAGS: Record<string, { short: string; longs: string[]; valueShort: string; attached: boolean }> = {
	sort: { short: "o", longs: ["--output"], valueShort: "kStT", attached: true },
	tree: { short: "o", longs: [], valueShort: "PIHTL", attached: false },
};

/**
 * Roots whose args can be turned into flags or extra operands by an
 * unquoted glob, brace, or `$` expansion (a file named `-delete` makes
 * `find *` destructive; `uniq *` and `xxd *` write their second file). → not read-only,
 * and exec-effect: the targets are unknowable.
 */
export const GLOB_SENSITIVE_COMMANDS = new Set([
	"find",
	"fd",
	"rg",
	"git",
	"sort",
	"tree",
	"file",
	"uniq",
	"xxd",
	"sed",
	"gh",
	"kubectl",
	"oc",
	"docker",
	"podman",
]);

/**
 * Commands that only write files named by their operands. Not read-only;
 * a remembered rule covers one only when every target passes the project
 * check (bash/segment.ts `targetProblem`). Flags are listed so a value
 * (`install -m 644`, `truncate -s 0`) is never mistaken for a target: an
 * unlisted flag makes the targets unknown (not covered). `dir` = `-t` /
 * `--target-directory` names a destination directory. Every operand counts
 * as a target, sources of cp/mv/ln/install included (reading an outside or
 * secret file into the project should ask, and mv removes its sources).
 * Removals (rm, rmdir, unlink, shred) are NEVER_REMEMBER, not here.
 * The extractor is `fileWriterTargets` in bash/option-targets.ts (it reads this table).
 */
export interface WriterSpec {
	/** Short flags without a value. */
	flags: string;
	/** Short flags taking a value (next word, or attached). */
	valueFlags: string;
	/** Long flags without a value. */
	longs: string[];
	/** Long flags with a value (`--x=v` or `--x v`). */
	valueLongs: string[];
	/** Long flags with an optional attached value (`--backup[=CTL]`). */
	optionalLongs: string[];
	/** `-t` / `--target-directory` take a destination directory. */
	dir?: boolean;
}

export const FILE_WRITERS: Record<string, WriterSpec> = {
	cp: {
		flags: "abcdfHiLlnPpRrsTuUvxZ",
		valueFlags: "S",
		longs: [
			"archive",
			"attributes-only",
			"copy-contents",
			"debug",
			"dereference",
			"force",
			"interactive",
			"link",
			"no-clobber",
			"no-dereference",
			"no-target-directory",
			"one-file-system",
			"parents",
			"recursive",
			"remove-destination",
			"strip-trailing-slashes",
			"symbolic-link",
			"verbose",
		],
		valueLongs: ["suffix", "no-preserve", "sparse"],
		optionalLongs: ["backup", "preserve", "reflink", "update", "context"],
		dir: true,
	},
	mv: {
		flags: "bfinTuvZ",
		valueFlags: "S",
		longs: ["debug", "force", "interactive", "no-clobber", "no-target-directory", "strip-trailing-slashes", "verbose"],
		valueLongs: ["suffix"],
		optionalLongs: ["backup", "update", "context"],
		dir: true,
	},
	ln: {
		flags: "bdFfiLnPrsTv",
		valueFlags: "S",
		longs: [
			"directory",
			"force",
			"interactive",
			"logical",
			"no-dereference",
			"no-target-directory",
			"physical",
			"relative",
			"symbolic",
			"verbose",
		],
		valueLongs: ["suffix"],
		optionalLongs: ["backup"],
		dir: true,
	},
	// -s / --strip-program run a program: left out, so they make the targets unknown
	install: {
		flags: "bCcDdpTv",
		valueFlags: "gmoS",
		longs: ["compare", "debug", "directory", "no-target-directory", "preserve-timestamps", "verbose"],
		valueLongs: ["group", "mode", "owner", "suffix"],
		optionalLongs: ["backup", "context"],
		dir: true,
	},
	mkdir: { flags: "pvZ", valueFlags: "m", longs: ["parents", "verbose"], valueLongs: ["mode"], optionalLongs: ["context"] },
	touch: {
		flags: "acfhm",
		valueFlags: "drtA",
		longs: ["no-create", "no-dereference"],
		valueLongs: ["date", "reference", "time"],
		optionalLongs: [],
	},
	tee: { flags: "aip", valueFlags: "", longs: ["append", "ignore-interrupts"], valueLongs: [], optionalLongs: ["output-error"] },
	truncate: { flags: "co", valueFlags: "rs", longs: ["no-create", "io-blocks"], valueLongs: ["reference", "size"], optionalLongs: [] },
};

/**
 * Commands that write only where specific options say (not "every operand",
 * as FILE_WRITERS). Same coverage rule: a remembered rule covers one only
 * when every target stays in the project, and auto asks for a literal target
 * outside it. A flag that isn't listed (it might take a value, or write
 * somewhere) makes the targets unknown. The extractor is `outputWriterTargets`
 * in bash/; the per-command meaning of the flags is documented there.
 * Tables are deliberately small: the common flags of each tool, no more.
 */
export interface OptionSpec {
	/** Short flags without a value. */
	flags: string;
	/** Short flags taking a value that is not a write target (next word, or attached). */
	valueFlags: string;
	/** Short flags taking a value that is a path the command writes or extracts into. */
	outFlags: string;
	/** Short flags followed by a list of words up to the next flag (`zip -x a b`). */
	listFlags: string;
	/** Long flags without a value (`--no-<name>` is accepted too). */
	longs: string[];
	/** Long flags with a value that is not a target. */
	valueLongs: string[];
	/** Long flags with a value that is a path written. */
	outLongs: string[];
}

export const OUTPUT_WRITERS: Record<string, OptionSpec> = {
	// -o/--output, -c/--cookie-jar, -D/--dump-header, --trace*, --stderr, --etag-save and --output-dir
	// write; -O/--remote-name writes into the cwd. -K/--config and --next are left out (unknown).
	curl: {
		flags: "0123456#GIJLNORSZafghijklnpqsvV",
		valueFlags: "AbCdeEFHmPQrTuUwxXyYzt",
		outFlags: "ocD",
		listFlags: "",
		longs: [
			"silent",
			"show-error",
			"location",
			"fail",
			"fail-with-body",
			"insecure",
			"include",
			"head",
			"verbose",
			"compressed",
			"globoff",
			"get",
			"no-progress-meter",
			"progress-bar",
			"remote-name",
			"remote-name-all",
			"remote-header-name",
			"create-dirs",
			"http1.1",
			"http2",
			"http3",
			"ipv4",
			"ipv6",
			"no-buffer",
			"netrc",
			"raw",
			"tcp-nodelay",
			"junk-session-cookies",
			"location-trusted",
			"remote-time",
			"parallel",
			"retry-connrefused",
			"retry-all-errors",
			"negotiate",
			"anyauth",
			"basic",
			"digest",
			"ntlm",
			"tlsv1.2",
			"tlsv1.3",
			"path-as-is",
			"disable",
			"list-only",
			"fail-early",
		],
		valueLongs: [
			"header",
			"request",
			"user",
			"user-agent",
			"referer",
			"cookie",
			"max-time",
			"connect-timeout",
			"retry",
			"retry-delay",
			"retry-max-time",
			"proxy",
			"proxy-user",
			"cert",
			"cacert",
			"capath",
			"key",
			"resolve",
			"write-out",
			"range",
			"url",
			"upload-file",
			"limit-rate",
			"proto",
			"proto-redir",
			"oauth2-bearer",
			"aws-sigv4",
			"time-cond",
			"continue-at",
			"request-target",
			"max-redirs",
			"expect100-timeout",
			"interface",
			"noproxy",
			"keepalive-time",
			"data",
			"data-raw",
			"data-binary",
			"data-ascii",
			"data-urlencode",
			"json",
			"form",
			"form-string",
			"max-filesize",
			"speed-limit",
			"speed-time",
			"connect-to",
			"unix-socket",
			"ciphers",
			"pinnedpubkey",
			"quote",
		],
		outLongs: ["output", "output-dir", "cookie-jar", "dump-header", "trace", "trace-ascii", "stderr", "etag-save"],
	},
	// -O/--output-document and -P/--directory-prefix; with neither it saves into the cwd.
	// -o/-a (log files) and --save-cookies write too. -e/--execute is left out (wgetrc commands).
	wget: {
		flags: "cdhkmnpqrvxEFHKLNSV46",
		valueFlags: "tTwQlUiBARDIX",
		outFlags: "OPoa",
		listFlags: "",
		longs: [
			"quiet",
			"verbose",
			"no-verbose",
			"continue",
			"recursive",
			"no-clobber",
			"no-parent",
			"no-directories",
			"no-host-directories",
			"timestamping",
			"mirror",
			"convert-links",
			"page-requisites",
			"no-check-certificate",
			"content-disposition",
			"adjust-extension",
			"server-response",
			"spider",
			"show-progress",
			"inet4-only",
			"inet6-only",
			"no-cache",
			"no-cookies",
			"force-directories",
			"span-hosts",
			"relative",
			"backup-converted",
		],
		valueLongs: [
			"tries",
			"timeout",
			"wait",
			"waitretry",
			"read-timeout",
			"dns-timeout",
			"connect-timeout",
			"limit-rate",
			"user-agent",
			"referer",
			"header",
			"user",
			"password",
			"http-user",
			"http-password",
			"post-data",
			"post-file",
			"body-data",
			"body-file",
			"level",
			"accept",
			"reject",
			"domains",
			"include-directories",
			"exclude-directories",
			"bind-address",
			"quota",
			"input-file",
			"base",
			"load-cookies",
			"method",
		],
		outLongs: ["output-document", "directory-prefix", "output-file", "append-output", "save-cookies"],
	},
	// creating (-c -r -u -A): -f/--file is written; extracting (-x): -C/--directory, else the cwd;
	// listing/diffing (-t -d): nothing. No mode, or two, makes the targets unknown. Program flags
	// (--to-command, -I, ...) are PROGRAM_FLAGS; --remove-files and --listed-incremental are unlisted.
	tar: {
		flags: "cruxtAdzjJavpPkhmoOSUwWBl",
		valueFlags: "XTbNVH",
		outFlags: "fC",
		listFlags: "",
		longs: [
			"create",
			"append",
			"update",
			"catenate",
			"concatenate",
			"extract",
			"get",
			"list",
			"diff",
			"compare",
			"gzip",
			"gunzip",
			"ungzip",
			"bzip2",
			"xz",
			"zstd",
			"lzma",
			"lzop",
			"auto-compress",
			"verbose",
			"preserve-permissions",
			"same-permissions",
			"no-same-permissions",
			"same-owner",
			"no-same-owner",
			"numeric-owner",
			"keep-old-files",
			"keep-newer-files",
			"skip-old-files",
			"overwrite",
			"unlink-first",
			"one-file-system",
			"dereference",
			"hard-dereference",
			"absolute-names",
			"anchored",
			"wildcards",
			"totals",
			"sparse",
			"ignore-failed-read",
			"ignore-zeros",
			"verify",
			"recursion",
			"touch",
			"exclude-vcs",
			"exclude-caches",
			"exclude-backups",
			"no-overwrite-dir",
			"preserve",
			"acls",
			"xattrs",
			"selinux",
			"null",
		],
		valueLongs: [
			"exclude",
			"exclude-from",
			"files-from",
			"transform",
			"xform",
			"strip-components",
			"owner",
			"group",
			"mode",
			"mtime",
			"format",
			"newer",
			"newer-mtime",
			"blocking-factor",
			"label",
		],
		outLongs: ["file", "directory"],
	},
	// the archive operand is written (-O/--output-file names it instead; -b/--temp-path is a temp dir).
	// -m (moves: deletes the sources) and -d (deletes entries) are left out. -T/-TT are PROGRAM_FLAGS.
	zip: {
		flags: "rqjDXyufgvV0123456789",
		valueFlags: "tnPs",
		outFlags: "Ob",
		listFlags: "ix",
		longs: ["recurse-paths", "quiet", "junk-paths", "no-dir-entries", "no-extra", "symlinks", "update", "freshen", "filesync", "verbose"],
		valueLongs: ["password", "split-size"],
		outLongs: ["output-file", "temp-path"],
	},
	// extracts into -d DIR, else the cwd; -l -t -p -v only list, test or print.
	unzip: { flags: "oqnjaCLMUXVKfuvltpT", valueFlags: "P", outFlags: "d", listFlags: "x", longs: [], valueLongs: [], outLongs: [] },
	// the last operand (the destination) is written; a remote `host:path` counts as outside.
	// -e/--rsh/--rsync-path are PROGRAM_FLAGS; --remove-source-files is unlisted (deletes the sources).
	rsync: {
		flags: "avzrlptgoDHnPucxhqiSWRbLKkmyAXOJUE8",
		valueFlags: "fB",
		outFlags: "T",
		listFlags: "",
		longs: [
			"archive",
			"verbose",
			"compress",
			"recursive",
			"links",
			"perms",
			"times",
			"group",
			"owner",
			"devices",
			"specials",
			"dry-run",
			"progress",
			"update",
			"checksum",
			"partial",
			"inplace",
			"append",
			"append-verify",
			"delete",
			"delete-before",
			"delete-during",
			"delete-after",
			"delete-excluded",
			"human-readable",
			"stats",
			"itemize-changes",
			"whole-file",
			"relative",
			"backup",
			"copy-links",
			"copy-dirlinks",
			"keep-dirlinks",
			"hard-links",
			"xattrs",
			"acls",
			"sparse",
			"one-file-system",
			"prune-empty-dirs",
			"quiet",
			"numeric-ids",
			"list-only",
			"existing",
			"ignore-existing",
			"size-only",
			"ignore-times",
			"omit-dir-times",
			"mkpath",
			"protect-args",
			"cvs-exclude",
			"delay-updates",
			"fuzzy",
		],
		valueLongs: [
			"exclude",
			"include",
			"exclude-from",
			"include-from",
			"filter",
			"files-from",
			"port",
			"bwlimit",
			"timeout",
			"contimeout",
			"chmod",
			"chown",
			"usermap",
			"groupmap",
			"max-size",
			"min-size",
			"suffix",
			"password-file",
			"link-dest",
			"copy-dest",
			"compare-dest",
			"info",
			"debug",
			"modify-window",
			"block-size",
			"iconv",
			"skip-compress",
			"sockopts",
			"address",
			"max-delete",
			"compress-level",
			"out-format",
		],
		outLongs: ["backup-dir", "temp-dir", "partial-dir", "log-file", "write-batch", "only-write-batch"],
	},
};

/**
 * Flags that make a command that is NOT read-only run a program (checked
 * before the read-only list, so a remembered prefix such as `tar` never
 * covers them: they always ask). Small on purpose: single-token commands
 * that "Yes, and always allow" would otherwise remember. Same matching as
 * WRITE_FLAGS.
 */
export const PROGRAM_FLAGS: Record<string, FlagSpec> = {
	// --to-command / --checkpoint-action=exec / compress, info and rsh programs; old-style `tar xIf prog`
	tar: {
		longs: ["--to-command", "--checkpoint-action", "--use-compress-program", "--info-script", "--new-volume-script", "--rsh-command"],
		shortLetters: "IF",
	},
	// -e / --rsh and --rsync-path run a program
	rsync: { longs: ["--rsh", "--rsync-path"], shortLetters: "e" },
	// -T tests with unzip, -TT <cmd> runs <cmd>
	zip: { exact: ["-T", "-TT"], prefixes: ["-TT"], longs: ["--unzip-command", "--test"] },
	// -S <program> and -o ProxyCommand=… run programs
	scp: { shortLetters: "So" },
	sftp: { shortLetters: "So" },
	// pager / browser programs
	man: { longs: ["--pager", "--html", "--browser"], shortLetters: "PHB" },
};
