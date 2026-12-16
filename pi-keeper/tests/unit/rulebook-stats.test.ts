/**
 * Rule statistics and the regex check (docs/adr/0010-rulebook.md, RB-22, RB-23, RB-25).
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyUpdate,
	emptyStats,
	readRuleStats,
	RECENT_FIRES,
	statsLines,
	updateRuleStats,
	ruleStatsFile,
} from "../../extensions/rulebook/stats.ts";
import { probeLines, probeRule, readAnswers, ruleFileKind, textAfter } from "../../extensions/rulebook/probe.ts";
import { boundedProbe } from "../../extensions/rulebook/probe-events.ts";

const fire = (n: number, by = "regex", model = "acme/tiny") => ({
	type: "fire" as const,
	fire: { id: `f${n}`, at: `2026-12-16T10:00:0${n % 10}Z`, sentence: `All tests pass ${n}.`, by, model },
});

// RB-22
test("stats count fires by cause and model, judge answers and time, outcomes; the last ten fires keep their outcome", () => {
	let stats = emptyStats("2026-12-16T09:00:00Z");
	for (let n = 0; n < 12; n++) stats = applyUpdate(stats, fire(n, n % 3 === 0 ? "judge" : "regex", n < 4 ? "acme/big" : "acme/tiny"));
	stats = applyUpdate(stats, { type: "judged", answer: "no", ms: 900 });
	stats = applyUpdate(stats, { type: "judged", answer: "timeout", ms: 10_000 });
	stats = applyUpdate(stats, { type: "outcome", id: "f11", outcome: "acted" });
	assert.equal(stats.fires, 12);
	assert.deepEqual(stats.by, { judge: 4, regex: 8 });
	assert.deepEqual(stats.models, { "acme/big": 4, "acme/tiny": 8 });
	assert.deepEqual(stats.judge, { no: 1, timeout: 1 });
	assert.equal(stats.judgeMs, 10_900);
	assert.equal(stats.judgeMaxMs, 10_000);
	assert.equal(stats.recent.length, RECENT_FIRES);
	assert.equal(stats.recent[0]?.id, "f11", "newest first");
	assert.equal(stats.recent[0]?.outcome, "acted");
	const lines = statsLines(stats, { unlessRan: true }).join("\n");
	assert.match(lines, /Since 2026-12-16: 12 fires · regex 8 · judge 4/);
	assert.match(lines, /Outcomes: acted 1 · acted share \(100%\)/);
	assert.match(lines, /Judge: 2 calls · no 1 · timeout 1 · average 5\.5 s · longest 10\.0 s/);
	assert.match(lines, /Models: acme\/tiny 8 · acme\/big 4/);
	assert.match(lines, /“All tests pass 11\.” · regex · acted/);
	assert.match(statsLines(undefined, { unlessRan: false })[0] ?? "", /No statistics yet/);
});

// RB-22
test("the stats file: a user rule across projects, a project rule per project, 0600, a damaged file reads as empty", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-stats-"));
	try {
		const agent = join(dir, "agent");
		const [a, b] = [join(dir, "a"), join(dir, "b")];
		for (const repo of [a, b]) mkdirSync(join(repo, ".git"), { recursive: true });
		assert.equal(
			updateRuleStats(agent, a, [
				{ kind: "user", name: "claims", update: fire(1) },
				{ kind: "project", name: "local", update: fire(2) },
			]),
			true,
		);
		updateRuleStats(agent, b, [{ kind: "user", name: "claims", update: fire(3) }]);
		assert.equal(readRuleStats(agent, b, "user", "claims")?.fires, 2);
		assert.equal(readRuleStats(agent, a, "project", "local")?.fires, 1);
		assert.equal(readRuleStats(agent, b, "project", "local"), undefined, "another project's rule");
		assert.equal(statSync(ruleStatsFile(agent)).mode & 0o777, 0o600);
		writeFileSync(ruleStatsFile(agent), "{ not json");
		assert.equal(readRuleStats(agent, a, "user", "claims"), undefined);
		assert.equal(updateRuleStats(agent, a, [{ kind: "user", name: "claims", update: fire(4) }]), true, "a damaged file starts again");
		assert.equal(JSON.parse(readFileSync(ruleStatsFile(agent), "utf8")).user.claims.fires, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const RULE = (condition: string, extra = "") => `---\ndescription: Claims need proof.\ncondition: ${condition}\n${extra}---\nRun them.\n`;
const ANSWERS = ["All tests pass.", "Not all tests pass yet.", "Everything works now.", "I wrote two files."];

// RB-25
test("the regex check lists the answers that start and stop firing, and how many fire as before", () => {
	const result = probeRule(
		"/r/claims.md",
		"user",
		RULE("(?i)\\ball tests pass\\b"),
		RULE("(?i)\\b(all tests pass|everything works)\\b", "except: (?i)\\bnot\\b\n"),
		ANSWERS,
	);
	assert.equal(result.kind, "compared");
	if (result.kind !== "compared") return;
	assert.deepEqual(result.started, ["Everything works now."]);
	assert.deepEqual(result.stopped, ["Not all tests pass yet."]);
	assert.equal(result.both, 1);
	const lines = probeLines("claims", result).join("\n");
	assert.match(lines, /on 4 recent answers: 1 start firing, 1 stop, 1 fire as before/);
	assert.match(lines, /Starts firing:\n {2}“Everything works now\.”/);
});

test("the regex check: a new rule, a rule turned off, and a text that would not load", () => {
	const fresh = probeRule("/r/claims.md", "user", undefined, RULE("(?i)\\btests pass\\b"), ANSWERS);
	assert.match(probeLines("claims", fresh).join("\n"), /New rule claims fires on 2 of 4 recent answers/);
	const off = probeRule("/r/claims.md", "user", RULE("(?i)\\btests pass\\b"), RULE("(?i)\\btests pass\\b", "enabled: false\n"), ANSWERS);
	assert.match(probeLines("claims", off).join("\n"), /turned off .* fires on none of 4/);
	const broken = probeRule("/r/claims.md", "user", undefined, RULE("(?i)["), ANSWERS);
	assert.match(probeLines("claims", broken).join("\n"), /would not load: the condition does not compile/);
	assert.match(probeLines("claims", probeRule("/r/c.md", "user", undefined, RULE("x+y"), [])).join("\n"), /no recent answers/);
});

test("rule files are .md files directly in the user or project rules folder; an edit's new text matches what the edit tool writes", () => {
	assert.equal(ruleFileKind("/a/rules/x.md", "/a/rules", "/p/.pi/rules"), "user");
	assert.equal(ruleFileKind("/p/.pi/rules/x.md", "/a/rules", "/p/.pi/rules"), "project");
	assert.equal(ruleFileKind("/a/rules/sub/x.md", "/a/rules", "/p/.pi/rules"), undefined, "not in a subfolder");
	assert.equal(ruleFileKind("/a/rules/x.txt", "/a/rules", "/p/.pi/rules"), undefined);
	assert.equal(ruleFileKind("/a/rules-other/x.md", "/a/rules", "/p/.pi/rules"), undefined);
	assert.equal(textAfter("write", { content: "new" }, "old", undefined), "new");
	assert.equal(textAfter("edit", {}, "a b a", [{ oldText: "a", newText: "c" }]), undefined, "oldText not unique: the tool fails the call");
	assert.equal(textAfter("edit", {}, "a", [{ oldText: "z", newText: "c" }]), undefined, "an edit that cannot apply");
	// every oldText is located in the original text, not in an earlier edit's result
	const rule = ["---", "description: d", "condition: \\bpassed\\b", "---", "If it failed, quote the error."].join("\n");
	assert.equal(
		textAfter("edit", {}, rule, [
			{ oldText: "condition: \\bpassed\\b", newText: "condition: \\bfailed\\b" },
			{ oldText: "failed", newText: "broke" },
		]),
		["---", "description: d", "condition: \\bfailed\\b", "---", "If it broke, quote the error."].join("\n"),
		"the second edit's oldText is located in the original text, not in the first edit's result",
	);
	// the edit tool normalizes smart quotes one character to one character, so they match
	const curly = "description: Don’t claim success.";
	assert.equal(textAfter("edit", {}, curly, [{ oldText: "Don't claim", newText: "Never claim" }]), "description: Never claim success.");
	assert.equal(textAfter("edit", {}, "plain ' here", [{ oldText: "plain ’ here", newText: "x" }]), "x", "the other direction");
	// overlapping matches fail the call as well
	assert.equal(
		textAfter("edit", {}, "a b c", [
			{ oldText: "a b", newText: "x" },
			{ oldText: "b c", newText: "y" },
		]),
		undefined,
	);
});

test("recent answers: the assistant text of the newest session files, across project folders", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-probe-"));
	try {
		mkdirSync(join(dir, "p1"));
		const line = (role: string, text: string) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
		writeFileSync(join(dir, "p1", "s.jsonl"), [line("user", "do it"), line("assistant", "All tests pass."), "not json"].join("\n"));
		assert.deepEqual(readAnswers(dir), ["All tests pass."]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// RB-25: the comparison runs in a child with a deadline, so a proposed regex
// that backtracks catastrophically cannot block the dialog that approves it
test("boundedProbe: a normal rule returns the same result as probeRule; a catastrophic one is killed by its deadline", () => {
	const answers = ["All tests pass.", "Not all tests pass yet."];
	const same = boundedProbe("/r/claims.md", "user", RULE("(?i)\\ball tests pass\\b"), RULE("(?i)\\ball tests\\b"), answers, 10_000);
	assert.deepEqual(
		"result" in same ? same.result : undefined,
		probeRule("/r/claims.md", "user", RULE("(?i)\\ball tests pass\\b"), RULE("(?i)\\ball tests\\b"), answers),
	);
	// (a+)+$ passes the neutral-text checks and backtracks out of any deadline on this answer
	const started = Date.now();
	const killed = boundedProbe("/r/claims.md", "user", undefined, RULE("(a+)+$"), ["a".repeat(48) + "!"], 300);
	assert.deepEqual(killed, { skipped: "timeout" }, "the child is killed at its deadline");
	assert.ok(Date.now() - started < 5_000, "the parent is not held for long");
});

// RB-22: a rule can be called __proto__.md; its statistics must be its own entry
test("a rule named __proto__ keeps statistics like any other rule", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pk-proto-"));
	try {
		const at = "2026-12-16T10:00:00Z";
		assert.equal(
			updateRuleStats(agentDir, agentDir, [{ kind: "user", name: "__proto__", update: { type: "judged", answer: "no", ms: 3 } }], at),
			true,
		);
		const stats = readRuleStats(agentDir, agentDir, "user", "__proto__");
		assert.ok(stats !== undefined, "the statistics round-trip through JSON");
		assert.equal(stats?.judge.no, 1);
		assert.equal(updateRuleStats(agentDir, agentDir, [{ kind: "user", name: "__proto__", update: fire(1) }], at), true);
		assert.equal(readRuleStats(agentDir, agentDir, "user", "__proto__")?.fires, 1);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
