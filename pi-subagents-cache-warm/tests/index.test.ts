// Drives the extension through a mock pi: session start, a real turn, a
// subagent start, pi's warming decisions, warm usage entries, and the
// wake-up turn.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import cacheWarm, { parseArgs } from "../extensions/index.ts";
import { answerStatus, TestBus } from "./bus.ts";

type Handler = (event: any, ctx: any) => unknown;

class Harness {
	readonly bus = new TestBus();
	readonly handlers = new Map<string, Handler[]>();
	readonly commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	readonly notices: { message: string; type?: string }[] = [];
	status: string | undefined;
	entries: any[] = [];
	idle = true;
	mode = "interactive";
	/** Answers for ctx.ui.select, in order (RPC hosts). */
	selections: (string | undefined)[] = [];
	/** Keys sent to a ctx.ui.custom component, in order (the TUI panel). */
	keys: string[] = [];
	/** The last frame the custom component rendered. */
	frame: string[] = [];
	settings: Record<string, unknown> = { cacheWarming: "idle", notices: { cacheWarming: false } };
	model: any = { provider: "anthropic", id: "claude-test", promptCache: { short: 300, long: 3600 } };
	private counter = 0;

	constructor() {
		// Settings saved by an earlier test must not leak into this one.
		rmSync(join(agentDir, "pi-subagents-cache-warm.json"), { force: true });
		const pi = {
			events: this.bus,
			on: (name: string, handler: Handler) => {
				const list = this.handlers.get(name) ?? [];
				list.push(handler);
				this.handlers.set(name, list);
			},
			registerCommand: (name: string, options: any) => this.commands.set(name, options),
			getSettings: () => this.settings,
		};
		cacheWarm(pi as any);
	}

	get ctx(): any {
		const harness = this;
		return {
			hasUI: true,
			mode: this.mode,
			model: this.model,
			isIdle: () => this.idle,
			sessionManager: {
				getBranch: () => this.entries,
				getSessionId: () => "s1",
			},
			ui: {
				notify: (message: string, type?: string) => this.notices.push({ message, type }),
				setStatus: (_key: string, text: string | undefined) => {
					this.status = text;
				},
				theme: { fg: (color: string, text: string) => `<${color}>${text}</${color}>`, bold: (text: string) => `<b>${text}</b>` },
				select: async () => harness.selections.shift(),
				custom: (factory: any) =>
					new Promise<void>((resolve) => {
						const tui = { requestRender: () => undefined };
						const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
						const component = factory(tui, theme, {}, () => resolve());
						for (const key of harness.keys) {
							component.handleInput(key);
							harness.frame = component.render(120);
						}
					}),
			},
		};
	}

	async fire(name: string, event: any = {}): Promise<unknown> {
		let result: unknown;
		for (const handler of this.handlers.get(name) ?? []) result = await handler({ type: name, ...event }, this.ctx);
		return result;
	}

	/** A real turn: turn_start, an assistant message with this usage, message_end. */
	async realTurn(usage: { input: number; cacheRead: number; cacheWrite: number }): Promise<void> {
		this.idle = false;
		await this.fire("turn_start");
		const message = { role: "assistant", usage: { ...usage, cost: { total: 0.1 } } };
		this.entries.push({ type: "message", id: `m${++this.counter}`, message });
		await this.fire("message_end", { message });
		this.idle = true;
	}

	/** What pi's CacheWarmer would ask before a refresh; returns our override, if any. */
	decision(piAction: "warm" | "stop" = "stop"): Promise<unknown> {
		return this.fire("cache_warming_decision", { warmCost: 0.006, missCost: 0.075, continuationProbability: 0.15, action: piAction });
	}

	/** pi recording a refresh it sent. */
	warmEntry(cacheRead: number, total = 0.004): void {
		this.entries.push({
			type: "usage",
			id: `w${++this.counter}`,
			kind: "cache_warm",
			note: "extension override",
			usage: { input: 5, output: 1, cacheRead, cacheWrite: 0, cost: { total } },
		});
	}

	messages(): string[] {
		return this.notices.map((notice) => notice.message);
	}
}

let agentDir: string;
test.before(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-cache-warm-index-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_CACHE_WARM_MODE;
	delete process.env.PI_CACHE_WARM_CAP_MIN;
	delete process.env.PI_CACHE_RETENTION;
});
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

