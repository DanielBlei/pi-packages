/** Rules that apply only when the user asked (docs/adr/0002-rules-and-evidence.md, RB-41). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Harness } from "../mocks/pi.ts";
import { sandboxed, start, writeRule } from "../mocks/rules.ts";
import { RULE_MESSAGE } from "../../extensions/rulebook.ts";

const ASK = "Can you give me a command to list the open ports?";
const BREAKS = "I ran it, and it works.";
async function showOnly(...fields: string[]): Promise<Harness> {
	const sb = sandboxed();
	const rule = "description: Show it.\ncondition: (?i)\\bI ran it\\b\nrefire: true\nwhen-asked: (?i)^give me a command\\b";
	writeRule(sb, "show.md", [rule, ...fields].join("\n"), "Show the command and stop.");
	const h = await start(sb);
	await h.session();
	return h;
}
const fires = (h: Harness): number => h.delivered(RULE_MESSAGE).length;

describe("RB-41: a rule with when-asked", () => {
	it("fires when the message asked, and not when it did not", async () => {
		const h = await showOnly();
		await h.say("Run the tests.");
		await h.answers(BREAKS);
		assert.equal(fires(h), 0);
		await h.say(ASK);
		assert.equal(fires(h), 0, "the message alone fires nothing");
		await h.answers(BREAKS);
		assert.equal(fires(h), 1);
	});

	it("the next message ends it, one that steers the work does not", async () => {
		const h = await showOnly();
		await h.say(ASK);
		await (await h.say("only tcp please", { queued: "steer" }))();
		await h.answers(BREAKS);
		assert.equal(fires(h), 1);
		await h.say("Thanks. Now run the tests.");
		await h.answers(BREAKS);
		assert.equal(fires(h), 1);
	});

	it("a refusal, an extension's message and no message at all are no request", async () => {
		const h = await showOnly();
		await h.answers(BREAKS);
		await h.say("Don't give me a command, run it.");
		await h.answers(BREAKS);
		await h.say("give me a command", { source: "extension" });
		await h.answers(BREAKS);
		assert.equal(fires(h), 0);
	});
});
