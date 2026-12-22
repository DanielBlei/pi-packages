/**
 * Cost measurements for the paths that run constantly: how long the extension
 * takes to load, what one permission decision costs, what one idle poll of the
 * background-ask mailbox costs. Then the two slow kinds of command (python not
 * seen before, a very long line) and the source lines per folder, to watch growth.
 *
 * Prints a table and never fails on a threshold — `tests/unit/perf.test.ts`
 * holds the budget. Run: `npm run bench`.
 *
 * The counters come from `extensions/perf.ts`, which is off until
 * `enablePerfCounting()`; every count is one extra call on the measured path.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeSandbox, restoreBell, startPi, type Harness } from "../tests/mocks/pi.ts";
import { countersSnapshot, counter, counterTotal, enablePerfCounting, resetCounters } from "../extensions/perf.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(PACKAGE_ROOT, "extensions", "index.ts");
/** Idle polls per measurement: the heartbeat writes only on some of them. */
const TICKS = 20;

/** Milliseconds to import the extension entry in a fresh process (the harness included). */
function coldImportMs(): number {
	const script = `const t = performance.now(); await import(${JSON.stringify(ENTRY)}); console.log((performance.now() - t).toFixed(1));`;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
	return Number(out.trim());
}

/** Median milliseconds to judge `count` commands, each one new: python verdicts are cached by script. */
async function judgeMs(pi: Harness, count: number, command: (i: number) => string): Promise<string> {
	const times: number[] = [];
	for (let i = 0; i < count; i++) {
		const started = performance.now();
		const { blocked } = await pi.tool("bash", { command: command(i) });
		times.push(performance.now() - started);
		if (blocked) throw new Error(`bench: this command should run unasked: ${command(i).slice(0, 60)}`);
	}
	return times.sort((a, b) => a - b)[count >> 1].toFixed(0);
}

/** Lines of TypeScript under `extensions/`, per folder, largest first. */
function sourceLines(): Array<[string, number]> {
	const lines = new Map<string, number>();
	for (const file of readdirSync(join(PACKAGE_ROOT, "extensions"), { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts")) continue;
		const folder = file.includes("/") ? file.slice(0, file.indexOf("/")) : "(top level)";
		const count = readFileSync(join(PACKAGE_ROOT, "extensions", file), "utf8").split("\n").length - 1;
		lines.set(folder, (lines.get(folder) ?? 0) + count);
	}
	return [...lines].sort((a, b) => b[1] - a[1]);
}

function row(label: string, values: Array<[string, number | string]>): void {
	const parts = values.map(([name, value]) => `${name}=${value}`);
	console.log(`  ${label.padEnd(28)} ${parts.join("  ")}`);
}

function table(label: string): void {
	const snapshot = countersSnapshot();
	console.log(`\n${label}`);
	if (snapshot.length === 0) {
		console.log("  (nothing counted)");
		return;
	}
	for (const [name, count] of snapshot) console.log(`  ${name.padEnd(18)} ${String(count).padStart(6)}`);
	console.log(`  ${"total".padEnd(18)} ${String(counterTotal()).padStart(6)}`);
}

async function main(): Promise<void> {
	console.log("pi-keeper bench");

	// 1. Load cost. Import the entry alone: tests/mocks/pi.ts would pull the harness in too.
	const cold = coldImportMs();
	row("cold import (entry)", [["ms", cold.toFixed(0)]]);

	// 2. One permission decision, and one idle mailbox poll, through the same mock the tests use.
	const sandbox = makeSandbox();
	const pi = await startPi({ sandbox });
	try {
		await pi.session();
		await pi.prompt("bench");

		enablePerfCounting();
		resetCounters();
		await pi.tool("read", { path: join(sandbox.cwd, "bench.txt") });
		const decisionTotal = counterTotal();
		const rulesSyncs = counter("projectSync");
		const decisionFs = counter("fs");
		table("one tool call that needs no dialog (read inside the project)");
		row("decision cost", [
			["fsCalls", decisionFs],
			["rulesSyncs", rulesSyncs],
			["counted", decisionTotal],
		]);

		resetCounters();
		for (let i = 0; i < TICKS; i++) pi.pollAsks();
		const tickTotal = counterTotal();
		table(`idle mailbox polls (${TICKS})`);
		row("per poll", [
			["fsCalls", (counter("fs") / TICKS).toFixed(1)],
			["counted", (tickTotal / TICKS).toFixed(1)],
		]);

		enablePerfCounting(false);
		console.log("\nslow kinds of command");
		row("new python script", [["ms", await judgeMs(pi, 9, (i) => `python3 -c 'print(${i})'`)]]);
		row("200 chained commands", [["ms", await judgeMs(pi, 5, (i) => `echo ${i}; ${"ls; ".repeat(199)}`)]]);

		const folders = sourceLines();
		console.log("\nsource lines");
		for (const [folder, count] of folders) row(folder, [["lines", count]]);
		row("total", [["lines", folders.reduce((sum, [, count]) => sum + count, 0)]]);
	} finally {
		enablePerfCounting(false);
		await pi.shutdown();
		sandbox.cleanup();
		restoreBell();
	}
}

await main();