test("forces warms while a subagent runs, then reports the kept cache at the wake-up turn", async () => {
	const h = new Harness();
	let runs = [{ id: "r1", state: "running" }];
	answerStatus(h.bus, () => runs);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });

	assert.deepEqual(await h.decision("stop"), { action: "warm" });
	assert.match(h.status ?? "", /^cache warm · 1 subagent · 0 warms/);

	h.warmEntry(20_150);
	assert.deepEqual(await h.decision("stop"), { action: "warm" });
	assert.ok(
		h.messages().some((m) => m.startsWith("Cache warmed for 1 subagent: $0.004, read 100%")),
		h.messages().join("\n"),
	);

	runs = [{ id: "r1", state: "complete" }];
	h.warmEntry(20_150);
	h.bus.emit("subagent:async-complete", { runId: "r1", success: true });
	assert.equal(h.status, undefined, "status line clears when no subagent runs");

	await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
	const summary = h.messages().find((m) => m.startsWith("Cache kept warm"));
	assert.equal(summary, "Cache kept warm: 2 warms $0.008, read 97% from cache, avoided ≈ $0.075 miss");

	// No subagent any more: pass, pi decides.
	assert.equal(await h.decision("stop"), undefined);
});

test("passes when no subagent runs, while streaming, or in off mode", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => []);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.equal(await h.decision(), undefined);

	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	h.idle = false;
	assert.equal(await h.decision(), undefined, "RPC says none running and the agent is busy");
	h.idle = true;

	await h.commands.get("subagents-cache-warm")!.handler("off", h.ctx);
	assert.equal(await h.decision(), undefined);
	assert.match(h.messages().at(-1) ?? "", /^Saved mode off\n\nmode {10}off — pi decides alone$/m);
});

test("falls back to start events when pi-subagents' status RPC does not answer", async () => {
	const h = new Harness();
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.equal(await h.decision(), undefined, "nothing known: no forcing");
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	assert.deepEqual(await h.decision(), { action: "warm" });
});

test("a slow provider: a warm entry that comes after the 20s check is not counted as missing", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	for (let round = 0; round < 3; round++) {
		assert.deepEqual(await h.decision(), { action: "warm" }, `round ${round}`);
		t.mock.timers.tick(25_000); // the 20s check finds nothing yet
		h.warmEntry(20_150); // the reply lands after it
	}
	assert.deepEqual(await h.decision(), { action: "warm" });
	assert.equal(h.notices.filter((n) => n.type === "warning").length, 0, h.messages().join("\n"));
});

test("two forced decisions in a row with no usage entry mark the model unconfirmed", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.deepEqual(await h.decision(), { action: "warm" });
	assert.deepEqual(await h.decision(), { action: "warm" }, "one missing entry is tolerated");
	assert.equal(await h.decision(), undefined);
	assert.match(h.notices.find((n) => n.type === "warning")?.message ?? "", /forced warms left no usage record/);
});

test("a settings file that cannot be written is reported, not thrown", async () => {
	const h = new Harness();
	await h.fire("session_start");
	// A directory where the file should be: the rename onto it fails.
	mkdirSync(join(agentDir, "pi-subagents-cache-warm.json"));
	try {
		await h.commands.get("subagents-cache-warm")!.handler("on", h.ctx);
		assert.match(h.messages().at(-1) ?? "", /^Could not save .*pi-subagents-cache-warm\.json: /);
	} finally {
		rmSync(join(agentDir, "pi-subagents-cache-warm.json"), { recursive: true, force: true });
	}
});

test("a warm that missed the cache marks the model unconfirmed and stops forcing", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.deepEqual(await h.decision(), { action: "warm" });
	h.warmEntry(0);
	assert.equal(await h.decision(), undefined);
	const warning = h.notices.find((n) => n.type === "warning");
	assert.match(warning?.message ?? "", /read only 0% of the prompt from cache on anthropic\/claude-test/);
	assert.equal(await h.decision(), undefined, "stays off for the session");
});

