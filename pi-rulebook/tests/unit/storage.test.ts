/** Config, approvals and the import from pi-keeper (docs/adr/0003-beside-pi-keeper.md, docs/adr/0004-trust.md). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { CONFIG_FILE, loadConfig, parseConfig, saveRuleJudgeModel } from "../../extensions/config.ts";
import { createFile, stateFile } from "../../extensions/files.ts";
import { ruleFireCounts } from "../../extensions/fires.ts";
import { importFromKeeper, IMPORT_MARKER } from "../../extensions/import.ts";
import { readRuleStats } from "../../extensions/stats.ts";
import { recordTrust, trustedHash, TRUST_FILE } from "../../extensions/trust.ts";
import { tempDir } from "../mocks/temp.ts";

const HASH = "a".repeat(64);
const RULE = "/repo/.pi/rules/claims.md";
const PERMISSIONS = "/repo/.pi/settings.local.json";

/** An agent folder as pi-keeper leaves it. */
function keeperDir(): string {
	const dir = tempDir("pi-rulebook-import-");
	mkdirSync(join(dir, "pi-keeper", "rules"), { recursive: true });
	const json = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
	json("pi-keeper.json", { subagentsFollowAuto: false, judgeModel: "acme/small", ruleJudgeModels: { [RULE]: "acme/big" } });
	json("pi-keeper/rule-fires.json", { version: 1, user: { claims: 7 }, projects: {}, acted: { user: { claims: 2 }, projects: {} } });
	json("pi-keeper/rule-stats.json", { version: 1, user: { claims: { since: "2026-12-16T10:00:00Z", fires: 7 } }, projects: {} });
	json("pi-keeper/trusted-rules.json", { [RULE]: HASH, [PERMISSIONS]: HASH, "/repo/.pi/rules/sub/x.md": HASH, "/repo/notes.md": HASH });
	return dir;
}

/** Every file below `dir` except this package's, with its text and times. */
function snapshot(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((name) => !name.startsWith("pi-rulebook") && statSync(join(dir, name)).isFile())
		.sort()
		.map((name) => `${name} ${statSync(join(dir, name)).mtimeMs} ${readFileSync(join(dir, name), "utf8")}`);
}

// FILE-5
test("the import copies the judge settings and the figures, once", () => {
	const dir = keeperDir();
	assert.deepEqual(importFromKeeper(dir), []);
	assert.equal(loadConfig(dir).judgeModel, "acme/small");
	assert.deepEqual(loadConfig(dir).ruleJudgeModels, { [RULE]: "acme/big" });
	assert.doesNotMatch(readFileSync(join(dir, CONFIG_FILE), "utf8"), /subagentsFollowAuto/);
	assert.equal(ruleFireCounts(dir, dir).user.claims, 7);
	assert.equal(readRuleStats(dir, dir, "user", "claims")?.fires, 7);

	writeFileSync(join(dir, "pi-keeper", "rule-fires.json"), JSON.stringify({ version: 1, user: { claims: 99 }, projects: {} }));
	importFromKeeper(dir);
	assert.equal(ruleFireCounts(dir, dir).user.claims, 7, "a second run copies nothing");
});

// TRUST-4
test("only approvals of rule files are imported", () => {
	const dir = keeperDir();
	importFromKeeper(dir);
	assert.deepEqual(JSON.parse(readFileSync(stateFile(dir, TRUST_FILE), "utf8")), { [RULE]: HASH });
	assert.equal(trustedHash(dir, PERMISSIONS), undefined);
});

// FILE-4
test("the import leaves pi-keeper's files as they are, and never replaces one of ours", () => {
	const dir = keeperDir();
	writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ judgeModel: "mine/model" }));
	const before = snapshot(dir);
	importFromKeeper(dir);
	assert.deepEqual(snapshot(dir), before);
	assert.equal(loadConfig(dir).judgeModel, "mine/model");
});

test("nothing to import is no problem; a broken source is one problem and the rest is copied", () => {
	const empty = tempDir("pi-rulebook-import-");
	assert.deepEqual(importFromKeeper(empty), []);
	assert.deepEqual(readdirSync(join(empty, "pi-rulebook")), [IMPORT_MARKER]);

	const dir = keeperDir();
	writeFileSync(join(dir, "pi-keeper", "rule-stats.json"), "{ broken");
	const problems = importFromKeeper(dir);
	assert.equal(problems.length, 1);
	assert.match(problems[0] ?? "", /rule-stats\.json/);
	assert.equal(ruleFireCounts(dir, dir).user.claims, 7);
	assert.ok(existsSync(stateFile(dir, IMPORT_MARKER)));
});

