/**
 * Tests for the rulebook: rule files, matching, the correction text and the
 * session records. Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compileCondition,
	ensureUserRuleDir,
	EXAMPLE_RULE,
	EXAMPLE_RULE_FILE,
	correctionText,
	firedFromBranch,
	firedInContext,
	findCommandMatches,
	loadRulebook,
	findRuleMatches,
	matchRules,
	ruleSentence,
	parseRuleFile,
	ruleKey,
	splitFrontmatter,
	RULE_BODY_CAP,
	RULE_FIRED_ENTRY,
	RULE_MESSAGE,
	RULE_SCAN_CAP,
	RULE_TEXT_CAP,
	type RulebookRule,
} from "../../extensions/rulebook.ts";
import { oldUserRuleDir, ruleFolders, userRuleDir } from "../../extensions/paths.ts";
import { sha256 } from "../../extensions/project.ts";

const ruleFile = (fields: string, body: string): string => `---\n${fields}\n---\n${body}\n`;

function sandbox(): { cwd: string; agentDir: string; cleanup(): void } {
	const root = mkdtempSync(join(tmpdir(), "pi-rulebook-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	return { cwd, agentDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Write a rule file and return its path. */
function writeRule(dir: string, name: string, fields: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, ruleFile(fields, body));
	return file;
}

const userDir = (agentDir: string): string => userRuleDir(agentDir);
const projectDir = (cwd: string): string => join(cwd, ".pi", "rulebook");
const hashOf = (file: string): string => sha256(readFileSync(file, "utf8"));

/** One parsed rule, asserted to parse. */
function rule(name: string, condition: string, body = "Fix it."): RulebookRule {
	const parsed = parseRuleFile(`/rules/${name}.md`, "user", ruleFile(`description: ${name} rule\ncondition: ${condition}`, body));
	assert.ok(!("problem" in parsed), `rule ${name} should parse`);
	return parsed;
}

// --- frontmatter and one file -------------------------------------------------

test("frontmatter: flat key: value, quotes stripped, the first key wins, a value may contain a colon", () => {
	const { fields, body } = splitFrontmatter(
		ruleFile(`description: "Do not say: fine"\ncondition: a:b\ncondition: second\n# a comment\nnot a pair`, "The body."),
	);
	assert.equal(fields.description, "Do not say: fine");
	assert.equal(fields.condition, "a:b");
	assert.equal(body, "The body.");
});

test("frontmatter: no frontmatter, or no closing fence, leaves the whole file as the body", () => {
	for (const text of ["Just text.", "---\ndescription: x\nA body with no closing fence."]) {
		const { fields, body } = splitFrontmatter(text);
		assert.deepEqual(fields, {});
		assert.equal(body, text.trim());
	}
});

test("a rule file becomes a rule: name from the file, description, condition, body, hash", () => {
	const parsed = parseRuleFile(
		"/rules/no-claims.md",
		"user",
		ruleFile("description: Do not claim tests pass.\ncondition: (?i)\\ball tests pass\\b", "Run them, then quote the output."),
	);
	assert.ok(!("problem" in parsed));
	assert.equal(parsed.name, "no-claims");
	assert.equal(parsed.kind, "user");
	assert.equal(parsed.description, "Do not claim tests pass.");
	assert.equal(parsed.body, "Run them, then quote the output.");
	assert.match(parsed.hash, /^[0-9a-f]{64}$/);
	assert.equal(parsed.pattern.test("All tests pass now."), true);
});

test("a file that cannot be a rule says why, and never throws", () => {
	const cases: Array<[string, RegExp]> = [
		[ruleFile("condition: x", "body"), /no `description:`/],
		[ruleFile("description: x", "body"), /no `condition:`/],
		[ruleFile("description: x\ncondition: (?i)[", "body"), /does not compile/],
		[ruleFile("description: x\ncondition: ok", "   "), /body is empty/],
	];
	for (const [text, expected] of cases) {
		const parsed = parseRuleFile("/rules/x.md", "project", text);
		assert.ok("problem" in parsed, text);
		assert.match(parsed.problem, expected);
	}
});

