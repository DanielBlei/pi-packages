/** Rules that wait for the user's request (docs/adr/0002-rules-and-evidence.md, RB-32 to RB-34). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Harness } from "../mocks/pi.ts";
import { sandboxed, start, writeRule } from "../mocks/rules.ts";
import { ASKED_ENTRY } from "../../extensions/asked.ts";
import { RULE_FIRED_ENTRY } from "../../extensions/rulebook.ts";

const ANNOUNCES = "Committing now.";
async function waiting(fields = ""): Promise<Harness> {
	const sb = sandboxed();
	const rule = "description: Do not commit before the user asks.\ncondition: (?i)\\bcommitting now\\b\nunless-asked: (?i)^/?commit\\b";
	writeRule(sb, "commit.md", `${rule}${fields}`, "Ask first.");
	const h = await start(sb);
	await h.session();
	return h;
}
const fires = (h: Harness): number => h.records(RULE_FIRED_ENTRY).length;

describe("RB-33: a rule with unless-asked", () => {
	it("fires when nobody asked", async () => {
		const h = await waiting();
		await h.say("fix the bug");
		assert.equal((await h.answers(ANNOUNCES)).continue, true);
		assert.equal(fires(h), 1);
	});

	it("stays quiet after a request, also in a later prompt, after a compaction and after a resume", async () => {
		const h = await waiting();
		await h.say("Looks good, let's commit.");
		await h.answers(ANNOUNCES);
		await h.say("and fix the typo");
		await h.answers(ANNOUNCES);
		await h.compact();
		await h.answers(ANNOUNCES);
		await h.session("resume");
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 0);
	});

	it("fires again once the request is taken back", async () => {
		const h = await waiting();
		await h.say("let's commit");
		await h.say("wait, don't commit yet");
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 1);
	});

	it("works beside unless-ran: either one keeps it quiet", async () => {
		const h = await waiting("\nunless-ran: \\bnpm test\\b");
		await h.say("go");
		await h.toolResult("c1", { command: "npm test" }, { toolName: "bash" });
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 0);
	});
});

describe("RB-34: the model's offer", () => {
	it("a yes to it is a request, and a yes to something else is not", async () => {
		const asked = await waiting();
		await asked.say("fix the bug");
		await asked.answers("Fixed. Shall I commit?");
		await asked.say("yes");
		await asked.answers(ANNOUNCES);
		assert.equal(fires(asked), 0);

		const other = await waiting();
		await other.say("fix the bug");
		await other.answers("Fixed. Shall I run the tests?");
		await other.say("yes");
		await other.answers(ANNOUNCES);
		assert.equal(fires(other), 1);
	});
});

describe("RB-32: what counts as typed", () => {
	it("a queued message counts from its delivery", async () => {
		const h = await waiting("\nrefire: true");
		await h.say("fix the bug");
		const deliver = await h.say("now commit", { queued: "followUp" });
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 1, "still in the queue");
		await deliver();
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 1, "delivered");
	});

	it("a message taken back from the queue never counts, not even for the next prompt", async () => {
		const h = await waiting();
		await h.say("fix the bug");
		await h.say("/commit", { queued: "steer" });
		await h.settle();
		await h.say("/review", { expanded: "Review the change." });
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 1);
	});

	it("/commit counts, and the text of a skill does not", async () => {
		const typed = await waiting();
		await typed.say("/commit", { expanded: "Write a message." });
		await typed.answers(ANNOUNCES);
		assert.equal(fires(typed), 0);

		const skill = await waiting();
		await skill.say("/review", { expanded: "Review it.\ncommit" });
		await skill.answers(ANNOUNCES);
		assert.equal(fires(skill), 1);
	});

	it("an extension's message does not count", async () => {
		const h = await waiting();
		await h.say("commit", { source: "extension" });
		await h.answers(ANNOUNCES);
		assert.equal(fires(h), 1);
	});

	// RB-41
	it("an extension's new work ends a when-asked request; its text is not kept", async () => {
		for (const [source, want] of [
			["extension", 0],
			[undefined, 1],
		] as const) {
			const sb = sandboxed();
			writeRule(sb, "show.md", "description: d\ncondition: (?i)\\bI ran it\\b\nwhen-asked: (?i)give me a command", "Show it.");
			const h = await start(sb);
			await h.session();
			await h.say("Give me a command for the open ports");
			await h.answers("ss -tl");
			if (source !== undefined) await h.say("run the nightly check", { source });
			await h.answers("I ran it.");
			assert.equal(fires(h), want);
			assert.equal(JSON.stringify(h.records(ASKED_ENTRY)).includes("nightly"), false);
		}
	});

	it("nothing is recorded without a rule that reads it", async () => {
		const sb = sandboxed();
		writeRule(sb, "plain.md", "description: d\ncondition: should work", "Run it.");
		const h = await start(sb);
		await h.session();
		await h.say("let's commit");
		assert.deepEqual(h.records(ASKED_ENTRY), []);
	});
});
