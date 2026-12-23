/**
 * End-to-end flows: plan, approval and the plan file.
 */

import { describe, before, it, after } from "node:test";
import { type Harness, startPi, planFileOf, scratchOf, KEY, restoreBell, toolsSection } from "../mocks/pi.ts";
import assert from "node:assert/strict";
import { join, dirname, basename } from "node:path";
import { MODES } from "../../extensions/modes/table.ts";
import { contractSection } from "../../extensions/prompt-blocks.ts";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { sandboxed, lastStatus, PERMISSION, telemetry } from "../mocks/flows.ts";

after(() => restoreBell());

describe("flow 4: plan, approve, execute", () => {
	const sb = sandboxed();
	let h: Harness;
	let planFile = "";
	let scratch = "";

	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
	});

	it("/plan <prompt> enters plan mode and sends the prompt", async () => {
		await h.command("plan", "fix X");
		assert.match(lastStatus(h), /plan/);
		assert.ok(h.activeTools().includes("exit_plan_mode"));
		assert.deepEqual(
			h.userMessages.map((m) => m.content),
			["fix X"],
		);
		assert.equal(h.userMessages[0].options, undefined, "idle: no deliverAs");
		// an idle switch sends nothing: the next prompt delivers the mode message, and the
		// system prompt stays exactly what pi built
		assert.equal(h.sentMessages.length, 0, "idle: nothing is sent, the next prompt carries the mode");

		const { systemPrompt } = await h.prompt("fix X");
		planFile = planFileOf(h);
		scratch = scratchOf(h);
		assert.ok(planFile.startsWith(join(sb.agentDir, "plans")), planFile);
		assert.ok(scratch.startsWith(sb.tmp), scratch);
		const block = h.modeBlocks().at(-1) ?? "";
		assert.ok(block.includes(MODES.plan.prompt));
		assert.equal(
			systemPrompt,
			`BASE\n\n${toolsSection(h.activeTools())}\n\n<pi_keeper>\n${contractSection()}\n</pi_keeper>`,
			"the prompt carries the contract only",
		);
	});

	it("entering plan mode names one plan file under the agent dir's plans folder, <project>-<date>-<time>-<rand>.md", async () => {
		// the sandbox project is named "project" (its folder), so the name starts with that
		assert.equal(dirname(planFile), join(sb.agentDir, "plans"));
		assert.match(basename(planFile), /^project-\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{1,4}\.md$/);
	});

	it("writes to the scratch dir are allowed, project edits are denied with the plan-mode reason", async () => {
		assert.equal((await h.tool("write", { path: join(scratch, "notes.md"), content: "n" })).blocked, false);
		const denied = await h.tool("edit", { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] });
		assert.equal(denied.blocked, true);
		assert.match(denied.reason ?? "", /Plan mode is active/);
		assert.equal(h.dialogs.length, 0);
	});

	it("npm test asks with session-only options", async () => {
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "npm test" })).blocked, false);
		const options = h.dialogs[0].options;
		assert.match(h.dialogs[0].title, /plan mode/);
		assert.ok(options.some((o) => /this session/.test(o)));
		assert.ok(!options.some((o) => /in this project/.test(o)));
	});

	it("exit_plan_mode with an empty plan file is an error", async () => {
		const result = await h.runTool("exit_plan_mode", {});
		assert.equal(result.isError, true);
		assert.match(result.text, /is empty/);
	});

	it("approving with the commands pre-approved executes in default mode", async () => {
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, "# Plan\n- [ ] run the tests\n- [ ] commit\n");
		h.answer(/Plan ready/, /allow `npm test`, `git commit` for this session/);
		const result = await h.runTool("exit_plan_mode", { commands: ["npm test", "rtk git commit -m x", "git push"] });
		assert.equal(result.isError, false);
		assert.equal(result.terminate, false);
		assert.match(result.text, /Plan approved by the user/);
		assert.match(result.text, /Pre-approved for this session: npm test, git commit/);
		assert.match(result.text, /## Approved plan:\n# Plan\n- \[ \] run the tests/);
		assert.match(lastStatus(h), /default/);
		const plan = telemetry(h, "plan").pop();
		assert.equal(plan?.outcome, "execute-manual-commands");
		assert.deepEqual(plan?.commands, ["npm test", "git commit"]);
		assert.equal((h.dialogs.at(-1)?.options ?? []).length, 5, "four Yes rows and the feedback field");
		h.assertNoPendingAnswers();
	});

	it("npm test and git commit run silently now, git push still asks", async () => {
		const before = h.dialogs.length;
		assert.equal((await h.tool("bash", { command: "npm test" })).blocked, false);
		assert.equal((await h.tool("bash", { command: "git commit -m done" })).blocked, false);
		assert.equal(h.dialogs.length, before);
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("bash", { command: "git push" })).blocked, true);
		assert.equal(h.dialogs.length, before + 1);
	});

	it("Keep planning with feedback stays in plan mode and gives the model another turn", async () => {
		await h.command("plan");
		h.answer(/Plan ready/, { feedback: "also add tests" });
		const result = await h.runTool("exit_plan_mode", {});
		assert.equal(result.isError, false);
		assert.equal(result.terminate, false);
		assert.match(result.text, /sent the plan back/);
		assert.match(result.text, /also add tests/);
		assert.match(result.text, /call exit_plan_mode again/);
		// both moves are named: a change is an edit, a question is answered in text
		assert.match(result.text, /If it asks for a change, edit the plan file/);
		assert.match(result.text, /answer that in text/);
		assert.doesNotMatch(result.text, /Do not answer in text/);
		assert.match(lastStatus(h), /plan/);
		const plan = telemetry(h, "plan").pop();
		assert.equal(plan?.outcome, "keep-planning");
		assert.equal(plan?.feedback, "also add tests");
	});

	it("Esc on the selector rejects: not an error, the turn ends, plan mode stays", async () => {
		h.answer(/Plan ready/, "esc");
		const result = await h.runTool("exit_plan_mode", {});
		assert.equal(result.isError, false);
		assert.equal(result.terminate, true);
		assert.match(result.text, /NOT approved/);
		assert.match(lastStatus(h), /plan/);
		assert.equal(telemetry(h, "plan").pop()?.outcome, "rejected");
	});

	it("approving for auto mode switches to auto", async () => {
		h.answer(/Plan ready/, "Yes, in auto mode");
		const result = await h.runTool("exit_plan_mode", {});
		assert.match(result.text, /Plan approved by the user/);
		assert.match(lastStatus(h), /auto/);
		assert.equal(telemetry(h, "plan").pop()?.outcome, "execute-auto");
		assert.doesNotMatch(result.text, /# Agentic mode/);
		h.assertNoPendingAnswers();
	});

	it("approving for agentic mode switches to it and hands over its instructions with the plan", async () => {
		await h.command("plan");
		// row 3, by digit: 2 stays manual approval
		h.answer(/Plan ready/, { keys: ["3", KEY.enter] });
		const result = await h.runTool("exit_plan_mode", {});
		assert.match(result.text, /^Plan approved by the user/);
		assert.match(lastStatus(h), /agentic/);
		assert.equal(telemetry(h, "plan").pop()?.outcome, "execute-agentic");
		assert.match(result.content.at(-1)?.text ?? "", /# Agentic mode[\s\S]*Caveats/);
		assert.match(
			h.renderToolResult("exit_plan_mode", { content: result.content as never, details: result.details }).lines[1],
			/Plan approved · agentic mode/,
		);
		h.assertNoPendingAnswers();
	});
});

