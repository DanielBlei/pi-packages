/**
 * End-to-end flows: asks, grants, modes and settings.
 */

import { describe, before, it, after } from "node:test";
import {
	type Harness,
	startPi,
	planFileOf,
	KEY,
	type SessionEntry,
	scratchOf,
	restoreBell,
	toolsSection,
	type Sandbox,
} from "../mocks/pi.ts";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { contractSection } from "../../extensions/prompt-blocks.ts";
import { RTK_INSTALLED } from "../../extensions/modes/hints.ts";
import { MODES } from "../../extensions/modes/table.ts";
import { spawnSync } from "node:child_process";
import {
	sandboxed,
	lastStatus,
	PERMISSION,
	telemetry,
	type Event,
	PACKAGE_ROOT,
	notes,
	writeRules,
	rulesFile,
	trustStore,
} from "../mocks/flows.ts";

after(() => restoreBell());

/** Last telemetry event of a phase for a target. */
function lastEvent(h: Harness, phase: string, target: string): Event {
	const found = telemetry(h, phase)
		.filter((e) => e.target === target || e.target === undefined)
		.pop();
	assert.ok(found, `no ${phase} telemetry for ${target}`);
	return found;
}

const readRules = (sb: Sandbox): { allow?: string[]; ask?: string[]; deny?: string[] } =>
	(JSON.parse(readFileSync(rulesFile(sb), "utf8")) as { "pi-keeper": { permissions: { allow?: string[] } } })["pi-keeper"].permissions;

describe("flow 1: default loop and persistence", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("asks for git commit with session and project options, and More… behind", async () => {
		h.answer(PERMISSION, /Yes, and always allow `git commit` in this project/);
		const result = await h.tool("bash", { command: "git commit -m x" });
		assert.equal(result.blocked, false);
		assert.equal(h.dialogs.length, 1);
		assert.deepEqual(h.dialogs[0].options, [
			"Yes",
			"Yes, and don't ask again for `git commit` this session (also via rtk)",
			"Yes, and always allow `git commit` in this project",
			"No",
			"More…",
		]);
		assert.match(h.dialogs[0].title, /Permission required \(default mode\)/);
		h.assertNoPendingAnswers();
	});

	it("saved the rule, recorded the trust hash and excluded the file from git", () => {
		assert.deepEqual(readRules(sb).allow, ["Bash(git commit *)"]);
		assert.equal(Object.keys(trustStore(sb)).length, 1);
		assert.ok(trustStore(sb)[rulesFile(sb)], "hash recorded under the rules file path");
		assert.match(readFileSync(join(sb.cwd, ".git", "info", "exclude"), "utf8"), /^\.pi\/settings\.local\.json$/m);
	});

	it("telemetry: decide(ask) then choice(remember-project)", () => {
		const decide = lastEvent(h, "decide", "git commit -m x");
		assert.equal(decide.action, "ask");
		assert.equal(decide.tool, "bash");
		assert.equal(decide.mode, "default");
		const choice = lastEvent(h, "choice", "git commit -m x");
		assert.equal(choice.choice, "Yes, and always allow `git commit` in this project");
		assert.equal(choice.outcome, "remember-project");
		assert.equal(choice.remembered, "git commit *");
		assert.equal(choice.scope, "project");
		assert.ok(
			h.entries.findIndex((e) => (e.data as Event).phase === "decide") < h.entries.findIndex((e) => (e.data as Event).phase === "choice"),
		);
	});

	it("after a restart the rule runs silently (also via rtk) while git push still asks", async () => {
		const restarted = await startPi({ sandbox: sb });
		await restarted.session();
		const silent = await restarted.tool("bash", { command: "rtk git commit -m y" });
		assert.equal(silent.blocked, false);
		assert.equal(restarted.dialogs.length, 0);
		const decide = lastEvent(restarted, "decide", "rtk git commit -m y");
		assert.equal(decide.action, "allow");
		assert.equal(decide.matcher, "projectAllowBash");

		restarted.answer(PERMISSION, "No");
		const push = await restarted.tool("bash", { command: "git push origin main" });
		assert.equal(push.blocked, true);
		assert.equal(restarted.dialogs.length, 1);
		assert.equal(lastEvent(restarted, "decide", "git push origin main").matcher, "dangerousBash");
		restarted.assertNoPendingAnswers();
	});

	it("while planning the saved rule doesn't apply: git commit asks, with no project option", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("mode", "plan");
		h.answer(PERMISSION, "No");
		const commit = await h.tool("bash", { command: "git commit -m z" });
		assert.equal(commit.blocked, true);
		assert.equal(h.dialogs.length, 1, "the project rule must not allow it in plan mode");
		const options = h.dialogs[0].options.join("\n");
		assert.match(options, /this session/);
		assert.doesNotMatch(options, /in this project/);
		h.assertNoPendingAnswers();
	});
});

