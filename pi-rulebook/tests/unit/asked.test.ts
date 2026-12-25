/** Reading a request from what the user typed (docs/adr/0002-rules-and-evidence.md, RB-32 to RB-35). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ASKED_ENTRY, ASKED_TEXT_CAP, capped, mentionIn, requestStands as standsUnless, TypedText } from "../../extensions/asked.ts";
import { parseRuleFile } from "../../extensions/rulebook.ts";

const COMMIT = /(^|\b(and|then|now) )\/?commit\b(?! (messages?|history|[0-9a-f]{7}))/i;
const requestStands = (branch: Parameters<typeof standsUnless>[0], pattern: RegExp): boolean =>
	standsUnless(branch, { mode: "unless-asked", pattern }, (command) => command.startsWith("git commit"));
const PUSH = /(^|\b(and|then) )push\b/i;

describe("RB-33: one message", () => {
	const cases: Array<[string, "asked" | "refused" | undefined, RegExp?]> = [
		["Looks good, let's commit.", "asked"],
		["You can commit now", "asked"],
		["ok, you may commit", "asked"],
		["we should commit", "asked"],
		["go ahead and commit", "asked"],
		["you can not commit", "refused"],
		["let’s commit", "asked"],
		["ok commit", "asked"],
		["/commit", "asked"],
		["can you commit?", "asked"],
		["Run the tests and commit", "asked"],
		["don't forget to commit", "asked"],
		["commit without asking me", "asked"],
		["Don't commit yet.", "refused"],
		["please do not commit", "refused"],
		["I don't want you to commit", "refused"],
		["hold off on the commit", "refused"],
		["never commit without asking", "refused"],
		["fix it. don't commit. actually commit", "asked"],
		["commit. wait, don't commit", "refused"],
		["Commit, but don't push", "asked"],
		["Commit, but don't push", "refused", PUSH],
		["commit and don't push", "asked"],
		["commit and don't push", "refused", PUSH],
		["What did the last commit change?", undefined],
		["did you commit?", undefined],
		["should we commit?", undefined],
		["commit messages should be shorter", undefined],
		["commit 3f2a1bc broke it", undefined],
		["> let's commit\nwhat does this mean?", undefined],
		["```\ncommit\n```\nexplain this", undefined],
		["", undefined],
	];
	for (const [text, want, pattern = COMMIT] of cases)
		it(`${JSON.stringify(text)} for ${pattern === PUSH ? "push" : "commit"}: ${want ?? "nothing"}`, () =>
			assert.equal(mentionIn(pattern, text), want));
});

describe("RB-34: an answer to the model's offer", () => {
	const cases: Array<[string, string, "asked" | "refused" | undefined, RegExp?]> = [
		["All done. Shall I commit?", "yes", "asked"],
		["Do you want me to **commit** now?", "ok", "asked"],
		["Let me know if you want me to commit this.", "go ahead", "asked"],
		["Should I run the tests and commit?", "Yes please", "asked"],
		["Shall I commit and push?", "yes, but don't push", "asked"],
		["Shall I commit and push?", "yes, but don't push", "refused", PUSH],
		["Shall I commit?", "not yet", "refused"],
		["If you want me to commit later, just say so. Shall I fix the typo now?", "yes", undefined],
		["Shall I fix the typo now? If you want me to commit, say so.", "yes", undefined],
		["Shall I commit? Let me know if you want me to change anything.", "yes", "asked"],
		["Shall I commit? Or do you want to see the diff first?", "yes", undefined],
		["Do you want me to commit, or shall I fix the typo first?", "yes", undefined],
		["What broke it? A race. Say the word and I'll commit.", "yes", "asked"],
		["If you want me to commit later, just say so. Shall I fix the typo now?", "no", undefined],
		["Shall I commit?", "ok, what changed?", undefined],
		["Shall I run the tests?", "yes", undefined],
		["I will not commit. Shall I go on?", "yes", undefined],
		["", "yes", undefined],
	];
	for (const [answer, reply, want, pattern = COMMIT] of cases)
		it(`${JSON.stringify(reply)} after ${JSON.stringify(answer)} for ${pattern === PUSH ? "push" : "commit"}: ${want ?? "nothing"}`, () =>
			assert.equal(mentionIn(pattern, reply, answer), want));
});

describe("RB-33: the branch", () => {
	const typed = (text: unknown) => ({ type: "custom", customType: ASKED_ENTRY, data: { text } });
	const message = (role: string, text: string) => ({ type: "message", message: { role, content: [{ type: "text", text }] } });

	it("the latest word decides, over other messages and a compaction", () => {
		assert.equal(requestStands([typed("let's commit"), typed("also fix the typo"), { type: "compaction" }], COMMIT), true);
		assert.equal(requestStands([typed("let's commit"), typed("wait, don't commit")], COMMIT), false);
		assert.equal(requestStands([typed("don't commit"), typed("ok, commit")], COMMIT), true);
	});

	it("a user message without its typed text, the model's words and a damaged entry are no request", () => {
		assert.equal(requestStands([message("user", "commit"), message("assistant", "commit"), typed(7)], COMMIT), false);
	});

	// RB-39
	it("a request ends with the prompt its command succeeded in", () => {
		const ran = (command: string, ok = true) => ({ type: "custom", customType: "pi-rulebook-ran", data: { command, ok, edit: false } });
		const asked = typed("let's commit");
		assert.equal(requestStands([asked, ran("git commit -m a")], COMMIT), true, "the same prompt can commit again");
		assert.equal(requestStands([asked, ran("git commit -m a"), typed("fix the typo")], COMMIT), false);
		assert.equal(requestStands([asked, ran("git commit -m a"), typed("commit that too")], COMMIT), true);
		assert.equal(requestStands([asked, ran("git commit -m a", false), typed("fix the hook")], COMMIT), true, "it failed");
		assert.equal(requestStands([asked, ran("npm test"), typed("go on")], COMMIT), true, "another command");
		assert.equal(requestStands([ran("git commit -m a"), asked, typed("go on")], COMMIT), true, "it ran before the request");
	});

	// RB-29
	it("the deadline is for one message or command, not for the whole branch", () => {
		let timed = 0;
		const branch = [typed("commit"), typed("go on"), typed("fix the typo")];
		const run = <T>(match: () => T): T => {
			timed++;
			return match();
		};
		assert.equal(
			standsUnless(branch, { mode: "unless-asked", pattern: COMMIT }, () => false, run),
			true,
		);
		assert.equal(timed, 3);
	});

	// RB-41
	it("a message an extension sent ends a when-asked request, and no other", () => {
		const sent = { type: "custom", customType: ASKED_ENTRY, data: { typed: false } };
		const stands = (mode: "when-asked" | "unless-asked") => standsUnless([typed("commit"), sent], { mode, pattern: COMMIT }, () => false);
		assert.equal(stands("when-asked"), false);
		assert.equal(stands("unless-asked"), true);
	});

	it("a yes looks at the answer right before it", () => {
		assert.equal(requestStands([message("assistant", "Shall I commit?"), typed("yes")], COMMIT), true);
		assert.equal(
			requestStands([message("assistant", "Shall I commit?"), message("assistant", "Tests pass."), typed("yes")], COMMIT),
			false,
		);
	});
});

describe("RB-32: typed text and its delivery", () => {
	const typing = (...inputs: Array<[string, string?, string?]>): TypedText => {
		const typed = new TypedText();
		for (const [text, streamingBehavior, source = "interactive"] of inputs) typed.input({ text, source, streamingBehavior });
		return typed;
	};

	it("an idle prompt is the next message, whatever its text became", () => {
		assert.equal(typing(["/commit"]).delivered("<skill>commit and push</skill>")?.text, "/commit");
	});

	it("queued messages are matched by their text, in any order", () => {
		const typed = typing(["first", "followUp"], ["second", "steer"]);
		assert.equal(typed.delivered("second")?.text, "second");
		assert.equal(typed.delivered("first")?.text, "first");
		assert.equal(typed.delivered("first"), undefined);
	});

	it("an extension's message is not typed, even with the same words", () => {
		assert.deepEqual(typing(["commit", undefined, "extension"]).delivered("commit"), { steer: false });
		assert.deepEqual(typing(["commit", "steer", "extension"], ["other", "steer"]).delivered("commit"), { steer: true });
		const both = typing(["commit", "steer"], ["commit", "steer", "extension"]);
		assert.equal(both.delivered("commit")?.text, undefined, "the typed one counts last");
		assert.equal(both.delivered("commit")?.text, "commit");
	});

	it("messages queued during a compaction all arrive", () => {
		const typed = typing(["don't commit yet"], ["/review"], ["fix the typo"]);
		assert.equal(typed.delivered("don't commit yet")?.text, "don't commit yet");
		assert.equal(typed.delivered("<skill>review</skill>")?.text, "/review");
		assert.equal(typed.delivered("fix the typo")?.text, "fix the typo");
	});

	it("a prompt that never arrived does not stand in for the next one", () => {
		assert.equal(typing(["commit"], ["fix the typo"]).delivered("fix the typo, reworded")?.text, "fix the typo");
	});

	it("a note about an image below the text is not part of it", () => {
		assert.equal(typing(["don't commit", "steer"]).delivered("don't commit\n\n[image resized]")?.text, "don't commit");
		assert.equal(typing(["commit", "steer"]).delivered("commit messages are short"), undefined);
	});

	it("an expanded queued message counts only when it is the one candidate", () => {
		assert.equal(typing(["/commit", "steer"]).delivered("expanded")?.text, "/commit");
		assert.equal(typing(["/commit", "steer"], ["/review", "steer"]).delivered("expanded"), undefined);
	});

	it("a long text keeps both ends", () => {
		const text = capped(`commit${"x".repeat(ASKED_TEXT_CAP * 2)}push`);
		assert.ok(text.startsWith("commit") && text.endsWith("push") && text.length < ASKED_TEXT_CAP + 10);
	});
});

describe("RB-35: example messages", () => {
	const parse = (...lines: string[]) =>
		parseRuleFile("/r/commit.md", "user", `---\ndescription: d\ncondition: committing now\n${lines.join("\n")}\n---\nAsk first.\n`);
	const problem = (...lines: string[]): string => {
		const parsed = parse(...lines);
		return "problem" in parsed ? parsed.problem : "";
	};

	it("a rule that reads them right loads", () => {
		const parsed = parse("unless-asked: (?i)^commit\\b", "asked: Let's commit.", "asked: ok, commit", "not-asked: Don't commit yet.");
		assert.ok(!("problem" in parsed), JSON.stringify(parsed));
		assert.equal(parsed.examples.asked.length, 2);
	});

	it("a rule that misreads one is skipped, naming it", () => {
		assert.match(problem("unless-asked: (?i)^commit\\b", "asked: ship it"), /"ship it"/);
		assert.match(problem("unless-asked: (?i)\\bcommit\\b", "not-asked: What did the last commit change?"), /last commit/);
	});

	it("when-asked takes the same examples, and a rule has one of the two", () => {
		assert.ok(!("problem" in parse("when-asked: (?i)^commit\\b", "asked: Let's commit.")));
		assert.match(problem("when-asked: (?i)^commit\\b", "asked: ship it"), /`when-asked:` does not read/);
		assert.match(problem("when-asked: a", "unless-asked: b"), /not both/);
	});

	it("examples without unless-asked, and a regex that does not compile, are problems", () => {
		assert.match(problem("asked: commit"), /unless-asked/);
		assert.match(problem("unless-asked: ("), /does not compile/);
	});
});