describe("flow 4b: the plan in the transcript, feedback, editing and the mode guards", () => {
	const sb = sandboxed();
	const READY = /Plan ready/;
	const AUTO = "Yes, in auto mode";
	const MANUAL = "Yes, approving each edit";

	/** A harness in plan mode with a plan file holding `plan`. */
	async function planning(plan = "# Plan\n- [ ] run the tests\n"): Promise<{ h: Harness; planFile: string }> {
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("plan");
		await h.prompt("go");
		const planFile = planFileOf(h);
		assert.ok(planFile);
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, plan);
		return { h, planFile };
	}

	it("approving echoes the plan and its file, and the row keeps the approved snapshot", async () => {
		const { h, planFile } = await planning();
		h.answer(READY, AUTO);
		const run = await h.runTool("exit_plan_mode", {});
		assert.equal(run.isError, false);
		assert.equal(run.terminate, false);
		assert.match(
			run.text,
			/^Plan approved by the user\. Plan mode is over and its restrictions no longer apply: start executing the plan now\..*Edits and commands run without asking/s,
		);
		assert.ok(run.text.includes(`ticking each off in the plan file (${planFile})`));
		assert.match(run.text, /\n## Approved plan:\n# Plan\n- \[ \] run the tests$/);
		assert.equal(run.updates.length, 1, "the plan is shown while the selector waits");
		assert.equal((run.updates[0].details as { outcome: string }).outcome, "pending");
		assert.deepEqual(run.details, { plan: "# Plan\n- [ ] run the tests", planFile, outcome: "approved", edited: false, target: "auto" });
		const row = h.renderToolResult("exit_plan_mode", { content: [{ type: "text", text: run.text }], details: run.details }).lines;
		assert.match(row[1].trimEnd(), /^● Plan approved · auto mode$/);
		assert.ok(row.some((l) => l.includes("run the tests")));
	});

	it("ctrl+c on the selector cancels the review: not an error, the turn ends, plan mode stays", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: ["\x03"] });
		const run = await h.runTool("exit_plan_mode", {});
		assert.equal(run.isError, false);
		assert.equal(run.terminate, true);
		assert.match(run.text, /^The plan review was cut off/);
		assert.match(lastStatus(h), /plan/);
		assert.equal(telemetry(h, "plan").pop()?.outcome, "aborted");
		assert.equal((run.details as { outcome: string }).outcome, "aborted");
		assert.match(
			h.renderToolResult("exit_plan_mode", { content: run.content as never, details: run.details }).lines[1].trimEnd(),
			/^● Plan review interrupted$/,
		);
	});

	it("a huge plan is echoed capped, with a pointer to the file", async () => {
		const { h } = await planning(`# Plan\n${"- [ ] step\n".repeat(20000)}`);
		h.answer(READY, MANUAL);
		const run = await h.runTool("exit_plan_mode", {});
		assert.ok(run.text.length < 101_000 + 1000, `${run.text.length}`);
		assert.match(run.text, /\(truncated; see the plan file\)$/);
	});

	it("shift+tab approves with manual approval and sends the feedback as a second part", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: [KEY.down, KEY.down, KEY.down, ..."also tests", KEY.shiftTab] });
		const run = await h.runTool("exit_plan_mode", {});
		assert.match(run.text, /^Plan approved by the user/);
		assert.match(lastStatus(h), /default/);
		assert.deepEqual(run.content.map((c) => c.text).slice(1), ["The user's note on this plan: also tests"]);
		assert.equal(telemetry(h, "plan").pop()?.outcome, "execute-manual-feedback");
		assert.equal(telemetry(h, "plan").pop()?.feedback, "also tests");
		assert.match(
			h.renderToolResult("exit_plan_mode", { content: run.content as never, details: run.details }).lines[1].trimEnd(),
			/manual approval · \+ feedback/,
		);
	});

	it("ctrl+g edits the plan: the file is rewritten, the row re-renders and the result says edited", async () => {
		const { h, planFile } = await planning();
		h.answer(READY, { keys: [KEY.ctrlG] });
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests\n- [ ] and lint" });
		h.answer(READY, MANUAL);
		const run = await h.runTool("exit_plan_mode", {});
		h.assertNoPendingAnswers();
		assert.match(run.text, /## Approved plan \(the user edited it\):\n# Plan\n- \[ \] run the tests\n- \[ \] and lint$/);
		assert.equal(readFileSync(planFile, "utf8"), "# Plan\n- [ ] run the tests\n- [ ] and lint\n");
		assert.equal(run.updates.length, 2, "the transcript row is updated with the edited plan");
		assert.match(String((run.updates[1].details as { plan: string }).plan), /and lint/);
		assert.match(h.dialogs.filter((d) => d.kind === "custom")[1].title, /Plan updated/);
		assert.equal((run.details as { edited: boolean }).edited, true);
	});

	it("an editor round trip that changes nothing but the trailing newline is not an edit", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: [KEY.ctrlG] });
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests" });
		h.answer(READY, MANUAL);
		const run = await h.runTool("exit_plan_mode", {});
		assert.doesNotMatch(run.text, /the user edited it/);
		assert.equal(run.updates.length, 1);
		assert.doesNotMatch(h.dialogs.filter((d) => d.kind === "custom")[1].title, /Plan updated/);
	});

	it("the draft feedback and the selected row survive ctrl+g", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: [KEY.down, KEY.down, KEY.down, ..."keep this", KEY.ctrlG] });
		h.answer(/Edit plan/, "esc");
		h.answer(READY, { keys: [KEY.enter] });
		const run = await h.runTool("exit_plan_mode", {});
		h.assertNoPendingAnswers();
		assert.match(run.text, /Their note:\nkeep this\n/);
		assert.match(lastStatus(h), /plan/);
	});

	it("switching mode while the dialog is open: no approval, no mode switch", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: [KEY.ctrlG] });
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests", during: () => h.command("mode", "auto") });
		h.answer(READY, MANUAL);
		const before = h.sentMessages.length;
		const run = await h.runTool("exit_plan_mode", {});
		assert.equal(run.isError, false);
		assert.match(run.text, /The mode changed to auto while the plan was being reviewed/);
		assert.match(lastStatus(h), /auto/);
		assert.equal(h.sentMessages.slice(before).filter((m) => /default mode/.test(String(m.message.content))).length, 0);
		assert.equal(telemetry(h, "plan").length, 0);
	});

	it("the mode shortcut in the selector cycles the mode and approves nothing", async () => {
		const { h } = await planning();
		h.answer(READY, { keys: [KEY.altM] });
		const before = h.sentMessages.length;
		const run = await h.runTool("exit_plan_mode", {});
		assert.equal(run.isError, false);
		assert.match(run.text, /The mode changed to default while the plan was being reviewed/);
		assert.match(lastStatus(h), /default/);
		assert.equal(h.sentMessages.slice(before).length, 0, "the superseded result tells the model; no separate mode-change message");
		assert.equal(telemetry(h, "plan").length, 0);
		h.assertNoPendingAnswers();
	});

	it("a mode shortcut that cycles back into plan mode re-opens the review with the draft intact", async () => {
		const { h } = await planning();
		// the mode moved to agentic while the plan editor was open, so the shortcut in the re-opened selector cycles agentic -> plan
		h.answer(READY, { keys: [KEY.ctrlG] });
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests", during: () => h.command("mode", "agentic") });
		// down to the feedback field, type a draft, then the shortcut: the re-opened selector must still hold it
		h.answer(READY, { keys: [KEY.down, KEY.down, KEY.down, "d", "r", "a", "f", KEY.altM] });
		h.answer(READY, MANUAL);
		const run = await h.runTool("exit_plan_mode", {});
		h.assertNoPendingAnswers();
		assert.match(run.text, /Plan approved by the user/);
		assert.equal((run.details as { outcome: string }).outcome, "approved");
		assert.match(lastStatus(h), /default/);
		const reopened = h.dialogs.filter((d) => d.kind === "custom").at(-1)?.title ?? "";
		assert.match(reopened, /keep planning\s+draf/, "the typed draft survived the mode switch");
	});

	it("outside plan mode the tool and the tool_call guard say so", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		const run = await h.runTool("exit_plan_mode", {});
		assert.equal(run.isError, true);
		assert.match(
			run.text,
			/^Plan mode is not active, so there is nothing to exit\. This tool only ends plan mode once a plan is written\. If a plan was already approved, carry on with the work\.$/,
		);
		const guard = await h.tool("exit_plan_mode", {});
		assert.equal(guard.blocked, true);
		assert.equal(guard.reason, run.text);
	});

	it("a second /plan with a plan on disk adds the re-entry note; the first does not", async () => {
		const { h } = await planning();
		assert.doesNotMatch(h.modeBlocks().at(-1) ?? "", /already has a plan file/);
		await h.command("mode", "default");
		await h.command("plan");
		await h.prompt("go");
		const block = h.modeBlocks().at(-1) ?? "";
		assert.match(block, /This session already has a plan file with content\. Read it first/);
		assert.match(block, /Edit the plan file before every exit_plan_mode call/);
	});

	it("leaving plan mode by hand names the plan file; an empty plan file or other switches do not", async () => {
		const { h, planFile } = await planning();
		await h.command("mode", "default");
		await h.prompt("go");
		assert.ok((h.modeBlocks().at(-1) ?? "").includes(`The plan file is at ${planFile} if you need it.`));
		await h.command("mode", "auto");
		await h.prompt("go");
		assert.doesNotMatch(h.modeBlocks().at(-1) ?? "", /The plan file is at/);
		writeFileSync(planFile, "  \n");
		await h.command("mode", "plan");
		await h.command("mode", "default");
		await h.prompt("go");
		assert.doesNotMatch(h.modeBlocks().at(-1) ?? "", /The plan file is at/);
	});

	it("the exit_plan_mode description says research-only requests skip it", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		const text = h.toolDescription("exit_plan_mode");
		assert.match(text, /not for a question or explanation/);
		assert.match(text, /never ask that in text/);
		assert.match(text, /takes no plan text and reads the file/);
	});

	it("the plan-mode prompt names the exploration, question and plan-file guidance", async () => {
		const { h } = await planning();
		await h.prompt("again");
		const block = h.modeBlocks().at(-1) ?? "";
		for (const part of [
			"call `subagent` with the read-only",
			"`scout`",
			"`questionnaire`",
			"## Plain-language explanation",
			"ASD-STE100",
			"one instruction",
			"**Write the plan file**",
			"A question, explanation or review",
		]) {
			assert.ok(block.includes(part), part);
		}
	});

	it("/plan in plan mode shows the plan file and content, or says there is no plan yet", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("plan");
		await h.prompt("go");
		const planFile = planFileOf(h);
		await h.command("plan");
		assert.match(h.notifications.at(-1)?.message ?? "", /^No plan yet\. Plan file: /);
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, "# Plan\n- [ ] run the tests\n");
		await h.command("plan");
		const shown = h.notifications.at(-1)?.message ?? "";
		assert.ok(shown.startsWith(`Plan file: ${planFile}\n\n# Plan`));
		assert.ok(shown.endsWith("- [ ] run the tests"));
		assert.equal(h.modeBlocks().length, 1, "no second switch: the block is unchanged");
	});

	it("/plan outside plan mode still switches to plan mode", async () => {
		const { h } = await planning();
		await h.command("mode", "default");
		await h.command("plan");
		assert.match(h.notifications.at(-1)?.message ?? "", /^Mode: plan/);
	});

	it("/plan open edits the plan file in any mode and writes changes back", async () => {
		const { h, planFile } = await planning();
		await h.command("mode", "default");
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests\n- [ ] lint" });
		await h.command("plan", "open");
		assert.equal(readFileSync(planFile, "utf8"), "# Plan\n- [ ] run the tests\n- [ ] lint\n");
		assert.equal(h.notifications.at(-1)?.message, "Plan updated");
		// unchanged text (modulo the trailing newline) is not rewritten
		h.answer(/Edit plan/, { input: "# Plan\n- [ ] run the tests\n- [ ] lint\n\n" });
		await h.command("plan", "open");
		assert.equal(h.notifications.at(-1)?.message, "Plan updated");
		assert.equal(h.notifications.filter((n) => n.message === "Plan updated").length, 1);
		// cancelled: untouched
		h.answer(/Edit plan/, "esc");
		await h.command("plan", "open");
		assert.equal(readFileSync(planFile, "utf8"), "# Plan\n- [ ] run the tests\n- [ ] lint\n");
		assert.equal((await h.prompt("x")).systemPrompt.includes("Plan file:"), false, "still in default mode");
	});

	it("/plan open without a plan file says so and does not switch mode", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("plan", "open");
		assert.equal(h.notifications.at(-1)?.message, "No plan file in this session");
		assert.equal(h.dialogs.length, 0);
		assert.equal((await h.prompt("x")).systemPrompt.includes("Plan file:"), false);
	});

	it("the row falls back to the text when the result has no details (abort), and reuses its component", async () => {
		const { h } = await planning();
		const text = "Waiting for approval…";
		const first = h.renderToolResult("exit_plan_mode", { content: [{ type: "text", text }] });
		assert.deepEqual(first.lines.map((l) => l.trim()).filter(Boolean), [text]);
		const details = { plan: "# Plan", planFile: "/p.md", outcome: "pending", edited: false };
		const pending = h.renderToolResult("exit_plan_mode", { content: [{ type: "text", text }], details }, { isPartial: true });
		const again = h.renderToolResult(
			"exit_plan_mode",
			{ content: [{ type: "text", text }], details: { ...details, outcome: "rejected" } },
			{ lastComponent: pending.component },
		);
		assert.equal(again.component, pending.component, "the Markdown is not rebuilt on every display update");
		assert.match(again.lines[1], /Plan declined/);
	});
});