test("inline (?i) becomes the i flag; g is never set, so test() carries no state between calls", () => {
	const pattern = compileCondition("(?i)\\bshould work\\b");
	assert.ok(pattern !== undefined);
	assert.equal(pattern.flags, "i");
	assert.equal(pattern.test("It SHOULD WORK"), true);
	assert.equal(pattern.test("It SHOULD WORK"), true);
	assert.equal(compileCondition("(?i)(?s)a.b")?.flags, "is");
	assert.equal(compileCondition("(?gm)^x"), undefined, "g is not an accepted inline flag");
	assert.equal(compileCondition("(unclosed"), undefined);
});

// --- discovery ----------------------------------------------------------------

test("discovery: user rules load, an unreviewed project rule is reported instead of loaded, .md only", () => {
	const sb = sandbox();
	try {
		writeRule(userDir(sb.agentDir), "no-claims.md", "description: User rule.\ncondition: user", "User body.");
		writeRule(projectDir(sb.cwd), "project-style.md", "description: Project rule.\ncondition: project", "Project body.");
		writeFileSync(join(projectDir(sb.cwd), "notes.txt"), "not a rule");
		const book = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => undefined });
		assert.deepEqual(
			book.rules.map((r) => r.name),
			["no-claims"],
		);
		assert.equal(book.untrusted.length, 1);
		assert.match(book.untrusted[0].hash, /^[0-9a-f]{64}$/);
		assert.deepEqual(book.problems, []);
	} finally {
		sb.cleanup();
	}
});

// TRUST-1, TRUST-2
test("discovery: a project rule loads once its content hash was reviewed, and drops out again after an edit", () => {
	const sb = sandbox();
	try {
		const file = writeRule(projectDir(sb.cwd), "project-style.md", "description: Project rule.\ncondition: project", "Project body.");
		const reviewed = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => hashOf(file) });
		assert.deepEqual(
			reviewed.rules.map((r) => r.name),
			["project-style"],
		);
		assert.deepEqual(reviewed.untrusted, []);
		const changed = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => "a hash from before the edit" });
		assert.deepEqual(changed.rules, []);
		assert.equal(changed.untrusted.length, 1);
	} finally {
		sb.cleanup();
	}
});

test("discovery: a user rule shadows a project rule of the same name", () => {
	const sb = sandbox();
	try {
		writeRule(userDir(sb.agentDir), "no-claims.md", "description: Mine.\ncondition: mine", "Mine.");
		const file = writeRule(projectDir(sb.cwd), "no-claims.md", "description: Theirs.\ncondition: theirs", "Theirs.");
		const book = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: (f) => (f === file ? hashOf(file) : undefined) });
		assert.deepEqual(
			book.rules.map((r) => r.name),
			["no-claims"],
		);
		assert.equal(book.rules[0].description, "Mine.");
	} finally {
		sb.cleanup();
	}
});

test("discovery: a broken file is one problem line, and the rest still loads", () => {
	const sb = sandbox();
	try {
		const broken = writeRule(projectDir(sb.cwd), "broken.md", "description: x\ncondition: (?i)[", "body");
		writeRule(projectDir(sb.cwd), "fine.md", "description: Fine.\ncondition: fine", "Fine body.");
		const book = loadRulebook({
			cwd: sb.cwd,
			agentDir: sb.agentDir,
			trustedHash: (f) => (f === broken ? hashOf(broken) : hashOf(join(projectDir(sb.cwd), "fine.md"))),
		});
		assert.deepEqual(
			book.rules.map((r) => r.name),
			["fine"],
		);
		assert.equal(book.problems.length, 1);
		assert.match(book.problems[0].problem, /does not compile/);
	} finally {
		sb.cleanup();
	}
});

test("discovery: absent directories are simply empty", () => {
	const sb = sandbox();
	try {
		const book = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => undefined });
		assert.deepEqual([book.rules, book.problems, book.untrusted], [[], [], []]);
	} finally {
		sb.cleanup();
	}
});