describe("flow 3: reject semantics", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("rejecting one of three parallel calls blocks the others without a dialog", async () => {
		h.answer(PERMISSION, "No");
		const [a, b, c] = await Promise.all([
			h.tool("bash", { command: "make a" }),
			h.tool("bash", { command: "make b" }),
			h.tool("bash", { command: "make c" }),
		]);
		for (const r of [a, b, c]) {
			assert.equal(r.blocked, true);
			assert.equal(r.terminate, true);
			assert.match(r.reason ?? "", /rejected/);
		}
		assert.equal(h.dialogs.length, 1);
		assert.deepEqual(
			telemetry(h, "choice").map((e) => [e.target, e.outcome]),
			[
				["make a", "reject"],
				["make b", "auto-reject"],
				["make c", "auto-reject"],
			],
		);
		h.assertNoPendingAnswers();
	});

	it("input from an extension does not reset it, a user steer does", async () => {
		await h.prompt("from an extension", { source: "extension", streaming: "steer" });
		const stillRejected = await h.tool("bash", { command: "make d" });
		assert.equal(stillRejected.blocked, true);
		assert.equal(h.dialogs.length, 1);

		await h.prompt("do it differently", { streaming: "steer" });
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "make e" })).blocked, false);
		assert.equal(h.dialogs.length, 2);
	});

	it("a new prompt resets it too", async () => {
		h.answer(PERMISSION, "No");
		await h.tool("bash", { command: "make f" });
		await h.prompt("next task");
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "make g" })).blocked, false);
	});

	it("More… > No, and tell pi: the text is the reason and the run is not terminated", async () => {
		h.answer(PERMISSION, "More…");
		h.answer(/esc back/, "No, and tell pi what to do instead");
		h.answer(/What should pi do instead/, { input: "use pnpm" });
		const result = await h.tool("bash", { command: "npm install left-pad" });
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /use pnpm/);
		assert.ok(!result.terminate, "the agent continues with the feedback");
		assert.equal(telemetry(h, "choice").pop()?.outcome, "reject-feedback");
		assert.equal(telemetry(h, "choice").pop()?.feedback, "use pnpm");

		// no reject state: the next call is asked normally
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "pnpm install left-pad" })).blocked, false);
		h.assertNoPendingAnswers();
	});

	it("Esc inside More… goes back to the main dialog", async () => {
		const before = h.dialogs.length;
		h.answer(PERMISSION, "More…");
		h.answer(/esc back/, "esc");
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "make h" })).blocked, false);
		assert.equal(h.dialogs.length - before, 3);
		h.assertNoPendingAnswers();
	});
});

describe("flow 5: session edits", () => {
	const sb = sandboxed();
	let h: Harness;
	const edit = (path: string) => ({ path, edits: [{ oldText: "one", newText: "two" }] });

	before(async () => {
		mkdirSync(join(sb.cwd, "src"), { recursive: true });
		writeFileSync(join(sb.cwd, "src", "a.ts"), "const x = one;\n");
		writeFileSync(join(sb.cwd, "src", "b.ts"), "const y = one;\n");
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("an edit shows the preview dialog; Yes, allow all edits this session sets the footer chip", async () => {
		h.answer(PERMISSION, "Yes, allow all edits this session");
		const result = await h.tool("edit", edit("src/a.ts"));
		assert.equal(result.blocked, false);
		assert.equal(h.dialogs[0].kind, "custom", "the diff preview dialog");
		assert.match(h.dialogs[0].title, /1 edit/);
		assert.ok(h.dialogs[0].options.includes("Yes, allow all edits this session"));
		assert.match(lastStatus(h), /default · edits/);
		assert.equal(telemetry(h, "choice").pop()?.outcome, "allow-edits");
	});

	it("the next edit is silent", async () => {
		assert.equal((await h.tool("edit", edit("src/b.ts"))).blocked, false);
		assert.equal(h.dialogs.length, 1);
	});

	it(".git/config and .env still ask, offering only Yes and No", async () => {
		for (const [tool, path] of [
			["edit", ".git/config"],
			["write", ".env"],
		] as const) {
			h.answer(PERMISSION, "Yes");
			const input = tool === "edit" ? edit(path) : { path, content: "SECRET=1\n" };
			assert.equal((await h.tool(tool, input)).blocked, false);
			// .env also offers a session yes for this tool on that file
			const secret = String((input as { path?: string }).path).endsWith(".env");
			assert.deepEqual(h.dialogs.at(-1)?.options, [
				"Yes",
				...(secret ? [`Yes, and allow ${tool} on this file this session`] : []),
				"No",
				"No, and tell pi what to do instead",
			]);
		}
		assert.equal(h.dialogs.length, 3);
		h.assertNoPendingAnswers();
	});

	it("session_start(new) resets the flag", async () => {
		await h.session("new");
		assert.doesNotMatch(lastStatus(h), /edits/);
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("edit", edit("src/a.ts"))).blocked, true);
		assert.ok(h.dialogs.at(-1)?.options.includes("Yes, allow all edits this session"), "asked again");
	});
});