describe("flow: the plan file never asks, in any mode", () => {
	const sb = sandboxed();
	let h: Harness;
	let planFile = "";
	before(async () => {
		h = await startPi({ sandbox: sb });
		await h.session();
		await h.command("plan");
		await h.prompt("go");
		planFile = planFileOf(h);
		assert.ok(planFile.startsWith(join(sb.agentDir, "plans")), planFile);
	});

	it("the plan-file line says how to create the file, and does not change when it appears", async () => {
		assert.ok(!existsSync(planFile));
		const first = h.modeBlocks().at(-1) ?? "";
		assert.match(first, /ONLY project file you may edit or write\. If it does not exist yet, create it with the `write` tool/);
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, "# Plan\n");
		await h.prompt("go");
		// the same text, so nothing is re-sent: the block is the cached tail, not a progress note
		assert.equal(h.modeBlocks().length, 1, "writing the plan file does not change the message");
	});

	for (const mode of ["default", "auto", "plan"] as const) {
		it(`${mode}: write and edit of the plan file run without a dialog`, async () => {
			await h.command("mode", mode);
			assert.equal((await h.tool("write", { path: planFile, content: "# Plan\n- [ ] a\n" })).blocked, false);
			assert.equal((await h.tool("edit", { path: planFile, edits: [{ oldText: "- [ ] a", newText: "- [x] a" }] })).blocked, false);
			assert.equal(h.dialogs.length, 0);
		});
	}

	it("default: another file next to the plan file still asks", async () => {
		await h.command("mode", "default");
		h.answer(PERMISSION, "No");
		const before = h.dialogs.length;
		const other = join(dirname(planFile), "other.md");
		assert.equal((await h.tool("write", { path: other, content: "x" })).blocked, true);
		assert.equal(h.dialogs.length, before + 1);
	});

	it("auto: another file next to the plan file still asks", async () => {
		await h.command("mode", "auto");
		await h.prompt("again"); // a rejection ends the run: new input clears it
		h.answer(PERMISSION, "No");
		const before = h.dialogs.length;
		const other = join(dirname(planFile), "other.md");
		assert.equal((await h.tool("write", { path: other, content: "x" })).blocked, true);
		assert.equal(h.dialogs.length, before + 1);
	});
});
