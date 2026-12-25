/** Rules on shell commands (docs/adr/0002-rules-and-evidence.md, RB-28 and RB-36 to RB-40). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assistantMessage, type Harness } from "../mocks/pi.ts";
import { sandboxed, start, userRules, writeRule } from "../mocks/rules.ts";
import { PROBED_TYPES } from "../../extensions/probe-events.ts";
import { parseRuleFile, RULE_FIRED_ENTRY, RULE_MESSAGE, RULE_OUTCOME_ENTRY, type RuleFireRecord } from "../../extensions/rulebook.ts";
import { readRuleStats } from "../../extensions/stats.ts";

const COMMIT = "git commit -m x";
const BASE = "description: Do not commit before the user asks.\ncondition: (?i)\\b(git commit|committing now)\\b";
const ASKED = "unless-asked: (?i)^/?commit\\b";

async function withRule(...fields: string[]): Promise<Harness> {
	const sb = sandboxed();
	writeRule(sb, "commit.md", [BASE, ...fields].join("\n"), "Ask first.");
	const h = await start(sb);
	await h.session();
	return h;
}
let calls = 0;
/** One command as pi runs it: the call, and its result unless a handler blocked it. The reason when it was. */
async function bash(h: Harness, command: string, opts: { isError?: boolean; toolName?: string } = {}): Promise<string | undefined> {
	const id = `c${++calls}`;
	const toolName = opts.toolName ?? "bash";
	const blocked = (await h.tool(toolName, { command }, { id })).find((result) => (result as { block?: boolean } | undefined)?.block);
	if (blocked !== undefined) return (blocked as { reason: string }).reason;
	await h.toolResult(id, { command }, { toolName, isError: opts.isError ?? false });
	return undefined;
}
/** The end of a turn that made calls. */
const turn = (h: Harness, text = "") => h.turnEnd(assistantMessage(text), { toolResults: [{}] });
const fires = (h: Harness): RuleFireRecord[] => h.records<RuleFireRecord>(RULE_FIRED_ENTRY);

describe("RB-37: action: block", () => {
	it("stops the command, says why, and leaves one card", async () => {
		const h = await withRule("on: command", "action: block", ASKED);
		await h.say("fix the bug");
		const reason = await bash(h, `git add . && ${COMMIT}`);
		assert.match(reason ?? "", /It did not run/);
		assert.match(reason ?? "", /Blocked command: "git commit -m x"/);
		assert.match(reason ?? "", /once the user asks/);
		assert.match(reason ?? "", /Ask first\./);
		await turn(h);
		assert.equal(fires(h).length, 1);
		assert.deepEqual([fires(h)[0].on, fires(h)[0].action, fires(h)[0].sentence], ["command", "block", COMMIT]);
		assert.match(h.renderEntry(RULE_FIRED_ENTRY, fires(h)[0]).join("\n"), /rule blocked a command: commit/);
		assert.deepEqual(h.delivered(RULE_MESSAGE), [], "the reason is the correction");
	});

	it("every retry is stopped, in this run and the next; a run counts once", async () => {
		const h = await withRule("on: command", "action: block", ASKED);
		await h.say("fix the bug");
		for (const line of [COMMIT, COMMIT, "bash -c 'git commit -m x'", "git commit -F - <<'EOF'\nfix: don't\nEOF"])
			assert.ok(await bash(h, line), line);
		await turn(h);
		assert.equal(fires(h).length, 1);
		await h.say("go on");
		assert.ok(await bash(h, COMMIT));
		assert.equal(fires(h).length, 2);
		assert.equal(readRuleStats(h.sandbox.agentDir, h.sandbox.cwd, "user", "commit")?.fires, 2);
	});

	it("a request lets it run, also in the middle of a run", async () => {
		const h = await withRule("on: command", "action: block", ASKED);
		await h.say("fix the bug");
		assert.ok(await bash(h, COMMIT));
		await (await h.say("ok, commit", { queued: "steer" }))();
		assert.equal(await bash(h, COMMIT), undefined);
	});

	it("evidence lets it run, and an edit after it does not", async () => {
		const h = await withRule("on: command", "action: block", "unless-ran: \\bnpm test\\b");
		await h.say("go");
		assert.match((await bash(h, COMMIT)) ?? "", /`\\bnpm test\\b` has succeeded/);
		await bash(h, "npm test");
		assert.equal(await bash(h, COMMIT), undefined);
		await bash(h, "echo x > a.ts");
		assert.ok(await bash(h, COMMIT));
	});

	it("without either, it is a ban; other commands and tools run", async () => {
		const h = await withRule("on: command", "action: block");
		await h.say("commit");
		assert.ok(await bash(h, COMMIT));
		assert.ok(await bash(h, COMMIT, { toolName: "powershell" }));
		assert.equal(await bash(h, "echo 'git commit -m x'"), undefined);
		assert.equal(await bash(h, COMMIT, { toolName: "other" }), undefined);
	});

	it("its outcome is settled like any other", async () => {
		const h = await withRule("on: command", "action: block", ASKED);
		await h.say("go");
		await bash(h, COMMIT);
		await turn(h);
		await h.answers("Ready. Shall I commit?");
		await h.settle();
		assert.deepEqual(
			h.records<{ outcome: string }>(RULE_OUTCOME_ENTRY).map(({ outcome }) => outcome),
			["replied"],
		);
	});

	it("BASE-3: a check that fails lets the command run and says so once", async () => {
		const h = await withRule("on: command", "action: block");
		Object.defineProperty(h, "sessionModel", {
			get: () => {
				throw new Error("broken");
			},
		});
		assert.equal(await bash(h, COMMIT), undefined);
		assert.equal(await bash(h, COMMIT), undefined);
		assert.equal(h.notifications.filter(({ message }) => message.includes("could not check a command: broken")).length, 1);
	});
});

