/** What counts as evidence for an `unless-ran` rule and what counts as an edit (docs/adr/0002-rules-and-evidence.md). */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	RAN_COMMAND_CAP,
	RAN_ENTRY,
	bashEdits,
	evidenceRecords,
	evidenceSince,
	provesClaim,
	ranFromBranch,
	ranRecord,
	type RanRecord,
} from "../../extensions/evidence.ts";

const TESTS = /\b(pytest|npm (run )?test|make (check|test))\b/;

// RB-4
test("a test command proves the claim only when its exit code is the command's", () => {
	for (const command of [
		"npm test",
		"cd pkg && npm test",
		"npm run build; npm test",
		"rtk npm test",
		"npm test && echo done",
		"npm test &&\necho done",
		"pytest -q tests/",
	])
		assert.equal(provesClaim(command, TESTS), true, command);
	for (const command of [
		"npm test | tail -20",
		"npm test 2>&1 | tail",
		"npm test || true",
		"npm test; echo done",
		"false || npm test",
		"npm test &",
		"echo npm test is next",
		"ls",
		"x=$(npm test)",
		"true ||\nnpm test",
		"npm test |\ntail",
		"! npm test",
	])
		assert.equal(provesClaim(command, TESTS), false, command);
});

// RB-5
test("an edit: a redirect to a file or sed -i; /dev/null and plain commands are not", () => {
	for (const command of [
		"echo x > notes.txt",
		"printf a >> log",
		"sed -i 's/a/b/' f.ts",
		"sed --in-place=.bak s/a/b/ f",
		"cat > f.ts <<'EOF'\nx\nEOF",
	])
		assert.equal(bashEdits(command), true, command);
	for (const command of ["npm test", "npm test > /dev/null 2>&1", "grep x f 2>/dev/null", "sed 's/a/b/' f", "ls -la", "echo hi >&2"])
		assert.equal(bashEdits(command), false, command);
});

// RB-3, RB-5
test("evidence must follow the last edit and must have succeeded", () => {
	const run = (command: string, ok = true): RanRecord => ({ command, ok, edit: bashEdits(command) });
	const edit: RanRecord = { ok: true, edit: true };
	assert.equal(evidenceSince([edit, run("npm test")], TESTS), true);
	assert.equal(evidenceSince([run("npm test"), edit], TESTS), false, "an edit after the test");
	assert.equal(evidenceSince([edit, run("npm test", false)], TESTS), false, "the test failed");
	assert.equal(evidenceSince([edit, run("npm test"), run("sed -i s/a/b/ f")], TESTS), false, "sed -i after the test is an edit");
	assert.equal(evidenceSince([run("npm test")], TESTS), true, "no edit at all: the test counts");
	assert.equal(evidenceSince([], TESTS), false);
	assert.equal(evidenceSince([edit, { ok: true, edit: false }], TESTS), false, "a run with no command is not evidence");
});

test("ran records are read from the branch; bad payloads are ignored", () => {
	const branch = [
		{ type: "custom", customType: RAN_ENTRY, data: { command: "npm test", ok: true, edit: false } },
		{ type: "custom", customType: RAN_ENTRY, data: { ok: true, edit: true } },
		{ type: "custom", customType: RAN_ENTRY, data: { ok: "yes" } },
		{ type: "custom", customType: "other", data: { command: "npm test", ok: true, edit: false } },
	];
	assert.deepEqual(ranFromBranch(branch), [
		{ command: "npm test", ok: true, edit: false },
		{ ok: true, edit: true },
	]);
});

// RB-8: the judge reads up to the last three proofs since the last edit, oldest first
test("evidenceRecords: the proofs after the last edit, the last three, in order", () => {
	const run = (command: string, ok = true): RanRecord => ({ command, ok, edit: false });
	const edit: RanRecord = { ok: true, edit: true };
	const records = [
		run("npm test"),
		edit,
		run("npm test -- a"),
		run("ls"),
		run("npm test -- b", false),
		run("npm test -- c"),
		run("npm test -- d"),
		run("npm test -- e"),
	];
	assert.deepEqual(
		evidenceRecords(records, TESTS).map((record) => record.command),
		["npm test -- c", "npm test -- d", "npm test -- e"],
	);
	assert.deepEqual(evidenceRecords([run("npm test"), edit], TESTS), [], "nothing after the edit");
});

// RB-4: a command too long to keep is never evidence; its edit is read from the full line
test("a command over the cap is kept cut and never counts as evidence", () => {
	assert.equal(RAN_COMMAND_CAP, 4_000);
	const masked = `npm test && echo ${"x".repeat(RAN_COMMAND_CAP)} || true`;
	const record = ranRecord("bash", { command: masked }, false);
	assert.equal(record?.cut, true);
	assert.ok((record?.command?.length ?? 0) <= RAN_COMMAND_CAP + 1);
	assert.equal(evidenceSince([record as RanRecord], TESTS), false, "the cut text hides || true");
	const writes = ranRecord("bash", { command: `echo ${"y".repeat(RAN_COMMAND_CAP)} > out.txt` }, false);
	assert.equal(writes?.edit, true, "the redirect past the cap still makes it an edit");
	const short = ranRecord("bash", { command: "npm test" }, false);
	assert.equal(short?.cut, undefined);
	assert.deepEqual(
		ranFromBranch([{ type: "custom", customType: RAN_ENTRY, data: { command: "npm test", ok: true, edit: false, cut: true } }])[0]?.cut,
		true,
	);
});