describe("flow 6: /permissions and /mode", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("/permissions add deny writes the rule, then git push is blocked naming it", async () => {
		await h.command("permissions", "add deny git push *");
		assert.deepEqual(readRules(sb).deny, ["Bash(git push *)"]);
		assert.ok(notes(h).some((m) => /Added to .*deny: Bash\(git push \*\)/.test(m)));
		const result = await h.tool("bash", { command: "git push origin main" });
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /project rule Bash\(git push \*\)/);
		assert.equal(h.dialogs.length, 0);
	});

	it("rejects malformed additions", async () => {
		await h.command("permissions", "add maybe git status");
		await h.command("permissions", "add allow sudo *");
		assert.equal(h.notifications.at(-2)?.type, "error");
		assert.equal(h.notifications.at(-1)?.type, "error");
		assert.deepEqual(readRules(sb).allow, undefined);
	});

	it("/mode shows the rules summary when there is no UI, and a selector when there is", async () => {
		const headless = await startPi({ sandbox: sb, ui: "none" });
		await headless.session();
		await headless.command("mode");
		const text = headless.notifications.at(-1)?.message ?? "";
		assert.match(text, /Current mode: default/);
		assert.match(text, /deny 1/);
		assert.match(text, /deny: Bash\(git push \*\)/);
		assert.match(text, /Usage: \/mode \[default\|auto\|agentic\|plan\]/);

		// with a UI: a selector, not the text dump
		const notesBefore = h.notifications.length;
		h.answer(/Current mode: ● default/, "esc");
		await h.command("mode");
		assert.equal(h.dialogs.at(-1)?.kind, "custom");
		assert.equal(h.notifications.length, notesBefore, "Esc from the selector notifies nothing");
		h.assertNoPendingAnswers();
	});

	it("completions for /permissions add and /mode", () => {
		assert.deepEqual(
			h.complete("permissions", "a")?.map((c) => c.value),
			["add "],
		);
		assert.deepEqual(
			h.complete("permissions", "add ")?.map((c) => c.value),
			["add allow ", "add ask ", "add deny "],
		);
		assert.deepEqual(
			h.complete("permissions", "add de")?.map((c) => c.value),
			["add deny "],
		);
		assert.equal(h.complete("permissions", "x"), null);
		assert.deepEqual(
			h.complete("mode", "p")?.map((c) => c.value),
			["plan"],
		);
		assert.deepEqual(
			h.complete("mode", "")?.map((c) => c.value),
			["default", "auto", "agentic", "plan"],
		);
		assert.equal(h.complete("mode", "z"), null);
	});

	it("/permissions lists the rule; Remove deletes it from the file", async () => {
		h.answer(/Permission rules/, "[project deny] Bash(git push *)");
		h.answer(/\[project deny\] Bash\(git push \*\)/, "Remove");
		await h.command("permissions");
		h.assertNoPendingAnswers();
		const listed = h.dialogs.filter((d) => /Permission rules/.test(d.title)).at(-1);
		assert.equal(listed?.kind, "select");
		assert.deepEqual(listed?.options, ["[project deny] Bash(git push *)"]);
		assert.deepEqual(readRules(sb).deny, undefined);
		// emptied: nothing to list any more
		assert.match(h.notifications.at(-1)?.message ?? "", /No session or project rules/);
	});
});