// BASE-3
test("an agent folder that cannot be written is a problem, not an exception, and the import is tried again", {
	skip: process.getuid?.() === 0,
}, () => {
	const dir = keeperDir();
	chmodSync(dir, 0o500);
	try {
		assert.equal(importFromKeeper(dir).length, 1);
	} finally {
		chmodSync(dir, 0o700);
	}
	assert.deepEqual(importFromKeeper(dir), []);
	assert.equal(ruleFireCounts(dir, dir).user.claims, 7);
});

test("pi processes that start together all find complete files", async () => {
	const dir = keeperDir();
	const script = `import { importFromKeeper } from ${JSON.stringify(new URL("../../extensions/import.ts", import.meta.url).href)}; console.log(JSON.stringify(importFromKeeper(process.argv[1])));`;
	const run = () =>
		new Promise<string>((resolve, reject) => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir], { stdio: ["ignore", "pipe", "inherit"] });
			let out = "";
			child.stdout.on("data", (chunk) => (out += chunk));
			child.on("error", reject).on("close", () => resolve(out.trim()));
		});
	assert.deepEqual(await Promise.all([run(), run(), run(), run()]), ["[]", "[]", "[]", "[]"]);
	assert.equal(ruleFireCounts(dir, dir).user.claims, 7);
	assert.equal(trustedHash(dir, RULE), HASH);
	assert.deepEqual(readdirSync(join(dir, "pi-rulebook")).sort(), [IMPORT_MARKER, "rule-fires.json", "rule-stats.json", TRUST_FILE]);
});

test("createFile makes a private file once", () => {
	const file = join(tempDir("pi-rulebook-create-"), "x.json");
	assert.equal(createFile(file, "one"), true);
	assert.equal(createFile(file, "two"), false);
	assert.equal(readFileSync(file, "utf8"), "one");
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("an approval is kept by path; a damaged store approves nothing and is not written over", () => {
	const dir = tempDir("pi-rulebook-trust-");
	recordTrust(dir, "/a/.pi/rulebook/x.md", HASH);
	recordTrust(dir, "/b/.pi/rulebook/x.md", "other");
	assert.equal(trustedHash(dir, "/a/.pi/rulebook/x.md"), HASH);
	for (const damaged of ["{ broken", "[]"]) {
		writeFileSync(stateFile(dir, TRUST_FILE), damaged);
		assert.equal(trustedHash(dir, "/a/.pi/rulebook/x.md"), undefined);
		assert.throws(() => recordTrust(dir, "/a/.pi/rulebook/x.md", HASH), /fix or delete it/);
		assert.equal(readFileSync(stateFile(dir, TRUST_FILE), "utf8"), damaged);
	}
});

// RB-9, RB-17
test("the config: bad values warn and are ignored; a rule's model is set and removed, and other keys stay", () => {
	assert.deepEqual(parseConfig('{"judgeModel":" acme/small "}'), { judgeModel: "acme/small", ruleJudgeModels: {}, warnings: [] });
	assert.equal(parseConfig("{").warnings.length, 1);
	assert.equal(parseConfig("[]").warnings.length, 1);
	assert.equal(parseConfig('{"judgeModel":3,"ruleJudgeModels":{"/r.md":""}}').warnings.length, 2);

	const dir = tempDir("pi-rulebook-config-");
	assert.deepEqual(loadConfig(dir), { judgeModel: undefined, ruleJudgeModels: {}, warnings: [] });
	writeFileSync(join(dir, CONFIG_FILE), '{"later":1}');
	assert.equal(saveRuleJudgeModel(dir, "/r.md", "acme/big"), undefined);
	assert.deepEqual(loadConfig(dir).ruleJudgeModels, { "/r.md": "acme/big" });
	assert.equal(saveRuleJudgeModel(dir, "/r.md", undefined), undefined);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, CONFIG_FILE), "utf8")), { later: 1 });
	writeFileSync(join(dir, CONFIG_FILE), "{ broken");
	assert.match(saveRuleJudgeModel(dir, "/r.md", "acme/big") ?? "", /nothing was saved/);
	assert.equal(readFileSync(join(dir, CONFIG_FILE), "utf8"), "{ broken");
});