test("userRuleDir is under the agent dir, like every other pi-rulebook file", () => {
	assert.equal(userRuleDir("/home/x/.pi/agent"), "/home/x/.pi/agent/pi-rulebook/rules");
});

// --- matching -----------------------------------------------------------------

test("matching: a rule fires on a match, once per session, and never on an already-fired rule", () => {
	const rules = [rule("no-claims", "(?i)\\ball tests pass\\b"), rule("no-assume", "(?i)\\bI assume\\b")];
	assert.deepEqual(matchRules(rules, "All tests pass.", new Set()).map(ruleKey), ["no-claims"]);
	assert.deepEqual(matchRules(rules, "i assume it works", new Set()).map(ruleKey), ["no-assume"]);
	assert.deepEqual(matchRules(rules, "All tests pass.", new Set(["no-claims"])), []);
	assert.deepEqual(matchRules(rules, "", new Set()), [], "an empty turn matches nothing");
});

test(`matching: only the last ${RULE_SCAN_CAP} characters are scanned`, () => {
	const rules = [rule("no-claims", "(?i)\\ball tests pass\\b")];
	const violationAtTheStart = `All tests pass.${"x".repeat(RULE_SCAN_CAP)}`;
	assert.deepEqual(matchRules(rules, violationAtTheStart, new Set()), [], "a huge answer is not handed to the regex");
	const violationAtTheEnd = `${"x".repeat(RULE_SCAN_CAP)} All tests pass.`;
	assert.deepEqual(matchRules(rules, violationAtTheEnd, new Set()).map(ruleKey), ["no-claims"]);
});

// --- 0.2.3 fields: except, unless-ran, intent, judge, refire, examples --------

/** A rule with extra frontmatter lines, asserted to parse. */
function ruleWith(name: string, condition: string, extra: string, body = "Fix it."): RulebookRule {
	const parsed = parseRuleFile(`/rules/${name}.md`, "user", ruleFile(`description: ${name} rule\ncondition: ${condition}\n${extra}`, body));
	assert.ok(!("problem" in parsed), `rule ${name} should parse: ${"problem" in parsed ? parsed.problem : ""}`);
	return parsed;
}

const CLAIM =
	"(?i)\\b(all|every|full|whole)\\b[^.\\n]{0,40}\\b(tests?|suite|checks?)\\b[^.\\n]{0,30}\\b(pass\\w*|green)\\b|\\b(everything works|all good|no regressions)\\b";
const NEGATION = "(?i)\\b(not|never|yet|didn't|did not)\\b";

// RB-10
test("frontmatter: fires and quiet repeat into lists; other keys keep the first value", () => {
	const { fields, lists } = splitFrontmatter(
		ruleFile("description: x\nfires: one\nfires: two\nquiet: three\ncondition: a\ncondition: b", "body"),
	);
	assert.deepEqual(lists.fires, ["one", "two"]);
	assert.deepEqual(lists.quiet, ["three"]);
	assert.equal(fields.condition, "a");
});

// RB-7, RB-13, RB-16
test("the new fields parse: intent, except, unless-ran, judge, refire, examples; the defaults are off", () => {
	const plain = rule("plain", "x");
	assert.equal(plain.judge, "off");
	assert.equal(plain.refire, false);
	assert.equal(plain.except, undefined);
	assert.equal(plain.unlessRan, undefined);
	const full = ruleWith(
		"full",
		CLAIM,
		`intent: Claims need proof.\nexcept: ${NEGATION}\nunless-ran: \\bnpm test\\b\njudge: evidence\nrefire: true\nfires: All 26 tests pass.\nquiet: Not all tests pass yet.`,
	);
	assert.equal(full.intent, "Claims need proof.");
	assert.equal(full.judge, "evidence");
	assert.equal(full.refire, true);
	assert.equal(full.except?.test("not"), true);
	assert.equal(full.unlessRan?.test("npm test"), true);
	assert.deepEqual(full.examples, { fires: ["All 26 tests pass."], quiet: ["Not all tests pass yet."], asked: [], notAsked: [] });
});

