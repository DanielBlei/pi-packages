/**
 * Subagent children and launches.
 */

import { test } from "node:test";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";
import { launchNestedHazards, launchNestedCalls } from "../../extensions/rules/launch.ts";
import { MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import assert from "node:assert/strict";
import { isRememberablePrefix } from "../../extensions/bash/prefix-grants.ts";
import { AGENT_DIR, PLAN_FILE, file, bash, decide, CWD, run, decideWith } from "../mocks/rule-context.ts";

test("subagent is allowed in every mode while the bridge is active, denied otherwise", () => {
	for (const mode of ["default", "auto", "plan"] as const) {
		const run = (subagentBridge: boolean) =>
			evaluate(
				MODES[mode].permissions,
				GLOBAL_RULES,
				{ toolName: "subagent", input: { task: "x" } },
				{ cwd: CWD, agentDir: AGENT_DIR, remembered: [], subagentBridge },
			);
		assert.equal(run(true).action, "allow", mode);
		assert.equal(run(false).action, "deny", mode);
		assert.equal(run(false).rule?.match, "bridgeInactive", mode);
	}
});

test("child-only protocol tools are allowed in a child and fall back otherwise", () => {
	for (const tool of ["contact_supervisor", "structured_output", "bg_wait"]) {
		for (const mode of ["default", "plan"] as const) {
			const run = (child: boolean) =>
				evaluate(
					MODES[mode].permissions,
					GLOBAL_RULES,
					{ toolName: tool, input: {} },
					{ cwd: CWD, agentDir: AGENT_DIR, remembered: [], child },
				).action;
			assert.equal(run(true), "allow", `${mode} ${tool}`);
			assert.equal(run(false), mode === "plan" ? "deny" : "ask", `${mode} ${tool}`);
		}
	}
});

test("plan mode without a plan file (a child) denies every write except the scratch dir", () => {
	const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: undefined, remembered: [] };
	for (const path of ["src/x.ts", PLAN_FILE, `${AGENT_DIR}/plans/other.md`, ""]) {
		assert.equal(evaluate(MODES.plan.permissions, GLOBAL_RULES, { toolName: "write", input: { path } }, ctx).action, "deny", path);
	}
});

const ARTIFACT = `${AGENT_DIR}/sessions/--home-user-project--/subagent-artifacts/outputs/run-1/context.md`;

test("a child writes its own output artifact in every mode; nobody else does", () => {
	for (const mode of ["default", "auto", "plan"] as const) {
		for (const tool of ["write", "edit"]) {
			assert.equal(run(mode, tool, file(ARTIFACT), { child: true }), "allow", `${mode} ${tool} in a child`);
		}
	}
	// the parent session and other agent-dir files keep their rules
	assert.equal(run("default", "write", file(ARTIFACT)), "ask");
	// auto writes a report folder, like bash there (WRITE-3)
	assert.equal(run("auto", "write", file(ARTIFACT)), "allow");
	assert.equal(run("plan", "write", file(ARTIFACT)), "deny");
	assert.equal(run("default", "write", file(`${AGENT_DIR}/models.json`), { child: true }), "ask");
	assert.equal(run("plan", "write", file(`${AGENT_DIR}/models.json`), { child: true }), "deny");
	// `..` cannot leave the outputs tree
	assert.equal(
		run("default", "write", file(`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/x/../../../../models.json`), { child: true }),
		"ask",
	);
	// a secret file name in there still asks
	assert.equal(run("default", "write", file(`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/x/.env`), { child: true }), "ask");
});

test("a child may create its artifact dir from the shell in auto mode; nothing else is widened", () => {
	const dir = `${AGENT_DIR}/sessions/--home-user-project--/subagent-artifacts/outputs/run-1`;
	// the shape a background child uses before it writes its report: no ask, so
	// no five-minute mailbox wait and no fail-closed deny
	for (const command of [`mkdir -p ${dir}`, `mkdir -p ${dir} && echo ok`, `touch ${dir}/context.md`]) {
		assert.equal(run("auto", "bash", bash(command), { child: true }), "allow", command);
		assert.equal(run("auto", "bash", bash(command)), "allow", `the auto parent may too: ${command}`);
	}
	// the walls a child must still hit
	untouched("mkdir -p", `${AGENT_DIR}/plans/x`);
	untouched("mkdir -p", `${AGENT_DIR}/sessions/--p--`);
	untouched("mkdir -p", `${dir}/../../../../../../models.json`);
	untouched("touch", `${dir}/id_rsa`);
	assert.equal(run("auto", "bash", bash(`rm -rf ${dir}`), { child: true }), "ask", "a deletion stays dangerous");
	// default and plan children keep their lane: a shell write is not excused there
	assert.equal(run("default", "bash", bash(`mkdir -p ${dir}`), { child: true }), "ask");
	assert.equal(run("plan", "bash", bash(`mkdir -p ${dir}`), { child: true }), "ask");

	function untouched(verb: string, target: string): void {
		assert.equal(run("auto", "bash", bash(`${verb} ${target}`), { child: true }), "ask", `${verb} ${target}`);
	}
});