test("the cap counts from the last real turn", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.commands.get("subagents-cache-warm")!.handler("cap 10", h.ctx);
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	t.mock.timers.tick(9 * 60_000);
	assert.deepEqual(await h.decision(), { action: "warm" });
	t.mock.timers.tick(60_000);
	assert.equal(await h.decision(), undefined);
	assert.ok(
		h.messages().some((m) => m.startsWith("Cache warming stopped: cap 10m")),
		h.messages().join("\n"),
	);
});

test("a model without a cache lifetime gets the config fix once, when a subagent starts", async () => {
	const h = new Harness();
	h.model = { provider: "openai", id: "gpt-test" };
	await h.fire("session_start");
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	h.bus.emit("subagent:async-started", { id: "r2", sessionId: "s1" });
	const fixes = h.messages().filter((m) => m.includes("is not warmable by pi"));
	assert.equal(fixes.length, 1);
	assert.match(fixes[0], /"openai": \{ "modelOverrides": \{ "gpt-test": \{ "promptCache": \{ "short": 300 \} \}/);
});

test("pi's own warming notice replaces ours, the summary stays", async () => {
	const h = new Harness();
	h.settings = { cacheWarming: "idle", notices: { cacheWarming: true } };
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	await h.decision();
	h.warmEntry(20_150);
	await h.decision();
	assert.equal(h.messages().filter((m) => m.startsWith("Cache warmed")).length, 0);
	await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
	assert.ok(h.messages().some((m) => m.startsWith("Cache kept warm: 1 warm")));
});

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";

test("/subagents-cache-warm-config: the panel cycles a value and saves it at once", async () => {
	const h = new Harness();
	h.mode = "tui";
	await h.fire("session_start");
	// Row 1 mode: subagents → on. Row 4 notices: all → summary. Then close.
	h.keys = [ENTER, DOWN, DOWN, DOWN, ENTER, ESC];
	await h.commands.get("subagents-cache-warm-config")!.handler("", h.ctx);
	const saved = JSON.parse(readFileSync(join(agentDir, "pi-subagents-cache-warm.json"), "utf8"));
	assert.deepEqual(saved, { mode: "on", capMinutes: 30, notices: "summary", smartSaving: true });
	const frame = h.frame.join("\n");
	assert.match(frame, /Mode\s+on/);
	assert.match(frame, /Time cap\s+30m/);
	assert.match(frame, /Notices\s+summary/);
});

test("/subagents-cache-warm-config without a TUI: setting, then value", async () => {
	const h = new Harness();
	h.mode = "rpc";
	await h.fire("session_start");
	h.selections = ["Time cap: 30m", "10m"];
	await h.commands.get("subagents-cache-warm-config")!.handler("", h.ctx);
	assert.equal(JSON.parse(readFileSync(join(agentDir, "pi-subagents-cache-warm.json"), "utf8")).capMinutes, 10);
	assert.match(h.messages().at(-1) ?? "", /^Saved cap 10m \(pi allows up to 30m\)$/);
});

test("/subagents-cache-warm in the TUI brings its own colours, so pi's dimming does not apply", async () => {
	const h = new Harness();
	h.mode = "tui";
	await h.fire("session_start");
	await h.commands.get("subagents-cache-warm")!.handler("", h.ctx);
	const text = h.messages().at(-1) ?? "";
	assert.match(
		text,
		/<accent>mode {10}<\/accent><b><text>subagents<\/text><\/b> <muted>— warm while one of this session's subagents runs<\/muted>/,
	);
	assert.match(text, /<accent>pi warming {4}<\/accent><success>idle<\/success>/);
	h.mode = "rpc";
	await h.commands.get("subagents-cache-warm")!.handler("", h.ctx);
	assert.doesNotMatch(h.messages().at(-1) ?? "", /<accent>/, "plain text outside the TUI");
});

test("notices summary: no per-warm line, the summary stays; off: neither, warnings stay", async () => {
	for (const level of ["summary", "off"] as const) {
		const h = new Harness();
		answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
		await h.fire("session_start");
		await h.commands.get("subagents-cache-warm")!.handler(`notices ${level}`, h.ctx);
		await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
		await h.decision();
		h.warmEntry(20_150);
		await h.decision();
		await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
		assert.equal(h.messages().filter((m) => m.startsWith("Cache warmed")).length, 0, level);
		assert.equal(h.messages().filter((m) => m.startsWith("Cache kept warm")).length, level === "summary" ? 1 : 0, level);
		// An unconfirmed cache is always reported.
		await h.decision();
		h.warmEntry(0);
		await h.decision();
		assert.ok(
			h.notices.some((n) => n.type === "warning" && /read only 0%/.test(n.message)),
			level,
		);
	}
});

test("smart saving: warns once and stops when one more warm would cost as much as a miss", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.commands.get("subagents-cache-warm")!.handler("notices off", h.ctx);
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.deepEqual(await h.decision(), { action: "warm" });
	h.warmEntry(20_150, 0.07); // 0.07 + 0.006 >= 0.075
	assert.deepEqual(await h.decision("warm"), { action: "stop" });
	assert.deepEqual(await h.decision("warm"), { action: "stop" });
	const warnings = h.notices.filter((n) => n.type === "warning");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].message, /stopped warming to save money: spent \$0\.070/);
	assert.equal(h.status, undefined);

	// The next real turn resets it.
	await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
	assert.deepEqual(await h.decision(), { action: "warm" });
});

