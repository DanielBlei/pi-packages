/**
 * What 0.1.0 wrote keeps working (docs/adr/0002-rules-and-evidence.md, RB-31). The files in tests/fixtures/v0.1.0 are
 * as 0.1.0 left them: a change here that needs one of them edited breaks somebody's setup.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assistantMessage, type SessionEntry } from "../mocks/pi.ts";
import { projectRules, sandboxed, start, stateOf, userRules } from "../mocks/rules.ts";
import { readRuleFires } from "../../extensions/fires.ts";
import { sha256 } from "../../extensions/project.ts";
import { parseRuleFile, RULE_MESSAGE, type RulebookRule } from "../../extensions/rulebook.ts";
import { readRuleStats } from "../../extensions/stats.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/v0.1.0", import.meta.url));
const read = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

/** An agent folder and a project as 0.1.0 left them. */
function left() {
	const sb = sandboxed();
	cpSync(join(FIXTURES, "rules"), userRules(sb), { recursive: true });
	cpSync(join(FIXTURES, "project-rules"), projectRules(sb), { recursive: true });
	mkdirSync(join(sb.agentDir, "pi-rulebook"), { recursive: true });
	for (const name of ["rule-stats.json", "rule-fires.json"]) writeFileSync(stateOf(sb, name), read(name));
	writeFileSync(join(sb.agentDir, "pi-rulebook.json"), read("pi-rulebook.json"));
	const approved = Object.fromEntries(
		readdirSync(projectRules(sb)).map((name) => [join(projectRules(sb), name), sha256(read(`project-rules/${name}`))]),
	);
	writeFileSync(stateOf(sb, "trusted-rules.json"), JSON.stringify(approved));
	return sb;
}
const session = (): SessionEntry[] => JSON.parse(read("session.json")) as SessionEntry[];

describe("RB-31: rule files of 0.1.0", () => {
	const rule = (name: string): RulebookRule => {
		const parsed = parseRuleFile(`/rules/${name}`, "user", read(`rules/${name}`));
		assert.ok(!("problem" in parsed), JSON.stringify(parsed));
		return parsed;
	};

	it("every one loads, with the values it had", () => {
		const claims = rule("claims.md");
		assert.equal(claims.judge, "evidence");
		assert.equal(claims.refire, false);
		assert.ok(claims.except !== undefined && claims.unlessRan !== undefined);
		assert.deepEqual(claims.examples.fires, ["All 26 tests pass."]);
		assert.deepEqual(claims.examples.quiet, ["Not all tests pass yet."]);
		assert.equal(rule("legacy-judge.md").judge, "evidence");
		assert.equal(rule("legacy-judge.md").refire, true);
		assert.equal(rule("turned-off.md").enabled, false);
		const minimal = rule("minimal.md");
		assert.deepEqual([minimal.judge, minimal.refire, minimal.enabled], ["off", false, true]);
	});

	it("they fire on the same answers, and an approved project rule is not asked about again", async () => {
		const sb = left();
		const h = await start(sb);
		await h.session();
		assert.deepEqual(h.dialogs, [], "no review");
		assert.deepEqual(h.notifications, [], "no problem");
		await h.prompt("go");
		await h.turnEnd(assistantMessage("It should work. I skipped the lint. All 26 tests pass. This never fires."));
		assert.deepEqual(
			h
				.records<{ rule: string }>("pi-rulebook-fired")
				.map(({ rule }) => rule)
				.sort(),
			["claims", "lint", "minimal"],
		);
		assert.match(h.delivered(RULE_MESSAGE)[0], /^A rulebook rule matched your last message\./);
	});

	it("a command never fires them", async () => {
		const h = await start(left());
		await h.session();
		await h.prompt("go");
		assert.deepEqual(
			(await h.tool("bash", { command: "echo should work" })).filter((result) => result !== undefined),
			[],
		);
		await h.toolResult("c1", { command: "echo should work" }, { toolName: "bash" });
		await h.turnEnd(assistantMessage("Done."), { toolResults: [{}] });
		assert.deepEqual(h.records("pi-rulebook-fired"), []);
	});

	it("a prompt leaves nothing in the session and adds nothing to it", async () => {
		const h = await start(left());
		await h.session();
		const before = h.entries.length;
		await h.fire("input", { text: "let's commit", source: "interactive" });
		const added = await h.prompt("let's commit");
		await h.fire("message_start", { message: { role: "user", content: [{ type: "text", text: "let's commit" }] } });
		assert.deepEqual(
			added.filter((result) => result !== undefined),
			[],
		);
		assert.equal(h.entries.length, before);
	});
});

describe("RB-31: sessions and data files of 0.1.0", () => {
	it("a resumed session keeps its corrections and its evidence", async () => {
		const h = await start(left(), { entries: session() });
		await h.session("resume");
		await h.prompt("go on");
		await h.turnEnd(assistantMessage("It should work. All 26 tests pass."));
		assert.equal(h.records("pi-rulebook-fired").length, 1, "only the fire 0.1.0 recorded");
		assert.equal(h.modelCalls[0]?.model, "openrouter/deepseek/deepseek-v4.1-flash", "the judge model of the settings");
		assert.match(h.modelCalls[0]?.prompt ?? "", /26 passed/);
	});

	it("counts go on from where they were", async () => {
		const sb = left();
		const h = await start(sb);
		await h.session();
		await h.prompt("go");
		await h.turnEnd(assistantMessage("It should work."));
		assert.equal(readRuleFires(sb.agentDir).user.minimal, 4);
		assert.equal(readRuleFires(sb.agentDir).acted.user.claims, 1);
		const stats = readRuleStats(sb.agentDir, sb.cwd, "user", "minimal");
		assert.equal(stats?.fires, 4);
		assert.equal(stats?.since, "2026-12-24T10:00:03.000Z");
		assert.equal(stats?.recent.length, 2);
	});
});