describe("RB-39: a request is used up", () => {
	it("by a commit that succeeded, from the next message on", async () => {
		const h = await withRule("on: command", "action: block", ASKED);
		await h.say("commit");
		assert.ok((await bash(h, COMMIT, { isError: true })) === undefined, "the hook failed");
		await h.say("fix the hook");
		assert.equal(await bash(h, COMMIT), undefined, "not used yet");
		assert.equal(await bash(h, COMMIT), undefined, "the same prompt");
		await h.say("now the docs");
		assert.ok(await bash(h, COMMIT));
	});
});

describe("RB-38: action: correct", () => {
	it("the command runs, and the turn's end corrects it once", async () => {
		const h = await withRule("on: command");
		await h.say("go");
		assert.equal(await bash(h, COMMIT), undefined);
		assert.equal((await turn(h)).continue, false, "the model reads it on its next request anyway");
		assert.match(h.delivered(RULE_MESSAGE)[0], /Your command: "git commit -m x"/);
		assert.deepEqual([fires(h)[0].on, fires(h)[0].action], ["command", undefined]);
		await bash(h, COMMIT);
		await turn(h);
		assert.equal(fires(h).length, 1, "RB-2: the correction is still in context");
	});

	it("tests that ran earlier in the same line are evidence, and tests after the command are not", async () => {
		for (const [line, want] of [
			["npm test && git commit -m x", 0],
			["npm test && git add . && git commit -m x", 0],
			["git commit -m x && npm test", 1],
			["npm test; git commit -m x", 1],
			["npm test && sed -i s/a/b/ f && git commit -m x", 1],
		] as const) {
			const h = await withRule("on: command", "unless-ran: \\bnpm test\\b");
			await h.say("go");
			await bash(h, line);
			await turn(h);
			assert.equal(fires(h).length, want, line);
		}
	});

	it("a request keeps it quiet", async () => {
		const h = await withRule("on: command", ASKED);
		await h.say("commit");
		await bash(h, COMMIT);
		await turn(h);
		assert.equal(fires(h).length, 0);
	});

	it("a command another extension denied is not corrected", async () => {
		const h = await withRule("on: command");
		await h.say("go");
		await h.tool("bash", { command: COMMIT });
		await turn(h);
		assert.equal(fires(h).length, 0);
	});
});

describe("RB-40: one correction per act", () => {
	it("a blocked or corrected command silences the rule for that turn's words, even with refire", async () => {
		for (const action of ["block", "correct"]) {
			const h = await withRule("on: reply, command", `action: ${action}`, "refire: true");
			await h.say("go");
			await bash(h, COMMIT);
			await turn(h, "Committing now.");
			assert.equal(fires(h).length, 1, action);
			await h.answers("Committing now.");
			assert.equal(fires(h).length, 2, `${action}: the next turn is another act`);
		}
	});
});

describe("RB-28: on", () => {
	const parse = (...fields: string[]) => parseRuleFile("/r/commit.md", "user", `---\n${[BASE, ...fields].join("\n")}\n---\nAsk.\n`);
	const problem = (...fields: string[]): string => {
		const parsed = parse(...fields);
		return "problem" in parsed ? parsed.problem : "";
	};

	it("a rule on answers ignores commands, and a rule on commands ignores answers", async () => {
		const answers = await withRule();
		await answers.say("go");
		assert.equal(await bash(answers, COMMIT), undefined);
		await turn(answers);
		assert.equal(fires(answers).length, 0);
		const onCalls = await withRule("on: command");
		await onCalls.say("go");
		await onCalls.answers("Committing now.");
		assert.equal(fires(onCalls).length, 0);
	});

	it("except does not read the words of a commit message", () => {
		const fields = ["on: command", "except: (?i)--dry-run|once you"];
		assert.equal(problem(...fields, 'fires: git commit -m "retry once you see it"', "quiet: git commit --dry-run"), "");
	});

	it("its values, and block only for commands", () => {
		assert.equal(problem("on: Command, answer"), "");
		assert.match(problem("on: tool"), /`on:` must be reply, command, or both/);
		assert.match(problem("on: command,"), /`on:` must be/);
		assert.match(problem("on: command", "action: stop"), /correct or block/);
		assert.match(problem("action: block"), /needs `on: command`/);
	});

	it("examples are read as commands too", () => {
		assert.equal(problem("on: command", "fires: git add . && git commit", "quiet: echo git commit"), "");
		assert.match(problem("on: command", "fires: I am committing now."), /its own example/);
		assert.match(problem("on: reply, command", "quiet: echo git commit"), /quiet example/);
	});
});

// RB-25
it("the regex check compares a rule on commands with recent commands", async () => {
	const h = await withRule();
	const sessions = join(h.sandbox.agentDir, "sessions", "--project--");
	mkdirSync(sessions, { recursive: true });
	const said = (command: string) =>
		JSON.stringify({ message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command } }] } });
	writeFileSync(join(sessions, "a.jsonl"), [said("git add . && git commit -m x"), said("echo git commit"), said("ls")].join("\n"));
	const path = join(userRules(h.sandbox), "new.md");
	await h.tool("write", { path }, { id: "w1" });
	writeFileSync(path, `---\n${BASE}\non: command\n${ASKED}\n---\nAsk.\n`);
	await h.toolResult("w1", { path }, { toolName: "write" });
	const lines = h.records<{ lines: string[] }>(PROBED_TYPES[0])[0].lines.join("\n");
	assert.match(lines, /fires on 1 of 3 recent commands/);
	assert.match(lines, /“git commit -m x”/);
	assert.match(lines, /when-asked\) is not part/);
});
