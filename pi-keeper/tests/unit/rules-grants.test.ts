/**
 * What remembered and granted commands cover.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { EvalContext, Action } from "../../extensions/rules/types.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { coveringPatterns, patternString } from "../../extensions/rules/why.ts";
import { type ModeName, MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import { AGENT_DIR, PLAN_FILE, file, bash, decide, CWD, run, decideWith } from "../mocks/rule-context.ts";

test("remembered commands apply in default and plan mode, per simple command", () => {
	const remembered = [
		["npm", "test"],
		["git", "commit"],
	];
	assert.equal(decide("default", "bash", bash("npm test"), remembered), "allow");
	assert.equal(decide("default", "bash", bash("npm test && git status"), remembered), "allow");
	assert.equal(decide("default", "bash", bash("rtk grep x && npm test"), remembered), "allow");
	// a chained unapproved command still asks
	assert.equal(decide("default", "bash", bash("npm test && rm y"), remembered), "ask");
	// plan mode shares the remembered list; unapproved commands still ask
	assert.equal(decide("plan", "bash", bash("npm test"), remembered), "allow");
	assert.equal(decide("plan", "bash", bash("npm test && npm run build"), remembered), "ask");
	assert.equal(decide("plan", "bash", bash("npm test"), []), "ask");
});

test("session exact rules cover only that command, in default and plan mode", () => {
	const ctx: EvalContext = {
		cwd: CWD,
		agentDir: AGENT_DIR,
		planFile: PLAN_FILE,
		remembered: [],
		rememberedExact: [["npm", "test", "--coverage"]],
	};
	const run = (mode: ModeName, command: string) =>
		evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, ctx).action;
	for (const mode of ["default", "plan"] as const) {
		assert.equal(run(mode, "npm test --coverage"), "allow");
		assert.equal(run(mode, "rtk npm test --coverage"), "allow");
		assert.equal(run(mode, "npm test"), "ask");
		assert.equal(run(mode, "npm test --coverage --watch"), "ask");
		assert.equal(run(mode, "npm test --coverage && rm x"), "ask");
	}
});

test("precedence: remembered allows never cover dangerous or privileged commands", () => {
	assert.equal(decide("default", "bash", bash("git push"), [["git"]]), "ask");
	assert.equal(decide("default", "bash", bash("git commit --amend"), [["git", "commit"]]), "ask");
	assert.equal(decide("default", "bash", bash("sudo ls"), [["sudo"]]), "deny");
	assert.equal(decide("default", "bash", bash("cat .env"), [["cat"]]), "ask");
	assert.equal(decide("default", "bash", bash("git rm x"), [["git"]]), "ask");
	// plan mode denies it: a dangerous command is never context-gathering
	assert.equal(decide("plan", "bash", bash("git push"), [["git"]]), "deny");
	assert.equal(decide("plan", "bash", bash("sudo ls"), [["sudo"]]), "deny");
	assert.equal(decide("plan", "bash", bash("cat .env"), [["cat"]]), "ask");
});

test("removals are never covered by a remembered prefix", () => {
	assert.equal(decide("default", "bash", bash("git -C . rm x"), [["git"]]), "ask");
	assert.equal(decide("default", "bash", bash("git --git-dir=.git rm x"), [["git"]]), "ask");
	assert.equal(decide("default", "bash", bash("docker container rm x"), [["docker", "container"]]), "ask");
	assert.equal(decide("default", "bash", bash("docker rmi img"), [["docker"]]), "ask");
	assert.equal(decide("default", "bash", bash("docker container ls"), [["docker", "container"]]), "allow");
});

test("reads outside the cwd ask until allowed for the session", () => {
	const outside = (mode: ModeName, tool: string, input: unknown, allowed = false): Action => {
		const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], outsideReadsAllowed: allowed };
		return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: tool, input }, ctx).action;
	};
	for (const mode of ["default", "auto", "plan"] as ModeName[]) {
		assert.equal(outside(mode, "read", file("/etc/hosts")), "ask", `${mode} read`);
		assert.equal(outside(mode, "bash", bash("cat /etc/hosts")), "ask", `${mode} cat`);
		assert.equal(outside(mode, "bash", bash("rtk grep x /usr/share")), "ask", `${mode} rtk grep`);
		// allowed for the session: back to the mode's normal decision
		assert.equal(outside(mode, "read", file("/etc/hosts"), true), "allow", `${mode} read allowed`);
		assert.equal(outside(mode, "bash", bash("cat /etc/hosts"), true), "allow", `${mode} cat allowed`);
		// secrets still ask after allowing outside reads
		assert.equal(outside(mode, "read", file("~/.ssh/id_rsa"), true), "ask", `${mode} secret`);
	}
	// not paths, or not existing, or exempt
	assert.equal(outside("plan", "bash", bash("rg '/api/v1' src")), "allow");
	assert.equal(outside("plan", "bash", bash("ls /no/such/dir")), "allow");
	assert.equal(outside("plan", "bash", bash("echo /etc/hosts")), "allow");
	assert.equal(outside("plan", "bash", bash("grep x src 2>/dev/null")), "allow");
	assert.equal(outside("plan", "read", file(PLAN_FILE)), "allow");
});

test("allow all edits for this session: default mode only, protections still ask", () => {
	const decideEdits = (mode: ModeName, tool: string, input: unknown, sessionEdits: boolean): Action => {
		const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], sessionEdits };
		return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: tool, input }, ctx).action;
	};
	for (const tool of ["edit", "write"]) {
		// flag off: asks; flag on: allowed in the cwd
		assert.equal(decideEdits("default", tool, file("src/x.ts"), false), "ask", tool);
		assert.equal(decideEdits("default", tool, file("src/x.ts"), true), "allow", tool);
		assert.equal(decideEdits("default", tool, file(`${CWD}/src/new.ts`), true), "allow", tool);
		// protected paths, outside the cwd, secrets and the agent dir keep asking
		for (const path of [
			".git/config",
			".husky/pre-commit",
			".pi/settings.local.json",
			"~/.bashrc",
			"../other/x.ts",
			"/etc/hosts",
			".env",
			".env.local",
			"~/.ssh/config",
			`${AGENT_DIR}/settings.json`,
			"server.pem",
		]) {
			assert.equal(decideEdits("default", tool, file(path), true), "ask", `${tool} ${path}`);
			assert.equal(decideEdits("default", tool, file(path), false), "ask", `${tool} ${path} (flag off)`);
		}
		// plan mode ignores the flag
		assert.equal(decideEdits("plan", tool, file("src/x.ts"), true), "deny", tool);
	}
	// the plan file is writable in every mode, with or without the edits flag
	assert.equal(decideEdits("plan", "edit", file(PLAN_FILE), true), "allow");
	assert.equal(decideEdits("default", "edit", file(PLAN_FILE), true), "allow");
	assert.equal(decideEdits("default", "edit", file(PLAN_FILE), false), "allow");
	// bash and other tools are not affected
	assert.equal(decideEdits("default", "bash", bash("touch x"), true), "ask");
	assert.equal(decideEdits("default", "mcp", {}, true), "ask");
	// auto mode is unchanged
	assert.equal(decideEdits("auto", "edit", file("src/x.ts"), false), "allow");
	assert.equal(decideEdits("auto", "edit", file(".git/config"), true), "ask");
});

test("sed: safe sed runs; exec sed always asks; sed -i is covered by `sed` only inside the project", () => {
	const bash = (command: string) => ({ command });
	assert.equal(decide("default", "bash", bash("sed -n 1,5p f")), "allow");
	assert.equal(decide("plan", "bash", bash("cat f | sed 's/a/b/g'")), "allow");
	// without a rule, writing sed asks
	assert.equal(decide("default", "bash", bash("sed -i 's/a/b/' README.md")), "ask");
	// exec-effect sed asks even under a remembered `sed`
	for (const command of ["sed '1e id' f", "sed 's/a/b/e' f", "sed -f s.sed f", "sed -i s/a/b/ *.md"]) {
		assert.equal(decide("default", "bash", bash(command), [["sed"]]), "ask", command);
	}
	// write-effect sed is covered while its targets stay in the project
	assert.equal(decide("default", "bash", bash("sed -i 's/a/b/' README.md"), [["sed"]]), "allow");
	assert.equal(decide("default", "bash", bash("sed 's/a/b/w out' f"), [["sed"]]), "allow");
	assert.equal(decide("default", "bash", bash("sed -i 's/a/b/' /etc/hosts"), [["sed"]]), "ask");
	// a safe awk program is a read; an unsafe one always asks (awk is never rememberable)
	assert.equal(decide("default", "bash", bash("awk '{print $1}' f")), "allow");
	assert.equal(decide("default", "bash", bash("awk -f prog.awk f")), "ask");
	assert.equal(decide("default", "bash", bash("gawk 'BEGIN{system(\"id\")}'"), [["gawk"]]), "ask");
});

test("default: a remembered write command covers only targets inside the project", () => {
	const covered: Array<[command: string, rule: string]> = [
		["sed -i 's/a/b/' README.md", "sed"],
		["cp a b", "cp"],
		["mkdir -p build/x", "mkdir"],
		["echo x | tee out.txt", "tee"],
		["sort -o out f", "sort"],
	];
	for (const [command, rule] of covered) {
		assert.equal(decide("default", "bash", bash(command), [[rule]]), "allow", command);
		assert.equal(decide("default", "bash", bash(command)), "ask", `no rule: ${command}`);
		assert.equal(decide("plan", "bash", bash(command)), "ask", `plan, no rule: ${command}`);
	}
	const notCovered: Array<[command: string, rule: string]> = [
		["sed -i 's/a/b/' /etc/hosts", "sed"],
		["sed -i 's/a/b/' .git/config", "sed"],
		["sed -i 's/a/b/' .env", "sed"],
		["cp x ~/foo", "cp"],
		["cp /etc/shadow ./x", "cp"],
		["mv ../x .", "mv"],
		["echo x | tee $OUT", "tee"],
		['mkdir "$D"', "mkdir"],
		["cp -t /tmp x", "cp"],
		["sed '1e id' f", "sed"],
		["sed 's/a/b/e' f", "sed"],
		["tar --to-command=sh -xf a.tar", "tar"],
	];
	for (const [command, rule] of notCovered) {
		assert.equal(decide("default", "bash", bash(command), [[rule]]), "ask", command);
	}
});

// --- workflow command grants ---

test("commandGrants: cover like project allow rules, default mode only, never exec or dangerous", () => {
	const grants = {
		prefixes: [
			["git", "add"],
			["git", "commit"],
		],
		exact: [],
	};
	assert.equal(decideWith("default", "bash", bash("git add . && git commit -m x"), { commandGrants: grants }), "allow");
	assert.equal(decideWith("default", "bash", bash("git push"), { commandGrants: grants }), "ask");
	assert.equal(decideWith("default", "bash", bash("git commit -m x && npm test"), { commandGrants: grants }), "ask");
	assert.equal(decideWith("default", "bash", bash("git add . && git push --force"), { commandGrants: grants }), "ask");
	assert.equal(decideWith("default", "bash", bash("git add ."), {}), "ask");
	// plan mode does not list the matcher
	assert.equal(decideWith("plan", "bash", bash("git commit -m x"), { commandGrants: grants }), "ask");
	// exec-effect command: not coverable
	assert.equal(
		decideWith("default", "bash", bash("git -c core.pager=x log"), { commandGrants: { prefixes: [["git"]], exact: [] } }),
		"ask",
	);
});

test("coveringPatterns: a minimal set, earlier sources first; none for uncovered commands", () => {
	const sources = [
		{ label: "session", prefixes: [["git", "add"]], exact: [] },
		{
			label: "project",
			prefixes: [
				["git", "add"],
				["git", "commit"],
			],
			exact: [["npm", "test"]],
		},
	];
	const names = (command: string) => coveringPatterns(command, sources, CWD).map((p) => `${p.label}:${patternString(p.tokens, p.exact)}`);
	assert.deepEqual(names("git commit -m x"), ["project:git commit *"]);
	assert.deepEqual(names("git add . && git commit -m x"), ["session:git add *", "project:git commit *"]);
	assert.deepEqual(names("npm test"), ["project:npm test (exact)"]);
	assert.deepEqual(names("git status"), []);
	assert.deepEqual(names("git push"), []);
});

test("a remembered whole command runs in default mode only, and only character for character", () => {
	const command = "python3 - <<'PY'\nprint(1)\nPY";
	const rememberedVerbatim = [command];
	assert.equal(run("default", "bash", bash(command)), "ask");
	assert.equal(run("default", "bash", bash(command), { rememberedVerbatim }), "allow");
	assert.equal(run("default", "bash", bash(`  ${command}\n`), { rememberedVerbatim }), "allow", "surrounding whitespace is ignored");
	assert.equal(run("default", "bash", bash(command.replace("print(1)", "print(2)")), { rememberedVerbatim }), "ask");
	assert.equal(run("plan", "bash", bash(command), { rememberedVerbatim }), "ask", "plan mode ignores it");
});

test("a remembered command that is dangerous still asks", () => {
	const command = "git push origin main";
	assert.equal(run("default", "bash", bash(command), { rememberedVerbatim: [command] }), "ask");
});
