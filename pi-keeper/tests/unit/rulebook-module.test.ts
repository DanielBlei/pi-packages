/**
 * The one-way boundary of the rulebook engine: no module under extensions/rulebook/
 * imports from extensions/keeper/, and none reaches back into ../preview.ts
 * (edit-shape.ts exists so the probe does not need it). Registration order is
 * pinned too: the probe appends a note the engine later slices for the judge,
 * and the test mock does not thread handler results through, so the only
 * enforcement is source order in extensions/index.ts.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RULEBOOK_DIR = join(ROOT, "extensions", "rulebook");
const KEEPER_DIR = join(ROOT, "extensions", "keeper");

const IMPORT_RE = /(?:^|[\s;])import\s+(?:[^"'\n]+from\s+)?["']([^"']+)["']/gm;

test("no file under extensions/rulebook/ imports from extensions/keeper/", () => {
	const offenders: string[] = [];
	for (const file of readdirSync(RULEBOOK_DIR)) {
		if (!file.endsWith(".ts")) continue;
		for (const match of readFileSync(join(RULEBOOK_DIR, file), "utf8").matchAll(IMPORT_RE)) {
			const specifier = match[1];
			if (!specifier.startsWith(".")) continue;
			const target = resolve(RULEBOOK_DIR, specifier);
			if (target === KEEPER_DIR || target.startsWith(KEEPER_DIR + "/")) offenders.push(`${file}: ${specifier}`);
		}
	}
	assert.deepEqual(offenders, []);
});

test("no file under extensions/rulebook/ imports ../preview.ts", () => {
	const offenders: string[] = [];
	for (const file of readdirSync(RULEBOOK_DIR)) {
		if (!file.endsWith(".ts")) continue;
		for (const match of readFileSync(join(RULEBOOK_DIR, file), "utf8").matchAll(IMPORT_RE)) {
			if (match[1] === "../preview.ts" || match[1] === "../preview.js") offenders.push(`${file}: ${match[1]}`);
		}
	}
	assert.deepEqual(offenders, []);
});

test("registration order in extensions/index.ts: probe before rulebook before session-events", () => {
	const source = readFileSync(join(ROOT, "extensions", "index.ts"), "utf8");
	const at = (name: string) => source.indexOf(`${name}(`);
	const probe = at("registerRuleProbe");
	const rulebook = at("registerRulebookEvents");
	const sessionEvents = at("registerSessionEvents");
	assert.notEqual(probe, -1, "registerRuleProbe is missing");
	assert.notEqual(rulebook, -1, "registerRulebookEvents is missing");
	assert.notEqual(sessionEvents, -1, "registerSessionEvents is missing");
	assert.ok(probe < rulebook, "registerRuleProbe must run before registerRulebookEvents");
	assert.ok(rulebook < sessionEvents, "registerRulebookEvents must run before registerSessionEvents");
});