describe("flow 8: read-only tools", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({
			sandbox: sb,
			toolAnnotations: {
				mcp__srv__list: { readOnlyHint: true },
				mcp__srv__mutate: {},
				mcp__srv__drop: { readOnlyHint: true, destructiveHint: true },
			},
		});
		await h.session();
	});

	it("readOnlyHint runs in default and plan mode", async () => {
		assert.equal((await h.tool("mcp__srv__list", {})).blocked, false);
		await h.command("mode", "plan");
		assert.equal((await h.tool("mcp__srv__list", {})).blocked, false);
		assert.equal(h.dialogs.length, 0);
		assert.equal(telemetry(h, "decide").pop()?.matcher, "readOnlyTool");
	});

	it("bg_wait (waiting on this session's own background subagents) runs without a dialog in every mode", async () => {
		for (const mode of ["default", "plan", "auto"]) {
			await h.command("mode", mode);
			assert.equal((await h.tool("bg_wait", {})).blocked, false, mode);
		}
		assert.equal(h.dialogs.length, 0);
		await h.command("mode", "plan");
	});

	it("without annotations: denied in plan mode, asks in default mode", async () => {
		const denied = await h.tool("mcp__srv__mutate", {});
		assert.equal(denied.blocked, true);
		assert.match(denied.reason ?? "", /Plan mode is active/);
		await h.command("mode", "default");
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("mcp__srv__mutate", {})).blocked, false);
		assert.equal(h.dialogs.length, 1);
	});

	it("destructiveHint overrides readOnlyHint: asks", async () => {
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("mcp__srv__drop", {})).blocked, true);
		assert.equal(h.dialogs.length, 2);
	});

	it("a tool unknown to pi is not read-only", async () => {
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("mcp__srv__unknown", {})).blocked, true);
	});
});

describe("flow 9: approval lock and the rtk rewrite", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({
			sandbox: sb,
			exec: (command, args) => {
				if (command !== "rtk") return undefined;
				if (args[0] === "--version") return { code: 0, stdout: "rtk 0.37.0\n" };
				if (args[0] === "rewrite") return { code: 0, stdout: `rtk ${args[1]}\n` };
				return undefined;
			},
		});
		await h.session();
	});

	it("the dialog shows the original command; the approved call runs the rtk form", async () => {
		h.answer(PERMISSION, /Yes, and don't ask again for `make build` this session/);
		const result = await h.tool("bash", { command: "make build" });
		assert.equal(result.blocked, false);
		assert.match(h.dialogs[0].title, /bash: make build\n/);
		assert.doesNotMatch(h.dialogs[0].title, /rtk make build/);
		assert.equal(result.input.command, "rtk make build");
		assert.deepEqual(
			h.execCalls.map((c) => c.args.slice(0, 2)),
			[["--version"], ["rewrite", "make build"]],
		);
	});

	it("another extension cannot change the approved input afterwards", async () => {
		h.answer(PERMISSION, "Yes");
		const result = await h.tool("bash", { command: "make test" });
		assert.equal(result.input.command, "rtk make test");
		assert.throws(() => {
			result.input.command = "rm -rf /";
		}, /the user approved "bash: make test"/);
		assert.throws(() => {
			Object.defineProperty(result.input, "command", { value: "x" });
		}, TypeError);
		assert.throws(() => {
			result.input.extra = true;
		}, TypeError);
		assert.equal(result.input.command, "rtk make test");
	});

	it("rule-allowed calls are neither locked nor rewritten", async () => {
		const result = await h.tool("bash", { command: "make build" }); // remembered for the session above
		assert.equal(h.dialogs.length, 2);
		assert.equal(result.input.command, "make build");
		result.input.command = "make build --other";
		assert.equal(result.input.command, "make build --other");
		const readOnly = await h.tool("bash", { command: "git status" });
		readOnly.input.command = "git status -s";
		assert.equal(readOnly.input.command, "git status -s");
	});

	it("without rtk the approved command runs as typed (but is still locked)", async () => {
		const plain = await startPi({ sandbox: sb });
		await plain.session();
		plain.answer(PERMISSION, "Yes");
		const result = await plain.tool("bash", { command: "make test" });
		assert.equal(result.input.command, "make test");
		assert.throws(() => {
			result.input.command = "x";
		}, /user approved/);
	});
});

