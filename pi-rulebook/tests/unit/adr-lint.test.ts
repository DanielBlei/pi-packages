/** Keeps docs/adr/ and the tests in step; docs/adr/README.md describes the flow. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS = fileURLToPath(new URL("..", import.meta.url));
const ADR = fileURLToPath(new URL("../../docs/adr", import.meta.url));

const records = readdirSync(ADR).filter((file) => /^\d{4}-.*\.md$/.test(file));
const rules = records.flatMap((file) =>
	[...readFileSync(join(ADR, file), "utf8").matchAll(/^\| \*\*([A-Z]+-\d+a?)\*\* \|/gm)].map((match) => match[1]),
);
const families = [...new Set(rules.map((id) => id.split("-")[0]))];
const CITATION = new RegExp(`\\b(?:${families.join("|")})-\\d+a?\\b`, "g");

const cited = new Set(
	readdirSync(TESTS, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".test.ts") && !file.endsWith("adr-lint.test.ts"))
		.flatMap((file) => readFileSync(join(TESTS, file), "utf8").match(CITATION) ?? []),
);

/** Rules whose code has not arrived yet. 0.1.0 is not ready while this has an entry. */
const PENDING = new Set<string>([
	"BASE-1",
	"BASE-2",
	"BASE-3",
	"BASE-4",
	"BASE-5",
	"RB-1",
	"RB-2",
	"RB-3",
	"RB-4",
	"RB-5",
	"RB-6",
	"RB-7",
	"RB-8",
	"RB-8a",
	"RB-9",
	"RB-10",
	"RB-11",
	"RB-12",
	"RB-13",
	"RB-14",
	"RB-15",
	"RB-16",
	"RB-17",
	"RB-18",
	"RB-19",
	"RB-20",
	"RB-21",
	"RB-22",
	"RB-23",
	"RB-24",
	"RB-25",
	"RB-26",
	"RB-27",
	"RB-28",
	"OWN-1",
	"OWN-2",
	"OWN-3",
	"OWN-4",
	"OWN-5",
	"CHILD-1",
	"CHILD-2",
	"CHILD-3",
	"FILE-1",
	"FILE-2",
	"FILE-3",
	"FILE-4",
	"FILE-5",
	"FILE-6",
	"LOCK-1",
	"LOCK-2",
	"LOCK-3",
	"TRUST-1",
	"TRUST-2",
	"TRUST-3",
	"TRUST-4",
]);

test("every rule ID is used once", () => {
	assert.ok(rules.length > 0, "no rule table was read");
	assert.deepEqual(
		rules.filter((id, at) => rules.indexOf(id) !== at),
		[],
	);
});

test("every ID a test cites exists", () => {
	assert.deepEqual(
		[...cited].filter((id) => !rules.includes(id)),
		[],
	);
});

test("every rule has a test, or is pending and has none", () => {
	assert.deepEqual(
		rules.filter((id) => !cited.has(id) && !PENDING.has(id)),
		[],
		"no test cites these",
	);
	assert.deepEqual(
		[...PENDING].filter((id) => cited.has(id) || !rules.includes(id)),
		[],
		"take these off the pending list",
	);
});

test("the index lists every record", () => {
	const index = readFileSync(join(ADR, "README.md"), "utf8");
	assert.deepEqual(
		records.filter((file) => !index.includes(`(${file})`)),
		[],
	);
});