test("smart saving off keeps forcing past the miss cost", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.commands.get("subagents-cache-warm")!.handler("smart off", h.ctx);
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	await h.decision();
	h.warmEntry(20_150, 0.07);
	assert.deepEqual(await h.decision(), { action: "warm" });
});

test("a failed wake-up turn reports nothing; the retry gets the summary", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	await h.decision();
	h.warmEntry(20_150);
	await h.decision();
	await h.fire("turn_start");
	await h.fire("message_end", { message: { role: "assistant", stopReason: "error", usage: { input: 0, cacheRead: 0, cacheWrite: 0 } } });
	assert.equal(h.messages().filter((m) => m.startsWith("Cache kept warm")).length, 0);
	await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
	assert.equal(h.messages().filter((m) => m.startsWith("Cache kept warm: 1 warm")).length, 1, h.messages().join("\n"));
});

test("a failed warm counts against the model it was sent for, not one selected since", async () => {
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	await h.decision();
	h.warmEntry(0);
	h.model = { provider: "anthropic", id: "other", promptCache: { short: 300 } };
	assert.deepEqual(await h.decision(), { action: "warm" });
	assert.match(h.notices.find((n) => n.type === "warning")?.message ?? "", /on anthropic\/claude-test/);
});

test("a session replaced while pi-subagents answers gets no forcing from the old decision", async () => {
	const h = new Harness();
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	const pending = h.decision();
	await h.fire("session_start");
	assert.equal(await pending, undefined);
	assert.equal(h.status, undefined);
});

test("a decision that answers after the turn ended does not revive forcing", async () => {
	const h = new Harness();
	h.bus.on("subagents:rpc:v1:request", (data) => {
		const { requestId } = data as { requestId: string };
		setTimeout(() => {
			h.bus.emit(`subagents:rpc:v1:reply:${requestId}`, {
				success: true,
				data: { asyncSnapshot: { runs: [{ id: "r1", state: "running" }] } },
			});
		}, 5);
	});
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	const pending = h.decision("stop");
	// The turn ends while pi-subagents is still answering.
	const message = { role: "assistant", usage: { input: 300, cacheRead: 20_200, cacheWrite: 300, cost: { total: 0.1 } } };
	h.entries.push({ type: "message", id: "m-end", message });
	await h.fire("message_end", { message });
	assert.equal(await pending, undefined, "the answer belongs to a window that has ended");
	assert.equal(h.status, undefined, "the stale answer did not revive the status line");
});

test("jobs-changed refreshes the status once per 250ms, not once per event", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const h = new Harness();
	let reads = 0;
	h.bus.on("subagents:rpc:v1:request", (data) => {
		reads += 1;
		const { requestId } = data as { requestId: string };
		h.bus.emit(`subagents:rpc:v1:reply:${requestId}`, {
			success: true,
			data: { asyncSnapshot: { runs: [{ id: "r1", state: "running" }] } },
		});
	});
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	assert.deepEqual(await h.decision(), { action: "warm" });

	const before = reads;
	for (let round = 0; round < 5; round++) h.bus.emit("subagent:jobs-changed", { version: 1 });
	assert.equal(reads, before, "nothing is read before the coalescing window ends");
	t.mock.timers.tick(250);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads, before + 1, "five events cost one status read");
	assert.match(h.status ?? "", /^cache warm · 1 subagent/);
});