describe("flow 10: the bash row note", () => {
	const sb = sandboxed();
	let h: Harness;
	const inner = ["$ the command", "  output"];
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("permissions", "add allow git commit *");
	});

	it("a call covered by a project rule ends with the rule", async () => {
		await h.tool("bash", { command: "git commit -m x" }, { id: "p1" });
		const lines = h.renderCall("bash", "p1", inner);
		assert.deepEqual(lines.slice(0, 2), inner, "the inner renderer's lines are untouched");
		assert.equal(lines.length, 3);
		assert.equal(lines[2], "  allowed by project rule: git commit *");
	});

	it("a session rule shows as allowed for this session", async () => {
		h.answer(PERMISSION, /Yes, and don't ask again for `make all` this session/);
		await h.tool("bash", { command: "make all" }, { id: "s1" });
		await h.tool("bash", { command: "make all" }, { id: "s2" });
		assert.equal(h.renderCall("bash", "s2", inner).at(-1), "  allowed for this session: make all *");
	});

	it("a dialog-approved call shows approved", async () => {
		h.answer(PERMISSION, "Yes");
		await h.tool("bash", { command: "cp a b" }, { id: "d1" });
		assert.equal(h.renderCall("bash", "d1", inner).at(-1), "  approved");
	});

	it("a read-only call shows no note", async () => {
		await h.tool("bash", { command: "git status" }, { id: "r1" });
		assert.deepEqual(h.renderCall("bash", "r1", inner), inner);
	});

	it("other tools are not wrapped, and session_start clears the notes", async () => {
		assert.deepEqual(h.renderCall("bash", "unknown-id", inner), inner);
		await h.session("new");
		assert.deepEqual(h.renderCall("bash", "p1", inner), inner);
	});
});

describe("flow 11: no UI", () => {
	const sb = sandboxed();
	it("an ask is blocked with the no-interactive-user reason and no dialog", async () => {
		const h = await startPi({ sandbox: sb, ui: "none" });
		await h.session();
		const result = await h.tool("bash", { command: "git commit -m x" });
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /requires user approval, but no interactive user is available/);
		assert.equal(h.dialogs.length, 0);
		assert.equal(telemetry(h, "choice").pop()?.outcome, "no-ui");

		// read-only calls and the plan tool path still work, without UI
		assert.equal((await h.tool("bash", { command: "git status" })).blocked, false);
		await h.command("plan");
		assert.equal((await h.tool("bash", { command: "npm test" })).blocked, true);
		const exit = await h.runTool("exit_plan_mode", {});
		assert.equal(exit.isError, true);
	});

	it("a rules file with unreviewed allow rules is not loaded or asked about", async () => {
		writeRules(sb, { allow: ["Bash(make build *)"] });
		const h = await startPi({ sandbox: sb, ui: "none" });
		await h.session();
		const result = await h.tool("bash", { command: "make build" });
		assert.equal(result.blocked, true);
		assert.equal(h.dialogs.length, 0);
	});
});

describe("flow 12: bell and working message", () => {
	const sb = sandboxed();
	it("the first dialog rings the bell; the working row shows and then clears the waiting message", async () => {
		delete process.env.PI_KEEPER_BELL;
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, "Yes");
		await h.tool("bash", { command: "make a" });
		assert.equal(h.bells(), 1);
		assert.deepEqual(h.workingMessages, ["Waiting for approval…", undefined]);
	});

	it("PI_KEEPER_BELL=0 silences it", async (t) => {
		t.after(() => {
			delete process.env.PI_KEEPER_BELL;
		});
		process.env.PI_KEEPER_BELL = "0";
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, "Yes");
		await h.tool("bash", { command: "make b" });
		assert.equal(h.bells(), 0);
		assert.deepEqual(h.workingMessages, ["Waiting for approval…", undefined]);
	});

	it("rpc sessions get no bell; plan approval and rules review ring with their own labels", async () => {
		const rpc = await startPi({ sandbox: sb, ui: "rpc" });
		await rpc.session();
		rpc.answer(PERMISSION, "Yes");
		await rpc.tool("bash", { command: "make c" });
		assert.equal(rpc.bells(), 0);

		writeRules(sb, { allow: ["Bash(make d *)"] });
		const h = await startPi({ sandbox: sb });
		h.answer(/Load 1 allow rule/, "Ignore for this session");
		await h.session();
		assert.equal(h.bells(), 1);
		await h.command("plan");
		await h.prompt("plan it");
		const planFile = planFileOf(h);
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, "- [ ] step\n");
		h.answer(/Plan ready/, "esc");
		await h.runTool("exit_plan_mode", {});
		assert.equal(h.bells(), 2);
		rmSync(rulesFile(sb));
	});

	it("the working message is restored even when the dialog is aborted by Esc", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, "esc");
		await h.tool("bash", { command: "make e" });
		assert.equal(h.workingMessages.at(-1), undefined);
		assert.equal(h.workingMessages.length, 2);
	});
});

