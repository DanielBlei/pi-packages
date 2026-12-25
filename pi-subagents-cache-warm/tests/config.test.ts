import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	applyEnv,
	coerceConfig,
	CONFIG_FILE,
	configProblem,
	DEFAULT_CONFIG,
	envOverrides,
	loadConfig,
	parseCap,
	parseNotices,
	saveConfig,
} from "../extensions/config.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-subagents-cache-warm-"));
}

test("defaults: subagents mode, 30 minute cap (the most pi allows), all notices", () => {
	assert.deepEqual(DEFAULT_CONFIG, { mode: "subagents", capMinutes: 30, notices: "all", smartSaving: true });
});

test("coerceConfig keeps valid fields and drops bad ones one by one", () => {
	assert.deepEqual(coerceConfig({ mode: "on", capMinutes: "abc", notices: "summary" }), {
		mode: "on",
		capMinutes: 30,
		notices: "summary",
		smartSaving: true,
	});
	assert.deepEqual(coerceConfig({ mode: "loud", capMinutes: 12, notices: "loud" }), {
		mode: "subagents",
		capMinutes: 12,
		notices: "all",
		smartSaving: true,
	});
	assert.deepEqual(coerceConfig("nonsense"), DEFAULT_CONFIG);
});

test("files from 0.1 drafts: a cap above 30 or none is 30, a boolean notices is all or off", () => {
	assert.deepEqual(coerceConfig({ mode: "on", capMinutes: 60, notices: false }), {
		mode: "on",
		capMinutes: 30,
		notices: "off",
		smartSaving: true,
	});
	assert.deepEqual(coerceConfig({ capMinutes: null, notices: true }), {
		mode: "subagents",
		capMinutes: 30,
		notices: "all",
		smartSaving: true,
	});
	assert.equal(coerceConfig({ capMinutes: 0 }).capMinutes, 30);
});

test("parseCap: 1 to 30 minutes, an optional m, or max", () => {
	assert.equal(parseCap(12), 12);
	assert.equal(parseCap("30"), 30);
	assert.equal(parseCap("15m"), 15);
	assert.equal(parseCap("max"), 30);
	for (const bad of [0, 31, 60, -5, 2.5, "none", "0", "1h", ""]) assert.equal(parseCap(bad), undefined, String(bad));
});

test("parseNotices: levels, and on/off for all/off", () => {
	assert.equal(parseNotices("summary"), "summary");
	assert.equal(parseNotices("ALL"), "all");
	assert.equal(parseNotices("on"), "all");
	assert.equal(parseNotices("off"), "off");
	assert.equal(parseNotices(false), "off");
	assert.equal(parseNotices("loud"), undefined);
});

test("missing or broken file loads the defaults", () => {
	const dir = tempDir();
	try {
		assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG);
		writeFileSync(join(dir, CONFIG_FILE), "{not json");
		assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a broken file is named and never saved over; a missing one is fine", () => {
	const dir = tempDir();
	const path = join(dir, CONFIG_FILE);
	try {
		assert.equal(configProblem(dir), undefined);
		for (const broken of ["{not json", "", '{ "mode": "off", }', "[]", '"off"', "null"]) {
			writeFileSync(path, broken);
			assert.match(configProblem(dir) ?? "", /is not (valid JSON|a JSON object)/, broken);
			assert.throws(() => saveConfig({ mode: "on" }, dir), /fix or delete it/, broken);
			assert.equal(readFileSync(path, "utf8"), broken);
		}
		writeFileSync(path, '{ "mode": "loud" }');
		assert.equal(configProblem(dir), undefined, "a bad field is not a broken file");
		assert.equal(saveConfig({ capMinutes: 5 }, dir).capMinutes, 5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("saveConfig merges a patch and round-trips", () => {
	const dir = tempDir();
	try {
		saveConfig({ mode: "on" }, dir);
		const stored = saveConfig({ capMinutes: 10, notices: "summary" }, dir);
		assert.deepEqual(stored, { mode: "on", capMinutes: 10, notices: "summary", smartSaving: true });
		assert.deepEqual(JSON.parse(readFileSync(join(dir, CONFIG_FILE), "utf8")), stored);
		assert.deepEqual(loadConfig(dir), stored);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("environment overrides win; invalid values are ignored", () => {
	const env = { PI_CACHE_WARM_MODE: "off", PI_CACHE_WARM_CAP_MIN: "60", PI_CACHE_WARM_NOTICES: "summary" };
	assert.deepEqual(applyEnv(DEFAULT_CONFIG, env), { mode: "off", capMinutes: 30, notices: "summary", smartSaving: true });
	assert.deepEqual(applyEnv(DEFAULT_CONFIG, { PI_CACHE_WARM_CAP_MIN: "12" }).capMinutes, 12);
	assert.deepEqual(envOverrides(env), ["mode", "capMinutes", "notices"]);
	const bad = { PI_CACHE_WARM_MODE: "x", PI_CACHE_WARM_CAP_MIN: "abc", PI_CACHE_WARM_NOTICES: "loud" };
	assert.deepEqual(applyEnv(DEFAULT_CONFIG, bad), DEFAULT_CONFIG);
	assert.deepEqual(envOverrides(bad), []);
});

test("smartSaving: on by default, saved and overridable", () => {
	assert.equal(coerceConfig({ smartSaving: false }).smartSaving, false);
	assert.equal(coerceConfig({ smartSaving: "loud" }).smartSaving, true);
	assert.equal(applyEnv(DEFAULT_CONFIG, { PI_CACHE_WARM_SMART_SAVING: "off" }).smartSaving, false);
	assert.deepEqual(envOverrides({ PI_CACHE_WARM_SMART_SAVING: "off" }), ["smartSaving"]);
});