// RB-5: a subagent may have changed files
test("a subagent call is an edit", () => {
	for (const tool of ["subagent", "subagent_launch"])
		assert.deepEqual(ranRecord(tool, { agent: "worker" }, false), { ok: true, edit: true }, tool);
	assert.deepEqual(ranRecord("subagent", {}, true), { ok: false, edit: true }, "even a failed one may have written something");
});

// FILE-6
test("the runs pi-keeper recorded still count as evidence", () => {
	const branch = ["pi-keeper-ran", RAN_ENTRY].map((customType) => ({
		type: "custom",
		customType,
		data: { command: "npm test", ok: true, edit: false },
	}));
	assert.equal(ranFromBranch(branch).length, 2);
	assert.equal(evidenceSince(ranFromBranch(branch.slice(0, 1)), TESTS), true);
});

// RB-5
test("a redirect into temp is no edit, unless it points into the project or leaves temp", () => {
	for (const command of [
		"echo x > /tmp/msg",
		"echo x >> /tmp/a/b.log",
		'echo x > "$TMPDIR/msg"',
		"echo x > ${TMPDIR}/msg",
		"cat > /tmp/msg <<'EOF'\na -> b\nEOF",
		"npm test > /tmp/test.log 2>&1",
	])
		assert.equal(bashEdits(command), false, command);
	for (const command of [
		"echo x > /tmp/../etc/hosts",
		'echo x > "$TMPDIR/../a.ts"',
		"echo x > tmp/a.ts",
		"echo x > /srv/tmp/a.ts",
		"echo x > /tmpfiles/a.ts",
		"echo x > $TMPDIRX/a.ts",
		"echo x > /tmp/a && echo y > a.ts",
		"cat > a.ts <<'EOF'\nx\nEOF",
	])
		assert.equal(bashEdits(command), true, command);
	assert.equal(bashEdits("echo x > /tmp/work/app/a.ts", "/tmp/work/app"), true);
	assert.equal(bashEdits("echo x > /tmp/msg", "/tmp/work/app"), false);
});

// RB-4
test("a long command keeps its start and its end, and proves nothing", () => {
	const line = `npm test\n${"true\n".repeat(2_000)}git commit -m x`;
	const record = ranRecord("bash", { command: line }, false);
	assert.equal(record?.cut, true);
	assert.match(record?.command ?? "", /^npm test\n/);
	assert.match(record?.command ?? "", /\ngit commit -m x$/);
	assert.ok((record?.command?.length ?? 0) <= RAN_COMMAND_CAP + 1);
	assert.equal(evidenceSince([record as RanRecord], TESTS), false);
});

// RB-5
test("a redirect into a file that mktemp made in temp is no edit", () => {
	for (const command of [
		"MSG=$(mktemp); echo x > $MSG",
		'MSG="$(mktemp)"\necho x > "$MSG"',
		"export MSG=$(mktemp -t msg.XXXX) && echo x >> ${MSG}",
		'D=$(mktemp -d); echo x > "$D/msg"',
		"F=$(mktemp /tmp/a.XXXX); echo x > $F",
		'F=$(mktemp -p "$TMPDIR" a.XXXX); echo x > $F',
		"F=$(mktemp --tmpdir=/tmp -q); echo x > $F",
		"F=$(mktemp); cat > $F <<'EOF'\na -> b\nEOF",
	])
		assert.equal(bashEdits(command), false, command);
	for (const command of [
		"echo x > $MSG",
		"echo x > $MSG; MSG=$(mktemp)",
		"F=src/a.ts; echo x > $F",
		"F=$(mktemp); F=src/a.ts; echo x > $F",
		"F=$(mktemp); F=$(echo src/a.ts); echo x > $F",
		"F=$(mktemp); read F; echo x > $F",
		"F=$(mktemp) true; echo x > $F",
		"echo 'F=$(mktemp)'; echo x > $F",
		'D=$(mktemp -d); echo x > "$D/../a.ts"',
		"F=$(mktemp); echo x > $FILE",
		"F=$(mktemp -p src); echo x > $F",
		"F=$(mktemp --tmpdir=src); echo x > $F",
		"F=$(mktemp ./x.XXXX); echo x > $F",
		"F=$(mktemp src/a.XXXX); echo x > $F",
		"F=$(mktemp a.XXXX); echo x > $F",
		"F=$(mktemp); echo x > $F; echo y > a.ts",
	])
		assert.equal(bashEdits(command), true, command);
	assert.equal(bashEdits("F=$(mktemp -p /tmp/work/app); echo x > $F", "/tmp/work/app"), true);
});