describe("flow 13: mode persistence", () => {
	const sb = sandboxed();
	let h: Harness;
	const states = (): Array<{ mode: string; planFilePath?: string }> =>
		h.entries.filter((e) => e.customType === "pi-keeper").map((e) => e.data as { mode: string; planFilePath?: string });
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("a new default session writes no state entry", () => {
		assert.deepEqual(states(), []);
		assert.match(lastStatus(h), /● default/);
	});

	it("Alt+M cycles default, auto, agentic, plan and back; each change is persisted and shown", async () => {
		await h.shortcut("alt+m");
		assert.match(lastStatus(h), /^»\s+auto/);
		await h.shortcut("alt+m");
		assert.match(lastStatus(h), /^»»\s+agentic/);
		await h.shortcut("alt+m");
		assert.match(lastStatus(h), /≡ plan/);
		await h.shortcut("alt+m");
		assert.match(lastStatus(h), /● default/);
		assert.deepEqual(
			states().map((s) => s.mode),
			["auto", "agentic", "plan", "default"],
		);
		assert.ok(states()[2].planFilePath?.startsWith(join(sb.agentDir, "plans")));
		assert.deepEqual(
			notes(h).filter((m) => m.startsWith("Mode:")),
			["Mode: auto", "Mode: agentic", "Mode: plan", "Mode: default"],
		);
		assert.equal(h.sentMessages.length, 0, "an idle switch sends nothing: the next prompt carries the mode");
		await h.shortcut("ctrl+shift+m");
		assert.match(lastStatus(h), /auto/);
		await h.shortcut("alt+m");
		await h.shortcut("alt+m");
		await h.shortcut("alt+m");
		await h.command("mode", "bogus");
		assert.equal(h.notifications.at(-1)?.type, "error");
	});

	it("/mode without arguments opens a selector: a pick switches, Esc keeps the mode", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(/Current mode: ● default/, /^»\s+auto/);
		await h.command("mode", "");
		assert.match(lastStatus(h), /^»\s+auto/);
		assert.ok(notes(h).includes("Mode: auto"));
		assert.equal(h.sentMessages.length, 0, "an idle switch sends nothing: the next prompt carries the mode");
		const dialog = h.dialogs.at(-1);
		assert.equal(dialog?.kind, "custom");
		assert.equal(dialog?.options.length, 4, "default, auto, agentic and plan");
		const rows = (dialog?.title ?? "").split("\n").filter((l) => / — /.test(l));
		assert.equal(rows.length, 4);
		assert.deepEqual(
			rows.filter((l) => l.includes("(current)")),
			rows.slice(0, 1),
			"only the current mode is marked",
		);
		const descCols = rows.map((l) => l.indexOf(" — "));
		assert.ok(
			descCols.every((c) => c === descCols[0]),
			`descriptions align: ${JSON.stringify(rows)}`,
		);
		h.answer(/Current mode: » auto/, "esc");
		await h.command("mode", "");
		assert.match(lastStatus(h), /^»\s+auto/);
		assert.equal(h.sentMessages.length, 0, "Esc changed nothing");
		h.assertNoPendingAnswers();
	});

	it("without a UI /mode shows the mode and the rules summary as text", async () => {
		const h = await startPi({ sandbox: sb, ui: "none" });
		await h.session();
		await h.command("mode", "");
		const note = notes(h).at(-1) ?? "";
		assert.match(note, /Current mode: default/);
		assert.match(note, /Usage: \/mode/);
	});

	it("the mode shortcut works inside a permission dialog: the mode cycles and the dialog still answers", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, { keys: [KEY.ctrlShiftM, KEY.enter] });
		assert.equal((await h.tool("bash", { command: "npm test" })).blocked, false);
		assert.match(lastStatus(h), /auto/);
		assert.equal(h.dialogs.length, 1, "the shortcut neither closed nor reopened the dialog");
		assert.ok(notes(h).includes("Mode: auto"));
		h.assertNoPendingAnswers();
	});

	it("switching while the agent runs steers the mode message instead of waiting for the next prompt", async () => {
		h.idle = false;
		await h.command("mode", "plan");
		assert.equal(h.sentMessages.at(-1)?.options?.deliverAs, "steer");
		assert.equal(h.sentMessages.at(-1)?.message.customType, "pi-keeper-mode");
		assert.match(String(h.sentMessages.at(-1)?.message.content), /# Plan mode/);
		h.idle = true;
		await h.command("mode", "default");
		// idle again: nothing is sent until the next prompt, which then carries the block
		await h.prompt("go");
		assert.match(h.modeBlocks().at(-1) ?? "", /# Default mode/);
	});

	it("session_tree restores the mode (and plan file) of the branch", async () => {
		const plan = h.entries.filter((e) => e.customType === "pi-keeper" && (e.data as { mode: string }).mode === "plan");
		h.branch = [plan[0]];
		await h.tree();
		assert.match(lastStatus(h), /≡ plan/);
		assert.ok(h.activeTools().includes("exit_plan_mode"));
		await h.prompt("again");
		assert.ok((h.modeBlocks().at(-1) ?? "").includes(`Plan file: ${(plan[0].data as { planFilePath: string }).planFilePath}`));

		h.branch = [];
		await h.tree();
		assert.match(lastStatus(h), /● default/);
		// the tool list is the same in every mode: that is what keeps the request prefix stable
		assert.ok(h.activeTools().includes("exit_plan_mode"));
	});

	it("resuming a session restores its last state, and migrates accept-edits to auto", async () => {
		const entry = (mode: string): SessionEntry => ({
			type: "custom",
			id: "x",
			timestamp: new Date().toISOString(),
			customType: "pi-keeper",
			data: { mode },
		});
		const resumed = await startPi({ sandbox: sb, entries: [entry("plan"), entry("accept-edits")] });
		await resumed.session("resume");
		assert.match(lastStatus(resumed), /auto/);
	});

	it("the prompt carries the constant contract; the mode, scratch line and plan file arrive as a message", async () => {
		const fresh = await startPi({ sandbox: sb });
		await fresh.session();
		// pi renders the base prompt and then the sections; ours is the only one we add
		const expected = `BASE\n\n${toolsSection(fresh.activeTools())}\n\n<pi_keeper>\n${contractSection()}\n</pi_keeper>`;
		const def = (await fresh.prompt("hi")).systemPrompt;
		assert.equal(def, expected, "the system prompt is pi's plus the constant contract, nothing else");
		// the search nudge names rtk only where rtk is on PATH (CI has none)
		if (RTK_INSTALLED) assert.match(def, /rtk grep/);
		else assert.doesNotMatch(def, /rtk grep/);
		assert.ok(!def.includes(MODES.default.prompt), "the mode text is not in the prompt");
		const defBlock = fresh.modeBlocks().at(-1) ?? "";
		assert.ok(defBlock.includes(MODES.default.prompt));
		assert.match(defBlock, /Scratch dir: .*pi-keeper-/);
		assert.doesNotMatch(defBlock, /Plan file:/);

		await fresh.command("mode", "auto");
		assert.equal((await fresh.prompt("hi")).systemPrompt, expected, "a mode switch does not touch the prompt");
		const autoBlock = fresh.modeBlocks().at(-1) ?? "";
		assert.ok(autoBlock.includes(MODES.auto.prompt));
		assert.ok(!autoBlock.includes(MODES.default.prompt));

		await fresh.command("mode", "plan");
		assert.equal((await fresh.prompt("hi")).systemPrompt, expected, "nor does entering plan mode");
		const planBlock = fresh.modeBlocks().at(-1) ?? "";
		assert.ok(planBlock.includes(MODES.plan.prompt));
		assert.match(planBlock, /Plan file: .*\nThis is the ONLY project file you may edit or write\./);
		const scratch = scratchOf(fresh);
		assert.ok(existsSync(scratch), "scratch dir created");
		assert.ok(scratch.startsWith(sb.tmp));
	});
});

