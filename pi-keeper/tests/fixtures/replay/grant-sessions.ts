/**
 * Synthetic sessions for replaying the structured `grant` field of choice rows: one session per case, so grants never
 * leak between cases. Call `g1` is answered with the grant; the later calls are judged with it. Synthetic only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { shrinkTarget } from "./session-tree.ts";

const T0 = Date.parse("2026-01-02T10:00:00Z");
const at = (n: number) => new Date(T0 + n * 1000).toISOString();

export interface GrantCase {
	name: string;
	mode?: "default" | "auto" | "plan";
	/** The answered call: a bash command, or the input of another tool. */
	answered: string | { tool: string; input: Record<string, unknown> };
	/** The fields of the choice row (`grant`, or only `remembered` as an old log has). */
	choice: Record<string, unknown>;
	/** Later bash calls the grant covers. */
	covered: string[];
	/** Later bash calls that still ask. */
	still: string[];
	needsPython?: boolean;
}

/**
 * `outside`: an empty directory outside every case's project, where a git repository is made. Reads under the temp
 * directory are free, so the outside-read cases name system files that exist.
 */
export function grantCases(outside: string): GrantCase[] {
	// nested in the project buildGrantSession makes for the case: reads there never ask, git does
	const repo = join(dirname(outside), "git-dirs", "project", "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const loop = 'for f in data/*.json; do cat "$f"; done';
	const whileScript = "python3 -c 'n = 0\nwhile n < 3:\n    n += 1\nprint(n)'";
	return [
		// the edits grant covers the file tools only: replay judges bash calls, so none changes
		{
			name: "edits",
			answered: { tool: "edit", input: { path: "src/a.txt" } },
			choice: { grant: { kind: "edits" } },
			covered: [],
			still: ["mkdir newdir"],
		},
		{
			name: "outside-reads",
			answered: { tool: "read", input: { path: "/etc/hosts" } },
			choice: { grant: { kind: "outside-reads" } },
			covered: ["wc -l /etc/hosts"],
			still: ["cat /etc/.env"],
		},
		{
			name: "read-dirs",
			answered: { tool: "read", input: { path: "/etc/hosts" } },
			choice: { grant: { kind: "read-dirs", dirs: ["/etc"] } },
			covered: ["wc -l /etc/hosts"],
			still: ["wc -l /usr/bin/env"],
		},
		{
			name: "run-dirs",
			mode: "auto",
			answered: "make -C /srv/example/build",
			choice: { grant: { kind: "run-dirs", dirs: ["/srv/example/build"] }, remembered: "work in /srv/example/build/" },
			covered: ["make -C /srv/example/build test"],
			still: ["make -C /srv/example/other"],
		},
		{
			name: "git-dirs",
			answered: `cd ${repo} && git log`,
			choice: { grant: { kind: "git-dirs", dirs: [repo] }, remembered: `git in ${repo}/` },
			covered: [`cd ${repo} && git status`],
			still: ["cd /srv/example/other && git status"],
		},
		{
			name: "loop-globs",
			answered: loop,
			choice: { grant: { kind: "loop-globs" }, remembered: "loops over globs" },
			covered: [loop],
			still: ['for f in data/*.json; do rm "$f"; done'],
		},
		{
			name: "python-while",
			answered: whileScript,
			choice: { grant: { kind: "python-while" }, remembered: "python while loops" },
			covered: [whileScript],
			still: ["python3 -c 'import requests'"],
			needsPython: true,
		},
		{
			name: "secret-call",
			answered: "cat .env",
			choice: { grant: { kind: "secret-call" }, remembered: "this exact command, for the secret it touches" },
			covered: ["cat .env"],
			still: ["head .env"],
		},
		{
			name: "prefixes",
			answered: "npm install left-pad",
			choice: { grant: { kind: "prefixes", prefixes: [["npm", "install"]] }, remembered: "npm install *" },
			covered: ["npm install right-pad"],
			still: ["npm publish"],
		},
		{
			name: "exact-verbatim",
			answered: 'bash tool.sh "a b"',
			choice: { grant: { kind: "exact" }, remembered: 'exact: bash tool.sh "a b"' },
			covered: ['bash tool.sh "a b"'],
			still: ['bash tool.sh "a c"'],
		},
		{
			name: "exact-tokens",
			answered: "npm run build",
			choice: { grant: { kind: "exact", tokens: true }, remembered: "exact: npm run build" },
			covered: ["npm run build"],
			still: ["npm run build --watch"],
		},
		// an old log has no `grant`: only the prefix form of `remembered` applies, as before
		{
			name: "old-log-prefix",
			answered: "npm install left-pad",
			choice: { remembered: "npm install *" },
			covered: ["npm install right-pad"],
			still: ["npm publish"],
		},
		{
			name: "old-log-other",
			mode: "auto",
			answered: "make -C /srv/example/build",
			choice: { remembered: "work in /srv/example/build/" },
			covered: [],
			still: ["make -C /srv/example/build test"],
		},
		// a field this script does not know, or a broken one, grants nothing
		{
			name: "malformed",
			answered: "npm install left-pad",
			choice: { grant: { kind: "read-dirs", dirs: "/" } },
			covered: [],
			still: ["wc -l /etc/hosts"],
		},
	];
}

/** Writes `<root>/<name>/session.jsonl` and its project; returns the session path. Ids: g1, then c1.. (covered), s1.. (still). */
export function buildGrantSession(root: string, test: GrantCase): string {
	const dir = join(root, test.name);
	const project = join(dir, "project");
	mkdirSync(join(project, "data"), { recursive: true });
	writeFileSync(join(project, "data", "a.json"), "{}\n");
	const mode = test.mode ?? "default";
	const lines: unknown[] = [{ type: "session", id: `${test.name}-id`, cwd: project, timestamp: at(0) }];
	let n = 1;
	const add = (id: string, tool: string, input: Record<string, unknown>, choice?: Record<string, unknown>) => {
		const target = shrinkTarget(String(input.command ?? input.path));
		const row = (data: Record<string, unknown>) => ({
			type: "custom",
			customType: "pi-keeper-permission",
			timestamp: at(n++),
			data: { toolCallId: id, tool, mode, target, matcher: null, ...data },
		});
		lines.push({
			type: "message",
			timestamp: at(n++),
			message: { role: "assistant", content: [{ type: "toolCall", id, name: tool, arguments: input }] },
		});
		lines.push(row({ phase: "decide", action: "ask" }));
		if (choice !== undefined) lines.push(row({ phase: "choice", options: { primary: [], secondary: [] }, waitMs: 1, ...choice }));
	};
	if (typeof test.answered === "string") add("g1", "bash", { command: test.answered }, test.choice);
	else add("g1", test.answered.tool, test.answered.input, test.choice);
	test.covered.forEach((command, i) => add(`c${i + 1}`, "bash", { command }));
	test.still.forEach((command, i) => add(`s${i + 1}`, "bash", { command }));
	const path = join(dir, "session.jsonl");
	writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
	return path;
}
