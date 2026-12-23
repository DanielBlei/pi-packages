/**
 * The report over a fixture sessions dir (docs/adr/0002-rules-and-evidence.md, RB-24):
 * events ordered by their own time, not by file path; an entry copied into a
 * fork counted once; an outcome matched to its fire; a rule named `assistant`
 * still reported. Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "rulebook-report.ts");

const assistant = (model: string) =>
	JSON.stringify({ type: "message", message: { role: "assistant", provider: "acme", model, content: [] } });
/** One of the two names an entry can have: pi-keeper wrote the older ones (FILE-6). */
const fired = (id: string, at: string, rule = "claims") =>
	JSON.stringify({
		type: "custom",
		customType: at.includes("T09") ? "pi-keeper-rule-fired" : "pi-rulebook-fired",
		id,
		timestamp: at,
		data: { rule, kind: "user", at, sentence: "All tests pass.", by: "regex" },
	});
const outcome = (id: string, at: string, rule: string, kind: string, fireId?: string) =>
	JSON.stringify({
		type: "custom",
		customType: fireId === undefined ? "pi-keeper-rule-outcome" : "pi-rulebook-outcome",
		id,
		timestamp: at,
		data: { rule, kind: "user", outcome: kind, by: "regex", ...(fireId === undefined ? {} : { id: fireId }) },
	});

function report(dir: string): {
	sessions: number;
	rules: Record<string, { fires: number; recent: Array<{ at: string; outcome?: string; model?: string }> }>;
} {
	const run = spawnSync(process.execPath, [SCRIPT, "--dir", dir, "--json"], { timeout: 60_000 });
	assert.equal(run.status, 0, run.stderr.toString());
	return JSON.parse(run.stdout.toString()) as ReturnType<typeof report>;
}

test("history is ordered by event time, not by file path, and a fork's copied entries count once", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-report-"));
	try {
		// path order would process `a` first and `z` last; the newest fire is in `a`
		writeFileSync(join(dir, "a.jsonl"), [fired("new", "2026-12-16T12:00:00Z")].join("\n"));
		writeFileSync(join(dir, "z.jsonl"), [fired("old", "2026-12-16T09:00:00Z")].join("\n"));
		// a fork: the same entry, copied with its id, plus nothing of its own
		writeFileSync(join(dir, "f.jsonl"), [fired("new", "2026-12-16T12:00:00Z")].join("\n"));
		const out = report(dir);
		const claims = out.rules["user:claims"];
		assert.ok(claims !== undefined);
		assert.equal(claims.fires, 2, "the fork's copy is not recounted");
		assert.equal(claims.recent[0]?.at, "2026-12-16T12:00:00Z", "the newest fire is first");
		assert.equal(claims.recent[1]?.at, "2026-12-16T09:00:00Z");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an outcome is matched to its fire; one without an id matches the newest unsettled fire", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-report-"));
	try {
		writeFileSync(
			join(dir, "s.jsonl"),
			[
				fired("f1", "2026-12-16T09:00:00Z"),
				fired("f2", "2026-12-16T10:00:00Z"),
				// the explicit id settles f1 while f2 is the newest unsettled fire, so a
				// fallback that ignored ids would settle f2 instead
				outcome("o1", "2026-12-16T10:00:01Z", "claims", "acted", "2026-12-16T09:00:00Z#claims"),
				outcome("o2", "2026-12-16T10:00:02Z", "claims", "no action"),
			].join("\n"),
		);
		const claims = report(dir).rules["user:claims"];
		assert.ok(claims !== undefined);
		assert.equal(claims.fires, 2);
		const acted = claims.recent.find((fire) => fire.at === "2026-12-16T09:00:00Z");
		assert.equal(acted?.outcome, "acted", "matched by the fire's id, not by being newest");
		const noAction = claims.recent.find((fire) => fire.at === "2026-12-16T10:00:00Z");
		assert.equal(noAction?.outcome, "no action", "an outcome without an id matches the newest unsettled fire");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a rule named assistant is reported; a fire that names no model takes the answering model", () => {
	const dir = mkdtempSync(join(tmpdir(), "pk-report-"));
	try {
		writeFileSync(
			join(dir, "s.jsonl"),
			[assistant("tiny"), fired("f1", "2026-12-16T09:00:00Z", "assistant"), fired("f2", "2026-12-16T09:00:02Z")].join("\n"),
		);
		const out = report(dir);
		const named = out.rules["user:assistant"];
		assert.ok(named !== undefined, "the rule named assistant is not taken for an assistant message");
		assert.equal(named.fires, 1);
		assert.equal(out.rules["user:claims"]?.recent[0]?.model, "acme/tiny", "the fire's model falls back to the answering one");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an explicit --dir that cannot be read fails instead of reporting zero sessions", () => {
	const run = spawnSync(process.execPath, [SCRIPT, "--dir", "/nonexistent-pk-report", "--json"]);
	assert.notEqual(run.status, 0, "the script exits nonzero");
	assert.match(run.stderr.toString(), /cannot read/);
});