describe("flow 14: telemetry round trip through scripts/extract_flow.py", () => {
	const sb = sandboxed();
	const python = spawnSync("python3", ["--version"]);
	const hasPython = python.status === 0;

	it("the recorded session reads back as decide, choice, decide events in order", {
		skip: hasPython ? false : "python3 is not available",
	}, async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, "Yes");
		await h.tool("bash", { command: "git commit -m x" }, { id: "t1" });
		await h.tool("bash", { command: "git status" }, { id: "t2" });
		h.answer(PERMISSION, "No");
		await h.tool("bash", { command: "make zap" }, { id: "t3" });

		const file = h.exportSession(join(sb.root, "session.jsonl"));
		const run = spawnSync("python3", [join(PACKAGE_ROOT, "scripts", "extract_flow.py"), "--json", file], { encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
		const events = run.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Event & { _exec?: { error: boolean | null }; session: { id: string; cwd: string } });

		assert.deepEqual(
			events.map((e) => [e.phase, e.toolCallId]),
			[
				// one session entry first: model + prompt version, recorded once per session
				["session", undefined],
				["decide", "t1"],
				["choice", "t1"],
				["decide", "t2"],
				["decide", "t3"],
				["choice", "t3"],
			],
		);
		const [sessionEntry] = events;
		assert.match(String((sessionEntry as unknown as { promptVersion: string }).promptVersion), /^[0-9a-f]{12}$/);
		// the flow itself starts after it (the assertions below index from there)
		events.splice(0, 1);
		assert.equal(events[0].action, "ask");
		assert.equal(events[1].outcome, "allow-once");
		assert.equal(events[1].choice, "Yes");
		assert.equal(events[2].action, "allow");
		assert.equal(events[2].matcher, "readOnlyBash");
		assert.equal(events[4].outcome, "reject");
		// correlated with the tool calls recorded around them
		assert.equal(events[0]._exec?.error, false);
		assert.equal(events[4]._exec?.error, true);
		assert.equal(events[0].session.id, "test-session");
		assert.equal(events[0].session.cwd, sb.cwd);

		// the human summary reads the same file
		const summary = spawnSync("python3", [join(PACKAGE_ROOT, "scripts", "extract_flow.py"), file], { encoding: "utf8" });
		assert.equal(summary.status, 0, summary.stderr);
		assert.match(summary.stdout, /git commit -m x/);
	});
});