test("jobs-changed is ignored while nothing is forced, so browsing costs no status reads", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const h = new Harness();
	let reads = 0;
	h.bus.on("subagents:rpc:v1:request", (data) => {
		reads += 1;
		const { requestId } = data as { requestId: string };
		h.bus.emit(`subagents:rpc:v1:reply:${requestId}`, { success: true, data: { asyncSnapshot: { runs: [] } } });
	});
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.equal(await h.decision(), undefined, "no subagent: nothing is forced");

	const before = reads;
	for (let round = 0; round < 5; round++) h.bus.emit("subagent:jobs-changed", { version: 1 });
	t.mock.timers.tick(250);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads, before, "the status line is not up, so there is nothing to refresh");
});

test("a decision that answers after an errored turn does not revive forcing", async () => {
	const h = new Harness();
	h.bus.on("subagents:rpc:v1:request", (data) => {
		const { requestId } = data as { requestId: string };
		setTimeout(() => {
			h.bus.emit(`subagents:rpc:v1:reply:${requestId}`, {
				success: true,
				data: { asyncSnapshot: { runs: [{ id: "r1", state: "running" }] } },
			});
		}, 5);
	});
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	const pending = h.decision("stop");
	// The request fails while pi-subagents is still answering.
	await h.fire("message_end", { message: { role: "assistant", stopReason: "error", usage: { input: 0, cacheRead: 0, cacheWrite: 0 } } });
	assert.equal(await pending, undefined, "its forcing belongs to the request that failed");
	assert.equal(h.status, undefined, "and no status line comes back");
});

/** Past one 300s cache lifetime plus the watchdog's grace. */
const PAST_WATCHDOG_MS = 331_000;
const NOTIFY_ENTRY = { type: "custom_message", id: "c1", customType: "subagent-notify" };

async function forcedThenStreaming(t: any, entries: any[]): Promise<Harness> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	h.entries.push(...entries);
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	t.mock.timers.tick(270_000);
	assert.deepEqual(await h.decision(), { action: "warm" });
	h.warmEntry(20_150);
	t.mock.timers.tick(200_000);
	h.idle = false;
	await h.fire("turn_start");
	return h;
}

test("a turn that outlasts the watchdog of the last forced warm raises no false alarm", async (t) => {
	const h = await forcedThenStreaming(t, [NOTIFY_ENTRY]);
	t.mock.timers.tick(140_000);
	assert.equal(h.messages().filter((m) => /went silent|stopped warming/.test(m)).length, 0, h.messages().join("\n"));
});

test("the decision after a long turn arms the watchdog again, so a dead warmer is still reported", async (t) => {
	const h = await forcedThenStreaming(t, [NOTIFY_ENTRY]);
	t.mock.timers.tick(140_000);
	await h.fire("message_end", { message: { role: "assistant", usage: { input: 300, cacheRead: 20_200, cacheWrite: 300 } } });
	h.idle = true;
	assert.deepEqual(await h.decision(), { action: "warm" });
	t.mock.timers.tick(PAST_WATCHDOG_MS);
	assert.ok(
		h.messages().some((m) => /went silent[\s\S]*likely pi#10956/.test(m)),
		h.messages().join("\n"),
	);
});

test("a dead warmer with no custom message in context is reported without naming pi#10956", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.deepEqual(await h.decision(), { action: "warm" });
	t.mock.timers.tick(PAST_WATCHDOG_MS);
	const dead = h.messages().find((m) => /went silent/.test(m));
	assert.ok(dead, h.messages().join("\n"));
	assert.doesNotMatch(dead, /10956|PI_CACHE_RETENTION|The context holds/);
});

/** A turn, then the run ends with no subagent: the warmer watch has nothing to guard yet. */
async function settledWithoutSubagents(t: any): Promise<Harness> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	h.entries.push(NOTIFY_ENTRY);
	answerStatus(h.bus, () => []);
	await h.fire("session_start");
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	await h.fire("agent_end");
	return h;
}

function startLater(t: any, h: Harness): string[] {
	t.mock.timers.tick(600_000);
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	t.mock.timers.tick(1);
	return h.messages().filter((m) => /went silent/.test(m));
}