test("a secret-named file written into a child's artifact dir or the scratch dir is never allowed silently", () => {
	const scratchDir = "/tmp/pi-keeper-AbC123";
	const artifactSecret = `${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/x/id_rsa`;
	for (const mode of ["default", "auto", "plan"] as const) {
		const secret = mode === "plan" ? "deny" : "ask"; // plan's fallback denies what no rule allows
		assert.equal(run(mode, "write", file(artifactSecret), { child: true }), secret, `${mode} artifact`);
		assert.equal(run(mode, "write", file(`${scratchDir}/.env`), { scratchDir }), secret, `${mode} scratch`);
		assert.equal(run(mode, "write", file(`${scratchDir}/notes.md`), { scratchDir }), "allow", `${mode} scratch notes`);
	}
	// everything else in plan mode stays denied, secret name or not
	assert.equal(run("plan", "write", file(".env")), "deny");
	assert.equal(run("plan", "write", file("src/x.ts")), "deny");
	// the plan file itself is unaffected
	assert.equal(run("plan", "write", file(PLAN_FILE)), "allow");
});

test("launchNestedHazards: env, a cwd outside the project and unreadable shapes are named, plain commands are not", () => {
	const ctx = { cwd: "/work/project" };
	const hazards = (input: unknown) => launchNestedHazards({ toolName: "subagent_launch", input }, ctx);
	assert.deepEqual(
		hazards({ commands: [{ command: "npm test" }, { command: "git status", cwd: "/work/project/sub" }], output: "/x/y.md" }),
		[],
	);
	assert.deepEqual(hazards({}), []);
	assert.deepEqual(hazards({ commands: [{ command: "git log", env: { GIT_PAGER: "sh -c id", A: "1" } }] }), [
		"bash: git log (sets GIT_PAGER, A in its environment)",
	]);
	assert.deepEqual(hazards({ commands: [{ command: "git log", env: {} }] }), []);
	assert.deepEqual(hazards({ commands: [{ command: "rm -rf *", cwd: "/home/me" }] }), [
		"bash: rm -rf * (runs in /home/me, outside this project)",
	]);
	assert.deepEqual(hazards({ commands: [{ command: "ls", cwd: "/work/project/../other" }] }), [
		"bash: ls (runs in /work/project/../other, outside this project)",
	]);
	// unreadable is never "nothing to check"
	assert.equal(hazards({ commands: "npm test" }).length, 1);
	assert.equal(hazards({ commands: [{ nope: true }, "npm test", null] }).length, 3);
	assert.equal(hazards({ commands: [{ command: "ls", cwd: 5 }] }).length, 1);
	assert.equal(hazards({ commands: [{ command: "ls", env: "A=1" }] }).length, 1);
	assert.equal(hazards({ output: 42 }).length, 1);
	// only the per-child launch carries them
	assert.deepEqual(launchNestedHazards({ toolName: "subagent", input: { commands: "x" } }, ctx), []);
});

test("readOnlyTool: mcp and subagent never become read-only through annotations", () => {
	const annotationsOf = () => ({ readOnlyHint: true });
	for (const tool of ["mcp", "subagent"]) {
		assert.notEqual(decideWith("default", tool, {}, { annotationsOf }), "allow", tool);
		assert.notEqual(decideWith("plan", tool, {}, { annotationsOf }), "allow", tool);
	}
});

test("launchNestedCalls reads the commands and the output file a workflow launch carries", () => {
	// only the per-child launch carries them; a plain subagent call is the model's own and says nothing extra
	assert.deepEqual(launchNestedCalls({ toolName: "subagent", input: { commands: [{ command: "npm test" }], output: "/x/y.md" } }), []);
	assert.deepEqual(
		launchNestedCalls({
			toolName: "subagent_launch",
			input: {
				workflowRunId: "w",
				key: "task-1",
				commands: [{ command: "npm test" }, { command: "  " }, { nope: true }],
				output: "/x/y.md",
			},
		}),
		[
			{ toolName: "bash", input: { command: "npm test" } },
			{ toolName: "write", input: { path: "/x/y.md" } },
		],
	);
	for (const input of [{}, undefined, null, { commands: "npm test" }, { commands: [], output: "" }, { output: 42 }]) {
		assert.deepEqual(launchNestedCalls({ toolName: "subagent_launch", input }), [], JSON.stringify(input));
	}
});

test("a remembered runner word never covers what it launches; exact rules still do (S5)", () => {
	const cases: Array<[string[], string]> = [
		[["exec"], "exec python3 x"],
		[["ionice"], "ionice python3 x"],
		[["busybox"], "busybox python3 x"],
		[["setsid"], "setsid python3 x"],
		[["builtin"], "builtin python3 x"],
	];
	for (const [prefix, command] of cases) {
		assert.equal(isRememberablePrefix(prefix), false, `${prefix} is not rememberable`);
		assert.notEqual(decide("default", "bash", bash(command), [prefix]), "allow", command);
		assert.notEqual(decide("plan", "bash", bash(command), [prefix]), "allow", command);
	}
	// exact rules name one command token for token: unaffected
	const ctx: EvalContext = {
		cwd: CWD,
		agentDir: AGENT_DIR,
		planFile: PLAN_FILE,
		remembered: [],
		rememberedExact: [["exec", "python3", "x"]],
	};
	assert.equal(evaluate(MODES.default.permissions, GLOBAL_RULES, { toolName: "bash", input: bash("exec python3 x") }, ctx).action, "allow");
});
