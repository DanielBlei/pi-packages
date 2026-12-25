/**
 * Changing a rule's fields from /rules (docs/adr/0002-rules-and-evidence.md, RB-16, RB-18).
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editRuleFile, setRuleField, valueProblem } from "../../extensions/edit.ts";
import { writeFileAtomic } from "../../extensions/files.ts";
import { sha256 } from "../../extensions/project.ts";
import { loadRulebook, parseRuleFile, findRuleMatches, type RulebookRule } from "../../extensions/rulebook.ts";

const RULE = [
	"---",
	"description: Claims need proof.",
	"# judge: evidence (a comment, never changed)",
	"condition: (?i)\\ball tests pass\\b",
	"unless-ran: \\bnpm test\\b",
	"fires: All tests pass.",
	"quiet: Not all tests pass.",
	"except: (?i)\\bnot\\b",
	"---",
	"Run them and quote the result.",
	"",
].join("\n");

function parsed(text: string, file = "/r/claims.md"): RulebookRule {
	const rule = parseRuleFile(file, "user", text);
	assert.ok(!("problem" in rule), JSON.stringify(rule));
	return rule;
}

// RB-18
// RB-18
test("setRuleField replaces the first line of a key, in any case, and nothing else", () => {
	const text = RULE.replace("description:", "Description:");
	const next = setRuleField(text, "description", "Claims need a test run.");
	assert.equal(next, RULE.replace("description: Claims need proof.", "description: Claims need a test run."));
	const twice = setRuleField(`${RULE.slice(0, 4)}judge: off\njudge: evidence\n${RULE.slice(4)}`, "judge", "evidence");
	assert.match(twice ?? "", /^---\njudge: evidence\njudge: evidence\n/, "the first one, which is the one that counts");
});

test("setRuleField adds a missing key before the closing --- unless it is the default; an empty intent removes the line", () => {
	assert.equal(setRuleField(RULE, "refire", "false"), RULE, "the default needs no line");
	const on = setRuleField(RULE, "refire", "true") ?? "";
	assert.match(on, /except: \(\?i\)\\bnot\\b\nrefire: true\n---\nRun them/);
	assert.equal(parsed(on).refire, true);
	const withIntent = setRuleField(RULE, "intent", "No claim without a run.") ?? "";
	assert.equal(parsed(withIntent).intent, "No claim without a run.");
	assert.equal(setRuleField(withIntent, "intent", ""), RULE, "cleared: back to the file as it was");
	assert.match(setRuleField(RULE, "judge", "evidence") ?? "", /# judge: evidence \(a comment/, "a comment is not the key");
	assert.equal(parsed(setRuleField(RULE, "judge", "evidence") ?? "").judge, "evidence");
});

test("setRuleField keeps CRLF line endings and a BOM; no frontmatter, no change", () => {
	const crlf = `﻿${RULE.replace(/\n/g, "\r\n")}`;
	const next = setRuleField(crlf, "enabled", "false") ?? "";
	assert.ok(next.startsWith("﻿---\r\n"));
	assert.doesNotMatch(next.replace(/\r\n/g, ""), /\n/, "no bare line feed was added");
	assert.match(next, /enabled: false\r\n---\r\n/);
	assert.equal(setRuleField("no frontmatter here", "enabled", "false"), undefined);
});

test("a value must be one plain line that reads back as itself", () => {
	const rule = parsed(RULE);
	assert.match(valueProblem(rule, "description", "two\nlines") ?? "", /one line/);
	assert.match(valueProblem(rule, "intent", "bell\u0007") ?? "", /one line/);
	assert.match(valueProblem(rule, "description", "") ?? "", /needs a description/);
	assert.match(valueProblem(rule, "description", " padded") ?? "", /no spaces/);
	assert.match(valueProblem({ ...rule, unlessRan: undefined }, "judge", "evidence") ?? "", /needs unless-ran/);
	assert.equal(valueProblem(rule, "judge", "evidence"), undefined);
});

function folder() {
	const dir = mkdtempSync(join(tmpdir(), "pk-rule-edit-"));
	const rules = join(dir, "rules");
	mkdirSync(rules);
	const file = join(rules, "claims.md");
	writeFileSync(file, RULE);
	return {
		dir,
		rules,
		file,
		rule: () => parsed(readFileSync(file, "utf8"), file),
		done: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("editRuleFile writes the change and keeps the file's mode", () => {
	const f = folder();
	try {
		chmodSync(f.file, 0o644);
		const result = editRuleFile(f.rule(), f.rules, "enabled", "false");
		assert.ok(result.ok, JSON.stringify(result));
		assert.equal(result.from, "true");
		assert.equal(result.rule.enabled, false);
		assert.match(readFileSync(f.file, "utf8"), /enabled: false\n---/);
		assert.equal(statSync(f.file).mode & 0o777, 0o644);
	} finally {
		f.done();
	}
});

test("editRuleFile refuses a file that changed since it was read, a symlink, a file outside its folder, and text that would not load", () => {
	const f = folder();
	try {
		const stale = f.rule();
		writeFileSync(f.file, RULE.replace("Claims need proof.", "Edited elsewhere."));
		const changed = editRuleFile(stale, f.rules, "refire", "true");
		assert.ok(!changed.ok && /changed since \/rules read it/.test(changed.problem));

		const elsewhere = join(f.dir, "target.md");
		writeFileSync(elsewhere, RULE);
		const link = join(f.rules, "link.md");
		symlinkSync(elsewhere, link);
		const linked = editRuleFile(parsed(RULE, link), f.rules, "refire", "true");
		assert.ok(!linked.ok && /link or not a plain file/.test(linked.problem));
		assert.equal(readFileSync(elsewhere, "utf8"), RULE, "the link's target is untouched");

		const outside = editRuleFile(parsed(RULE, elsewhere), f.rules, "refire", "true");
		assert.ok(!outside.ok && /not in its rules folder/.test(outside.problem));

		const quoted = editRuleFile(f.rule(), f.rules, "description", '"quoted"');
		assert.ok(!quoted.ok && /would not read back/.test(quoted.problem), "quotes are stripped on read, so it is refused");
	} finally {
		f.done();
	}
});

// RB-16
test("enabled: false keeps a rule listed but never matched, and it still shadows a project rule of the same name", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-rule-off-"));
	try {
		const user = join(dir, "agent", "pi-rulebook", "rules");
		const project = join(dir, "repo", ".pi", "rules");
		mkdirSync(user, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(join(dir, "repo", ".git"));
		writeFileSync(join(user, "claims.md"), RULE.replace("---\nRun", "enabled: FALSE\n---\nRun"));
		writeFileSync(join(project, "claims.md"), RULE);
		const book = loadRulebook({ cwd: join(dir, "repo"), agentDir: join(dir, "agent"), trustedHash: () => sha256(RULE) });
		assert.deepEqual(book.untrusted, [], "the project file is approved, so only shadowing can hide it");
		assert.deepEqual(book.rules, []);
		assert.deepEqual(
			book.disabled.map((rule) => `${rule.kind}:${rule.name}`),
			["user:claims"],
		);
		assert.deepEqual(findRuleMatches(book.rules, "All tests pass.", new Set()), []);
		const junk = parseRuleFile("/r/x.md", "user", RULE.replace("---\nRun", "enabled: maybe\n---\nRun"));
		assert.ok("problem" in junk && /enabled:` must be true or false/.test(junk.problem));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("editRuleFile refuses a rules folder reached through a link, even when the file itself is plain", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-rule-link-"));
	try {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "claims.md"), RULE);
		const project = join(dir, "repo", ".pi");
		mkdirSync(project, { recursive: true });
		symlinkSync(outside, join(project, "rules"));
		const file = join(project, "rules", "claims.md");
		const result = editRuleFile(parsed(RULE, file), join(project, "rules"), "refire", "true");
		assert.ok(!result.ok && /is a link/.test(result.problem));
		assert.equal(readFileSync(join(outside, "claims.md"), "utf8"), RULE);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("editRuleFile refuses a .pi folder that is a link; a check before the rename that fails leaves the old file and no temp file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-rule-pi-link-"));
	try {
		const outside = join(dir, "outside");
		mkdirSync(join(outside, "rules"), { recursive: true });
		writeFileSync(join(outside, "rules", "claims.md"), RULE);
		mkdirSync(join(dir, "repo"));
		symlinkSync(outside, join(dir, "repo", ".pi"));
		const rules = join(dir, "repo", ".pi", "rules");
		const result = editRuleFile(parsed(RULE, join(rules, "claims.md")), rules, "refire", "true");
		assert.ok(!result.ok && /\.pi is a link or not a folder/.test(result.problem));

		const target = join(outside, "rules", "claims.md");
		assert.throws(
			() =>
				writeFileAtomic(target, "new", 0o644, () => {
					throw new Error("the folder changed");
				}),
			/the folder changed/,
		);
		assert.equal(readFileSync(target, "utf8"), RULE);
		assert.deepEqual(readdirSync(join(outside, "rules")), ["claims.md"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// RB-18
test("on and action are set like the other fields, and never leave a block that reads no command", () => {
	const rule = parsed(RULE);
	assert.match(valueProblem(rule, "action", "block") ?? "", /set Reads to commands first/);
	assert.match(valueProblem(rule, "on", "calls") ?? "", /reply, command/);
	const reads = parsed(setRuleField(RULE, "on", "reply, command") ?? "");
	assert.deepEqual(reads.on, ["reply", "command"]);
	const blocks = parsed(setRuleField(setRuleField(RULE, "on", "command") ?? "", "action", "block") ?? "");
	assert.equal(blocks.action, "block");
	assert.match(valueProblem(blocks, "on", "reply") ?? "", /set On a match to correct first/);
	assert.equal(setRuleField(RULE, "on", "reply"), RULE, "the default needs no line");
});

// RB-41
test("the request mode changes the key and keeps the regex; a rule without one is refused", () => {
	const text = RULE.replace("fires:", "Unless-asked : (?i)^test\\b # kept\nfires:");
	const next = setRuleField(text, "request", "when-asked") ?? "";
	assert.equal(next, text.replace("Unless-asked :", "when-asked:"));
	assert.equal(parsed(next).request?.mode, "when-asked");
	assert.equal(valueProblem(parsed(next), "request", "unless-asked"), undefined);
	assert.match(valueProblem(parsed(RULE), "request", "when-asked") ?? "", /Rewrite the match/);
});