test("a subagent that starts after pi stopped warming is not a dead warmer", async (t) => {
	const h = await settledWithoutSubagents(t);
	t.mock.timers.tick(270_000);
	assert.equal(await h.decision(), undefined);
	assert.deepEqual(startLater(t, h), []);
});

test("a subagent that starts after a turn pi never asked about still reports the silent warmer", async (t) => {
	const h = await settledWithoutSubagents(t);
	assert.equal(startLater(t, h).length, 1, h.messages().join("\n"));
});

test("an idle decision before the last turn says nothing about the warmer after it", async (t) => {
	const h = await settledWithoutSubagents(t);
	t.mock.timers.tick(270_000);
	await h.decision();
	await h.realTurn({ input: 300, cacheRead: 20_200, cacheWrite: 300 });
	assert.equal(startLater(t, h).length, 1, h.messages().join("\n"));
});

test("a decision while the turn still streams does not prove the warmer survived it", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const h = new Harness();
	h.entries.push(NOTIFY_ENTRY);
	answerStatus(h.bus, () => [{ id: "r1", state: "running" }]);
	await h.fire("session_start");
	h.idle = false;
	await h.fire("turn_start");
	t.mock.timers.tick(270_000);
	assert.equal(await h.decision(), undefined);
	h.idle = true;
	h.bus.emit("subagent:async-started", { id: "r1", sessionId: "s1" });
	await h.fire("agent_end");
	t.mock.timers.tick(PAST_WATCHDOG_MS);
	assert.equal(h.messages().filter((m) => /went silent/.test(m)).length, 1, h.messages().join("\n"));
});

const SETTINGS = () => join(agentDir, "pi-subagents-cache-warm.json");

test("a broken settings file is warned about once and never overwritten", async () => {
	const h = new Harness();
	const broken = '{ "mode": "off", }';
	writeFileSync(SETTINGS(), broken);
	await h.fire("session_start");
	const warnings = h.notices.filter((n) => n.type === "warning").map((n) => n.message);
	assert.equal(warnings.length, 1, h.messages().join("\n"));
	assert.match(warnings[0], /pi-subagents-cache-warm\.json is not valid JSON.*defaults \(mode subagents\)/);

	await h.commands.get("subagents-cache-warm")!.handler("notices off", h.ctx);
	assert.match(h.messages().at(-1) ?? "", /^Could not save .*is not valid JSON; fix or delete it/);
	assert.equal(readFileSync(SETTINGS(), "utf8"), broken);
	await h.realTurn({ input: 200, cacheRead: 0, cacheWrite: 20_000 });
	assert.equal(h.messages().filter((m) => /is not valid JSON/.test(m)).length, 2, "the warning and the refused save");

	// Fixed by hand: saving works again in the same session.
	writeFileSync(SETTINGS(), '{ "mode": "off" }');
	await h.commands.get("subagents-cache-warm")!.handler("notices off", h.ctx);
	assert.equal(JSON.parse(readFileSync(SETTINGS(), "utf8")).notices, "off");
});

test("a missing or valid settings file starts without a warning", async () => {
	for (const content of [undefined, "{}", '{ "mode": "off" }']) {
		const h = new Harness();
		if (content !== undefined) writeFileSync(SETTINGS(), content);
		await h.fire("session_start");
		assert.deepEqual(h.notices, [], String(content));
	}
});

test("parseArgs", () => {
	assert.deepEqual(parseArgs("smart off"), { smartSaving: false });
	assert.match(parseArgs("smart maybe") as string, /smart takes on or off/);
	assert.deepEqual(parseArgs(""), {});
	assert.deepEqual(parseArgs("status"), {});
	assert.deepEqual(parseArgs("on cap max notices off"), { mode: "on", capMinutes: 30, notices: "off" });
	assert.deepEqual(parseArgs("subagents cap 15m notices summary"), { mode: "subagents", capMinutes: 15, notices: "summary" });
	assert.match(parseArgs("cap 60") as string, /cap takes 1 to 30 minutes, or max \(pi stops idle warming after 30m\)/);
	assert.match(parseArgs("notices loud") as string, /notices takes all, summary or off/);
	assert.match(parseArgs("loud") as string, /Unknown argument "loud"/);
});