describe("flow: a failure while judging a call", () => {
	const sb = sandboxed();
	it("a throw inside decide blocks the call with a fixed message and never runs it", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		const input: Record<string, unknown> = {};
		// non-enumerable: the mock copies the input into its own records, which must not throw
		Object.defineProperty(input, "command", {
			enumerable: false,
			get() {
				throw new Error("internal-boom");
			},
		});
		const result = await h.tool("bash", input);
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /pi-keeper could not judge this call/);
		assert.doesNotMatch(result.reason ?? "", /internal-boom/);
		assert.equal(h.dialogs.length, 0);
	});
});

describe("flow: the log keeps no secret of a remembered exact command", () => {
	const sb = sandboxed();
	it("approving don't ask again for this exact command logs the command with its secret hidden", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, /^Yes, and don't ask again for this exact command/);
		const result = await h.tool("bash", { command: "python3 deploy.py --token abc123" });
		assert.equal(result.blocked, false);
		const choice = telemetry(h, "choice").pop();
		assert.ok(choice, "a choice was logged");
		assert.equal(choice.outcome, "remember-session");
		assert.match(String(choice.remembered), /^exact: python3 deploy\.py --token \*\*\*$/);
		assert.doesNotMatch(JSON.stringify(h.entries), /abc123/);
	});
});

describe("flow: a forged or unknown mode, and a restored plan file outside the plans dir", () => {
	const sb = sandboxed();
	const entry = (data: Record<string, unknown>): SessionEntry => ({
		type: "custom",
		id: "x",
		timestamp: new Date().toISOString(),
		customType: "pi-keeper",
		data,
	});

	it("/mode with an Object.prototype name reports an unknown mode; reads still run", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		for (const name of ["constructor", "toString", "__proto__"]) {
			await h.command("mode", name);
			assert.equal(h.notifications.at(-1)?.type, "error", name);
			assert.match(lastStatus(h), /● default/, name);
		}
		assert.equal((await h.tool("read", { path: join(sb.cwd, "README.md") })).blocked, false);
		assert.equal(h.dialogs.length, 0);
	});

	it("a resumed session whose last state names an Object.prototype key starts in default", async () => {
		const h = await startPi({ sandbox: sb, entries: [entry({ mode: "toString" })] });
		await h.session("resume");
		assert.match(lastStatus(h), /● default/);
		assert.equal((await h.tool("read", { path: join(sb.cwd, "README.md") })).blocked, false);
	});

	it("a resumed plan file outside the plans dir is not writable silently in plan mode", async () => {
		const outside = join(sb.tmp, "not-a-plan.md");
		const h = await startPi({ sandbox: sb, entries: [entry({ mode: "plan", planFilePath: outside })] });
		await h.session("resume");
		assert.equal((await h.tool("write", { path: outside, content: "x" })).blocked, true);
		assert.equal(existsSync(outside), false);
	});

	it("a resumed plan file under the plans dir is still writable without a dialog", async () => {
		const inside = join(sb.agentDir, "plans", "restored.md");
		const h = await startPi({ sandbox: sb, entries: [entry({ mode: "plan", planFilePath: inside })] });
		await h.session("resume");
		assert.equal((await h.tool("write", { path: inside, content: "# Plan\n" })).blocked, false);
		assert.equal(h.dialogs.length, 0);
	});
});