// RB-7, RB-8a: a judge needs no intent (it reads the description), and pre-release values load
// RB-8a
test("judge: evidence needs no intent; act and both read as evidence, fire as off", () => {
	assert.equal(ruleWith("bare", "x", "judge: evidence").judge, "evidence");
	assert.equal(ruleWith("act", "x", "judge: act").judge, "evidence");
	assert.equal(ruleWith("both", "x", "judge: Both").judge, "evidence");
	assert.equal(ruleWith("fire", "x", "judge: fire").judge, "off");
});

test("a bad new field is a problem that names it", () => {
	const cases: Array<[string, RegExp]> = [
		["except: (", /`except:` does not compile/],
		["unless-ran: [", /`unless-ran:` does not compile/],
		["judge: sometimes", /`judge:` must be off or evidence/],
		["refire: yes", /`refire:` must be true or false/],
		["fires: nothing like it", /does not fire on its own example: "nothing like it"/], // RB-10
		["quiet: All tests pass.", /fires on its own quiet example: "All tests pass\."/], // RB-10
	];
	for (const [extra, problem] of cases) {
		const parsed = parseRuleFile(
			"/rules/bad.md",
			"user",
			ruleFile(`description: x\ncondition: (?i)\\ball tests pass\\b\n${extra}`, "body"),
		);
		assert.ok("problem" in parsed, extra);
		assert.match(parsed.problem, problem, extra);
	}
});

// RB-1, RB-11
// RB-1
test("except is tested on the matched sentence only, and the match reports its sentence", () => {
	const claims = ruleWith("claims", CLAIM, `except: ${NEGATION}`);
	assert.equal(ruleSentence(claims, "Not all tests pass yet."), undefined);
	assert.equal(ruleSentence(claims, "All 26 tests pass. I did not touch the docs."), "All 26 tests pass.");
	assert.equal(ruleSentence(claims, "Done.\nEverything works now!\nNext: docs."), "Everything works now!");
	assert.equal(
		ruleSentence(claims, "The full suite is not green yet. All checks pass now."),
		"All checks pass now.",
		"a later match in another sentence still fires when the first sentence is excused",
	);
	const [match] = findRuleMatches([claims], "Renamed foo. All 26 tests pass.", new Set());
	assert.equal(match?.sentence, "All 26 tests pass.");
});

// RB-1
test("existing conditions fire exactly as before: anchors, flags and patterns across lines", () => {
	const multi = rule("multi", "(?m)^line two");
	assert.equal(matchRules([multi], "first\nline two", new Set()).length, 1);
	const across = rule("across", "(?s)first.*two");
	assert.equal(matchRules([across], "first. line two", new Set()).length, 1, "a match across sentences still fires");
	assert.equal(findRuleMatches([across], "first. line two", new Set())[0]?.sentence, "first. line two");
});

test("the matched sentence is capped where it is quoted", () => {
	const long = rule("long", "(?i)\\bpass\\b");
	const sentence = ruleSentence(long, `${"word ".repeat(200)}pass.`);
	assert.ok(sentence !== undefined && sentence.length > 300);
	const text = correctionText([{ rule: long, sentence }]);
	assert.match(text, /Your sentence: ".{1,300}…"/);
});

test("the same file content is parsed once: a second load reuses the rule", () => {
	const sb = sandbox();
	try {
		writeRule(userDir(sb.agentDir), "no-claims.md", "description: x\ncondition: (?i)\\ball tests pass\\b\nfires: All tests pass.", "body");
		const first = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => undefined });
		const second = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => undefined });
		assert.equal(first.rules[0], second.rules[0]);
	} finally {
		sb.cleanup();
	}
});

// --- the correction -----------------------------------------------------------

// RB-11
// RB-11
test("the correction quotes the sentence that matched", () => {
	const text = correctionText([{ rule: rule("no-claims", "x", "Quote the output."), sentence: "All 26 tests pass." }]);
	assert.match(text, /Your sentence: "All 26 tests pass\."/);
});

