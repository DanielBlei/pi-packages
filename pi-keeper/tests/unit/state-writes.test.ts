/**
 * What the small state writers promise: a private file, no temp file left behind, and each writer's own
 * answer when the write fails.
 * Run: node --test tests/unit/state-writes.test.ts
 */
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { atomicWrite } from "../../extensions/project-rules/files.ts";
import { recordRuleFire, ruleFiresFile } from "../../extensions/rulebook/fires.ts";
import { ruleStatsFile, updateRuleStats } from "../../extensions/rulebook/stats.ts";
import { tempDir } from "../mocks/temp.ts";

const mode = (path: string): number => statSync(path).mode & 0o777;
const stats = (agent: string): boolean =>
	updateRuleStats(agent, agent, [{ kind: "user", name: "r", update: { type: "outcome", id: "1", outcome: "acted" } }]);

describe("atomicWrite", () => {
	it("makes the folder, writes a 0600 file and leaves nothing else", () => {
		const dir = join(tempDir("pk-writes-"), "a", "b");
		atomicWrite(join(dir, "f.json"), "one");
		atomicWrite(join(dir, "f.json"), "two");
		assert.equal(readFileSync(join(dir, "f.json"), "utf8"), "two");
		assert.equal(mode(join(dir, "f.json")), 0o600);
		assert.equal(mode(dir), 0o777 & ~process.umask(), "the folder is an ordinary one");
		assert.deepEqual(readdirSync(dir), ["f.json"]);
	});

	it("replaces a symlink and leaves its target alone", () => {
		const dir = tempDir("pk-writes-");
		writeFileSync(join(dir, "target"), "kept");
		symlinkSync(join(dir, "target"), join(dir, "link"));
		atomicWrite(join(dir, "link"), "new");
		assert.equal(lstatSync(join(dir, "link")).isSymbolicLink(), false);
		assert.equal(readFileSync(join(dir, "target"), "utf8"), "kept");
	});

	it("throws when it cannot write, and removes its temp file", () => {
		const dir = tempDir("pk-writes-");
		mkdirSync(join(dir, "taken"));
		assert.throws(() => atomicWrite(join(dir, "taken"), "x"));
		assert.deepEqual(readdirSync(dir), ["taken"]);
	});
});

describe("rule counts", () => {
	for (const { name, file, write, failed } of [
		{ name: "fires", file: ruleFiresFile, write: (agent: string) => recordRuleFire(agent, agent, "user", "r"), failed: undefined },
		{ name: "stats", file: ruleStatsFile, write: stats, failed: false },
	]) {
		it(`${name}: a 0600 file in a 0700 folder, even one that was open`, () => {
			const agent = tempDir("pk-writes-");
			mkdirSync(dirname(file(agent)), { mode: 0o755 });
			assert.notEqual(write(agent), failed);
			assert.equal(mode(file(agent)), 0o600);
			assert.equal(mode(dirname(file(agent))), 0o700);
			assert.deepEqual(readdirSync(dirname(file(agent))), [file(agent).split("/").pop()]);
		});

		it(`${name}: a write that fails is reported, never thrown, and leaves no temp file`, () => {
			const agent = tempDir("pk-writes-");
			mkdirSync(file(agent), { recursive: true });
			assert.equal(write(agent), failed);
			assert.deepEqual(readdirSync(dirname(file(agent))), [file(agent).split("/").pop()]);
		});
	}
});
