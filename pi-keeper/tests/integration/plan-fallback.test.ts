/** PLAN-1 to PLAN-4: a planning run that ends without `exit_plan_mode` still puts the plan to the user. */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Harness, KEY, planFileOf, restoreBell, startPi } from "../mocks/pi.ts";
import { lastStatus, PERMISSION, sandboxed } from "../mocks/flows.ts";
import { missingFromPlan, PLAN_REVIEW_ENTRY } from "../../extensions/keeper/plan-fallback.ts";

after(() => restoreBell());

const READY = /Plan ready/;
const PLAN = "# Plan\n\n- [ ] add the parser\n\n## Verification\n\nrun the tests\n";
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a planning run that ends without exit_plan_mode", () => {
	const sb = sandboxed();

	async function planning(plan = PLAN, ui?: "tui" | "rpc"): Promise<{ h: Harness; planFile: string }> {
		const h = await startPi({ sandbox: sb, ...(ui === undefined ? {} : { ui: ui as never }) });
		await h.session();
		await h.command("plan");
		await h.prompt("go");
		const planFile = planFileOf(h);
		mkdirSync(dirname(planFile), { recursive: true });
		writeFileSync(planFile, plan);
		return { h, planFile };
	}

	async function endRun(h: Harness, options: { aborted?: boolean; stopReason?: string } = {}): Promise<void> {
		await h.agentEnd(options.stopReason ?? "stop");
		await h.settle({ aborted: options.aborted });
		await wait();
	}

	const reviews = (h: Harness) => h.dialogs.filter((d) => READY.test(d.title)).length;
	const answers = (h: Harness) => h.sentMessages.filter((m) => m.message.customType === "pi-keeper-plan-answer");
	const notices = (h: Harness) => h.notifications.filter((n) => /not approved yet/.test(n.message)).map((n) => n.message);

	it("shows the plan in the transcript, asks, and approval starts the work", async () => {
		const { h } = await planning();
		h.answer(READY, "Yes, in auto mode");
		await endRun(h);
		h.assertNoPendingAnswers();
		assert.match(lastStatus(h), /auto/);
		const row = h.entries.find((e) => e.customType === PLAN_REVIEW_ENTRY);
		const drawn = h.renderEntry(PLAN_REVIEW_ENTRY, row?.data).join("\n");
		assert.match(drawn, /add the parser/);
		assert.match(drawn, /Plan approved · auto mode/);
		assert.equal(answers(h).length, 1);
		assert.match(String(answers(h)[0].message.content), /^Plan approved by the user/);
		assert.deepEqual(answers(h)[0].options, { triggerTurn: true });
	});

	it("approval into agentic mode hands over its instructions: no mode message goes out here", async () => {
		const { h } = await planning();
		h.answer(READY, "Yes, in agentic mode");
		await endRun(h);
		h.assertNoPendingAnswers();
		assert.match(lastStatus(h), /agentic/);
		assert.match(String(answers(h)[0].message.content), /^Plan approved by the user[\s\S]*# Agentic mode[\s\S]*Caveats/);
	});

	it("does nothing after the model called the tool, whatever the user decided", async () => {
		for (const decision of ["Yes, in auto mode", "esc"]) {
			const { h } = await planning();
			h.answer(READY, decision);
			await h.runTool("exit_plan_mode", {});
			await endRun(h);
			assert.equal(reviews(h), 1, decision);
			assert.equal(answers(h).length, 0);
		}
	});

	it("edits during the run open nothing; the end of the run opens one review", async () => {
		const { h, planFile } = await planning("# Plan\n");
		h.idle = false;
		for (const text of ["# Plan\n- [ ] a\n", PLAN, `${PLAN}\nmore\n`]) {
			await h.tool("write", { path: planFile, content: text });
			writeFileSync(planFile, text);
			await wait(5);
		}
		assert.equal(reviews(h), 0);
		h.idle = true;
		h.answer(READY, "esc");
		await endRun(h);
		assert.equal(reviews(h), 1);
	});

	it("Esc sends nothing and stays closed until the plan changes; ticked boxes are no change", async () => {
		const { h, planFile } = await planning();
		h.answer(READY, "esc");
		await endRun(h);
		assert.equal(answers(h).length, 0);
		await endRun(h);
		writeFileSync(planFile, `${PLAN.replace("[ ]", "[x]")}`);
		await endRun(h);
		assert.equal(reviews(h), 1);
		writeFileSync(planFile, `${PLAN}\nand the docs\n`);
		h.answer(READY, "esc");
		await endRun(h);
		assert.equal(reviews(h), 2);
	});

	it("a note goes to the model and the review reopens after its run, changed or not", async () => {
		const { h } = await planning();
		h.answer(READY, { feedback: "why a parser?" });
		await endRun(h);
		assert.match(String(answers(h)[0].message.content), /why a parser\?/);
		h.answer(READY, "esc");
		await endRun(h);
		assert.equal(reviews(h), 2);
	});

	it("an unfinished plan gives one notice that names what is missing", async () => {
		const { h } = await planning("# Plan\n- [ ] add the parser\n");
		await endRun(h);
		await endRun(h);
		assert.equal(reviews(h), 0);
		assert.equal(notices(h).length, 1);
		assert.match(notices(h)[0], /no verification section.*\/plan review/);
	});

	it("holds back after an interrupted, failed or cut-off run, and while the user types", async () => {
		const cases: Array<[RegExp, (h: Harness) => Promise<void>]> = [
			[/interrupted/, (h) => endRun(h, { aborted: true })],
			[/error/, (h) => endRun(h, { stopReason: "error" })],
			[/cut off/, (h) => endRun(h, { stopReason: "length" })],
			[
				/typing/,
				(h) => {
					h.editorText = "wait, also";
					return endRun(h);
				},
			],
			[
				/rejected/,
				async (h) => {
					h.answer(PERMISSION, "No");
					await h.tool("bash", { command: "npm test" });
					await endRun(h);
				},
			],
		];
		for (const [reason, run] of cases) {
			const { h } = await planning();
			await run(h);
			assert.equal(reviews(h), 0, String(reason));
			assert.match(notices(h)[0] ?? "", reason);
		}
	});

	it("stays silent with messages queued, outside plan mode, and with no plan", async () => {
		const queued = (await planning()).h;
		queued.pendingMessages = true;
		await endRun(queued);
		const left = (await planning()).h;
		await left.command("mode", "default");
		await endRun(left);
		const empty = (await planning("")).h;
		await endRun(empty);
		for (const h of [queued, left, empty]) assert.deepEqual([reviews(h), notices(h).length], [0, 0]);
	});

	it("waits for background subagents, then asks", async () => {
		const { h } = await planning();
		h.emit("subagent:async-started", { id: "scout-1" });
		await endRun(h);
		assert.equal(reviews(h), 0);
		h.answer(READY, "esc");
		h.emit("subagent:async-complete", { id: "scout-1", runId: "scout-1" });
		await wait(600);
		assert.equal(reviews(h), 1);
	});

	it("keys meant for the prompt approve nothing", async () => {
		for (const stray of [KEY.enter, KEY.shiftTab]) {
			const { h } = await planning();
			h.answer(READY, { keys: [stray, KEY.escape] });
			await endRun(h);
			assert.match(lastStatus(h), /plan/);
			assert.equal(answers(h).length, 0);
		}
	});

	it("a run that starts closes the review undecided; it comes back with that run's end", async () => {
		const { h } = await planning();
		h.answer(READY, "hang");
		await endRun(h);
		await h.prompt("one more thing", { source: "extension" });
		await wait();
		assert.equal(answers(h).length, 0);
		h.answer(READY, "esc");
		await endRun(h);
		assert.equal(reviews(h), 2);
	});

	it("a decision survives a resume, and a session from before the record is not asked", async () => {
		const { h } = await planning();
		h.answer(READY, "esc");
		await endRun(h);
		for (const entries of [h.entries, h.entries.filter((e) => e.customType !== "pi-keeper-plan-decision")]) {
			const resumed = await startPi({ sandbox: sb, entries: [...entries] });
			await resumed.session("resume");
			await endRun(resumed);
			assert.equal(reviews(resumed), 0);
		}
	});

	it("an executed plan is not asked about again on a return to plan mode", async () => {
		const { h, planFile } = await planning();
		h.answer(READY, "Yes, in auto mode");
		await endRun(h);
		writeFileSync(planFile, `${PLAN}\nNote: done in two commits\n`);
		await endRun(h);
		await h.command("mode", "plan");
		await endRun(h);
		assert.equal(reviews(h), 1);
	});

	it("/plan review asks for any plan, and only says so while a run is active", async () => {
		const { h } = await planning("# Plan\nrough idea\n");
		h.idle = false;
		await h.command("plan", "review");
		assert.equal(reviews(h), 0);
		h.idle = true;
		h.answer(READY, "Yes, approving each edit");
		await h.command("plan", "review");
		assert.match(lastStatus(h), /default/);
		assert.equal(answers(h).length, 1);
	});

	it("outside the TUI the dialog itself holds the plan", async () => {
		const { h } = await planning(PLAN, "rpc");
		h.answer(READY, "Yes, in auto mode");
		await endRun(h);
		assert.match(h.dialogs.at(-1)?.title ?? "", /add the parser/);
	});
});

describe("what makes a plan complete", () => {
	it("accepts the list and heading styles models use, and skips fenced code", () => {
		for (const plan of [
			"* [ ] a\n### Testing",
			"1. add the parser\n   - with a test\n## Verification",
			"1. [ ] a\n## Validation steps",
			"- [ ] a\n## How to verify",
		]) {
			assert.equal(missingFromPlan(plan), undefined, plan);
		}
		assert.match(missingFromPlan("```\n- [ ] a\n```\n## Verification") ?? "", /step/);
		assert.match(missingFromPlan("- [ ] a\n~~~\n## Verification\n~~~") ?? "", /verification/);
		assert.match(missingFromPlan("- [x] a\n- note\n## Verification") ?? "", /step/);
	});
});