test("the correction names the rule, its description and its body, and says what to do next", () => {
	const text = correctionText([rule("no-claims", "x", "Run the tests, then quote the output.")]);
	assert.match(text, /rulebook rule matched your last message/);
	assert.match(text, /warning, not a block/);
	assert.match(text, /correct it now\s+in your next message/);
	assert.match(text, /## Rule: no-claims/);
	assert.match(text, /no-claims rule/);
	assert.match(text, /Run the tests, then quote the output\./);
});

test("the header appears once, however many rules fired", () => {
	const text = correctionText([rule("one", "x", "First body."), rule("two", "y", "Second body."), rule("three", "z", "Third body.")]);
	assert.equal(text.match(/rulebook rule matched your last message/g)?.length, 1, "one preamble, not one per rule");
	assert.equal(text.match(/warning, not a block/g)?.length, 1);
	for (const name of ["one", "two", "three"]) assert.match(text, new RegExp(`## Rule: ${name}`));
});

test("a body is capped per rule, so the next rule keeps its instruction", () => {
	const text = correctionText([rule("long", "x", "y".repeat(RULE_BODY_CAP * 2)), rule("short", "x", "Keep this body.")]);
	assert.match(text, /…\(rule text truncated\)/);
	assert.match(text, /## Rule: short/);
	assert.match(text, /Keep this body\./);
	assert.ok(text.length < RULE_TEXT_CAP, `${text.length} chars, well under the whole-message cap`);
});

test("many rules stay under the whole-message cap and say where the rest is", () => {
	const many = Array.from({ length: 20 }, (_, i) => rule(`r${i}`, "x", "body ".repeat(100)));
	const text = correctionText(many);
	assert.ok(text.length <= RULE_TEXT_CAP + 80, `${text.length} chars`);
	assert.match(text, /20 rules fired; the rest is in \/rules <name>/);
});

// --- session records ----------------------------------------------------------

test("fired rules are read back from the session entries: the branch is the truth, bad payloads are ignored", () => {
	const branch = [
		{ type: "custom", customType: RULE_FIRED_ENTRY, data: { rule: "no-claims", kind: "user", at: "2024-01-01" } },
		{ type: "custom_message", customType: "pi-rulebook-correction", content: "x" },
		{ type: "custom", customType: RULE_FIRED_ENTRY, data: { rule: "no-assume" } },
		{ type: "custom", customType: RULE_FIRED_ENTRY, data: { rule: 7 } },
		{ type: "custom", customType: "something-else", data: { rule: "not-ours" } },
	];
	assert.deepEqual([...firedFromBranch(branch)].sort(), ["no-assume", "no-claims"]);
	assert.deepEqual([...firedFromBranch([])], []);
});

// RB-2: a rule is armed again once compaction dropped its correction from the context
// RB-2
test("firedInContext: a correction before the latest compaction no longer counts, one in the kept tail does", () => {
	const fire = (id: string, rule: string) => [
		{ id, type: "custom_message", customType: RULE_MESSAGE, content: "x", details: { rules: [rule] } },
		{ id: `${id}r`, type: "custom", customType: RULE_FIRED_ENTRY, data: { rule } },
	];
	const dropped = [...fire("a", "no-claims"), { id: "c1", type: "compaction", firstKeptEntryId: null }];
	assert.deepEqual([...firedInContext(dropped)], [], "nothing kept: the rule is armed again");
	assert.deepEqual([...firedFromBranch(dropped)], ["no-claims"], "it still fired this session");

	const kept = [{ id: "u1", type: "message" }, ...fire("b", "no-claims"), { id: "c2", type: "compaction", firstKeptEntryId: "b" }];
	assert.deepEqual([...firedInContext(kept)], ["no-claims"], "kept tail: the correction is still in context");

	const after = [...fire("a", "no-claims"), { id: "c1", type: "compaction", firstKeptEntryId: null }, ...fire("d", "no-assume")];
	assert.deepEqual([...firedInContext(after)], ["no-assume"]);

	const unknownKept = [...fire("a", "no-claims"), { id: "c1", type: "compaction", firstKeptEntryId: "not-on-branch" }];
	assert.deepEqual([...firedInContext(unknownKept)], [], "a kept id not on the branch keeps only what follows the compaction");

	assert.deepEqual([...firedInContext(fire("a", "no-claims"))], ["no-claims"], "no compaction: everything is in context");
});

test("a rule body with $&, $1 and $` reaches the correction text literally", () => {
	const text = correctionText([rule("dollars", "zzz", "Write `$&` and `$1` as-is, not $`.")]);
	assert.ok(text.includes("Write `$&` and `$1` as-is, not $`."), text);
});

test("ensureUserRuleDir creates the folder with one example that parses, and leaves existing rules alone", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-rulebook-rules-"));
	try {
		const dir = ensureUserRuleDir(agentDir);
		assert.equal(dir, userRuleDir(agentDir));
		const book = loadRulebook({ cwd: agentDir, agentDir, trustedHash: () => undefined });
		assert.deepEqual(book.problems, []);
		assert.deepEqual(book.rules, []);
		assert.equal(book.disabled[0]?.file.endsWith(EXAMPLE_RULE_FILE), true);
		assert.equal(matchRules(book.rules, "This should work now. All tests pass. EXAMPLE rule.", new Set()).length, 0, "the example is off");
		rmSync(join(dir, EXAMPLE_RULE_FILE));
		writeFileSync(join(dir, "mine.md"), "---\ndescription: d\ncondition: x\n---\nbody");
		ensureUserRuleDir(agentDir);
		assert.equal(loadRulebook({ cwd: agentDir, agentDir, trustedHash: () => undefined }).rules.length, 1);
		// offered once: with no rule left, it does not come back
		rmSync(join(dir, "mine.md"));
		ensureUserRuleDir(agentDir);
		assert.equal(existsSync(join(dir, EXAMPLE_RULE_FILE)), false);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("ensureUserRuleDir retrofits an existing folder that has no rule file, and leaves one that has rules", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-rulebook-rules-"));
	try {
		const dir = userRuleDir(agentDir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "old.yaml"), "not a rule file");
		ensureUserRuleDir(agentDir);
		assert.equal(existsSync(join(dir, EXAMPLE_RULE_FILE)), true, "an old install with only a yaml file gets the example");
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
	const withRules = mkdtempSync(join(tmpdir(), "pi-rulebook-rules-"));
	try {
		const dir = userRuleDir(withRules);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "mine.md"), "---\ndescription: d\ncondition: x\n---\nbody");
		ensureUserRuleDir(withRules);
		assert.equal(existsSync(join(dir, EXAMPLE_RULE_FILE)), false, "an install with its own rules is not touched");
	} finally {
		rmSync(withRules, { recursive: true, force: true });
	}
});

test("a file with literal \\n and no frontmatter line says so", () => {
	const parsed = parseRuleFile("/r/a.md", "user", "description: d\\ncondition: x\\n---\\nbody");
	assert.ok("problem" in parsed);
	assert.match(parsed.problem, /no frontmatter: .*literal \\n/);
});

test("a condition that matches ordinary text is refused (an optional group matches everywhere)", () => {
	const parsed = parseRuleFile("/r/a.md", "user", "---\ndescription: d\ncondition: (?i)\\b(let commit now)*\\b\n---\nbody");
	assert.ok("problem" in parsed);
	assert.match(parsed.problem, /would fire on every answer/);
	assert.ok(!("problem" in parseRuleFile("/r/b.md", "user", "---\ndescription: d\ncondition: (?i)\\bshould work\\b\n---\nbody")));
});

test("an inline (?m) sets the m flag: ^ matches the start of a later line, and does without it", () => {
	const multi = rule("line-start", "(?m)^line");
	assert.equal(multi.pattern.flags, "m");
	assert.equal(matchRules([multi], "first\nline two", new Set()).length, 1, "^ at the start of line 2");
	const single = rule("line-start-plain", "^line");
	assert.equal(single.pattern.flags, "");
	assert.equal(matchRules([single], "first\nline two", new Set()).length, 0, "without (?m), ^ is the start of the text only");
});

test("the seeded example rule never fires on an ordinary answer", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-rulebook-rules-"));
	try {
		ensureUserRuleDir(agentDir);
		const book = loadRulebook({ cwd: agentDir, agentDir, trustedHash: () => undefined });
		const example = book.disabled.find((r) => r.file.endsWith(EXAMPLE_RULE_FILE));
		assert.ok(example !== undefined, "the example parses as a rule");
		const answers = [
			"",
			"Done. All tests pass.",
			"I read the module and changed the parser so that it handles nested groups. The new code keeps the old behaviour for flat input, and the cases for unbalanced brackets now report a line number. ".repeat(
				20,
			),
			"Here is the change:\n\n```ts\nexport const example = (x: number): number => x * 2;\n```\n",
		];
		for (const answer of answers) {
			assert.equal(example.pattern.test(answer), false, `the example's condition does not match ${JSON.stringify(answer.slice(0, 40))}`);
			assert.equal(matchRules(book.rules, answer, new Set()).length, 0);
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

// RB-28
test("on: reply is the default, and answer still means it", () => {
	const parse = (on: string) => parseRuleFile("/rules/x.md", "user", ruleFile(`description: x\ncondition: bad claim${on}`, "Fix it."));
	for (const on of ["", "\non: answer", "\non: Answer", "\non: reply"]) assert.ok(!("problem" in parse(on)), on);
	for (const on of ["\non: input", "\non:"]) {
		const parsed = parse(on);
		assert.ok("problem" in parsed, on);
		assert.match(parsed.problem, /`on:` must be reply/);
	}
});

// FILE-2, FILE-3
test("rules load from four folders, and the first of one name wins", () => {
	const sb = sandbox();
	try {
		const folders = ruleFolders(sb.cwd, sb.agentDir);
		assert.deepEqual(
			folders.map(({ dir, kind }) => [dir, kind]),
			[
				[join(sb.agentDir, "pi-rulebook", "rules"), "user"],
				[join(sb.agentDir, "pi-keeper", "rules"), "user"],
				[join(sb.cwd, ".pi", "rulebook"), "project"],
				[join(sb.cwd, ".pi", "rules"), "project"],
			],
		);
		for (const [i, { dir }] of folders.entries()) {
			writeRule(dir, "same.md", `description: from folder ${i}\ncondition: same${i}`, "Body.");
			writeRule(dir, `only-${i}.md`, `description: x\ncondition: only${i}`, "Body.");
		}
		const names = () => {
			const book = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: hashOf });
			assert.deepEqual(book.problems, []);
			return book.rules;
		};
		for (const [i, { dir }] of folders.entries()) {
			assert.equal(names().find((r) => r.name === "same")?.description, `from folder ${i}`);
			assert.equal(names().filter((r) => r.name.startsWith("only-")).length, 4);
			rmSync(join(dir, "same.md"));
		}
		const unreviewed = loadRulebook({ cwd: sb.cwd, agentDir: sb.agentDir, trustedHash: () => undefined });
		assert.equal(unreviewed.untrusted.length, 2, "both project folders need the review");
	} finally {
		sb.cleanup();
	}
});

test("the example is not offered again to a user who had pi-keeper's", () => {
	for (const file of [".example-seeded", "mine.md"]) {
		const sb = sandbox();
		try {
			mkdirSync(oldUserRuleDir(sb.agentDir), { recursive: true });
			writeFileSync(join(oldUserRuleDir(sb.agentDir), file), "x");
			assert.equal(existsSync(join(ensureUserRuleDir(sb.agentDir), EXAMPLE_RULE_FILE)), false, file);
		} finally {
			sb.cleanup();
		}
	}
});

// FILE-6
test("the entries pi-keeper wrote still count as fired and as in context", () => {
	const branch = [
		{ type: "custom_message", customType: "pi-keeper-rule", details: { rules: ["a"] } },
		{ type: "custom", customType: "pi-keeper-rule-fired", data: { rule: "b" } },
		{ type: "custom_message", customType: RULE_MESSAGE, details: { rules: ["c"] } },
		{ type: "custom", customType: RULE_FIRED_ENTRY, data: { rule: "d" } },
	];
	assert.deepEqual([...firedInContext(branch)].sort(), ["a", "b", "c", "d"]);
	assert.deepEqual([...firedFromBranch(branch)].sort(), ["b", "d"]);
});

test("the example shows every field, and works once it is switched on", () => {
	const known = [
		"description",
		"intent",
		"condition",
		"except",
		"on",
		"action",
		"unless-ran",
		"unless-asked",
		"when-asked",
		"judge",
		"refire",
		"enabled",
	];
	for (const field of [...known, "fires", "quiet", "asked", "not-asked"])
		assert.match(EXAMPLE_RULE, new RegExp(`^(# )?${field}: `, "m"), field);
	const on = parseRuleFile("/r/x.md", "user", EXAMPLE_RULE.replace("enabled: false", "enabled: true"));
	assert.ok(!("problem" in on), JSON.stringify(on));
	assert.equal(on.enabled, true);
	assert.doesNotMatch(on.body, /example/i, "the body is only the correction");
	const proof = parseRuleFile(
		"/r/x.md",
		"user",
		EXAMPLE_RULE.replace("# unless-ran:", "unless-ran:").replace("judge: off", "judge: evidence"),
	);
	assert.ok(!("problem" in proof), JSON.stringify(proof));
});

// RB-38
test("a command that ran is corrected in words about the command, next to a sentence in its own", () => {
	const parsed = parseRuleFile("/r/a.md", "user", ruleFile("description: d\ncondition: x+y", "Do it."));
	assert.ok(!("problem" in parsed));
	const command = correctionText([{ rule: parsed, sentence: "sed -i x", on: "command" }]);
	assert.match(command, /matched a command you ran/);
	assert.doesNotMatch(command, /your last message/);
	const both = correctionText([
		{ rule: parsed, sentence: "sed -i x", on: "command" },
		{ rule: parsed, sentence: "xy" },
	]);
	assert.match(both, /a command you ran[\s\S]*Your command: "sed -i x"[\s\S]*your last message[\s\S]*Your sentence: "xy"/);
});

// FILE-2
test("discovery: a user file that cannot be read still shadows; a project file that is unreviewed or unreadable does not", (t) => {
	const sb = sandbox();
	t.after(sb.cleanup);
	const project = join(sb.cwd, ".pi", "rulebook");
	const older = join(sb.cwd, ".pi", "rules");
	const user = join(sb.agentDir, "pi-rulebook", "rules");
	for (const dir of [project, older, user]) mkdirSync(dir, { recursive: true });
	const rule = "---\ndescription: d\ncondition: zebra\n---\nbody\n";
	for (const name of ["big", "unreviewed", "dangling"]) writeFileSync(join(older, `${name}.md`), rule);
	writeFileSync(join(user, "big.md"), "x".repeat(300 * 1024));
	writeFileSync(join(project, "big.md"), rule);
	writeFileSync(join(project, "unreviewed.md"), `${rule}changed\n`);
	symlinkSync(join(sb.cwd, "nowhere"), join(project, "dangling.md"));
	const book = loadRulebook({
		cwd: sb.cwd,
		agentDir: sb.agentDir,
		trustedHash: (file) => (file.startsWith(older) ? sha256(rule) : undefined),
	});
	assert.deepEqual(book.rules.map((one) => one.file).sort(), [join(older, "dangling.md"), join(older, "unreviewed.md")]);
	assert.ok(book.problems.some(({ file }) => file === join(user, "big.md")));
});

// RB-36, RB-29
test("a command condition is tried only at the start of a command, so a long one does not cost the rule", () => {
	const rule = parseRuleFile("/r/push.md", "user", "---\ndescription: d\non: command\ncondition: (?i)\\w+ PUSH\\b\n---\nsticky\n");
	assert.ok(!("problem" in rule));
	const [match] = findCommandMatches([rule], `echo ${"a".repeat(60_000)}; git push`);
	assert.equal(match?.sentence, "git push");
	assert.equal(findCommandMatches([rule], "git push")[0]?.sentence, "git push", "again, from the start");
});
