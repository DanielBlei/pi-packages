// The extension inside a real pi session (see pi-host.ts): pi's own
// CacheWarmer asks it, sends the warms and records them. pi-subagents is
// replaced by a stub that answers its status RPC; pi-subagents.test.ts loads
// the real one.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { CACHE_EXPIRES_MS, type Host, promptOf, sleep, startPi } from "./pi-host.ts";

/** Stand-in for pi-subagents: answers `status` with the given runs. */
function stubSubagents(host: Host, runs: () => { id: string; state: string }[]): void {
	host.bus.on("subagents:rpc:v1:request", (data: any) => {
		if (data?.method !== "status") return;
		host.bus.emit(`subagents:rpc:v1:reply:${data.requestId}`, {
			version: 1,
			requestId: data.requestId,
			method: "status",
			success: true,
			data: { asyncSnapshot: { runs: runs() } },
		});
	});
}

function startRun(host: Host, id = "r1"): void {
	host.bus.emit("subagent:async-started", { id, sessionId: host.sessionId, mode: "single", agent: "worker", agents: ["worker"] });
}

function finishRun(host: Host, id = "r1"): void {
	host.bus.emit("subagent:async-complete", { id, runId: id, sessionId: host.sessionId, success: true, state: "complete" });
}

test("control: with the extension off, pi does not warm an idle 20k prompt and the wake-up turn misses", async () => {
	const host = await startPi({ config: { mode: "off" } });
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		await sleep(CACHE_EXPIRES_MS + 1_500);
		assert.equal(host.allWarms().length, 0, "pi alone declines: 0.15 × miss − warm is below its $0.05 bar");
		await host.wake("subagent r1 finished");
		const wake = host.assistants().at(-1).message.usage;
		assert.equal(wake.cacheRead, 0, "the cache expired while waiting");
		assert.ok(wake.cacheWrite >= 20_000, `full cache write, got ${JSON.stringify(wake)}`);
	} finally {
		await host.dispose();
	}
});

test("forces pi's own warms while a subagent runs; the wake-up turn hits; warming stops after", async () => {
	const host = await startPi();
	let runs = [{ id: "r1", state: "running" }];
	try {
		stubSubagents(host, () => runs);
		await host.prompt("start a subagent");
		const promptBefore = promptOf(host.assistants().at(-1).message.usage);
		const messagesBefore = host.entries().filter((e) => e.type === "message").length;
		startRun(host);

		// Outlast the provider's cache lifetime several times over.
		await host.waitFor(() => host.forcedWarms().length >= 3, "three forced warms");
		await sleep(CACHE_EXPIRES_MS);
		for (const warm of host.forcedWarms()) {
			assert.ok(warm.usage.cacheRead >= 0.9 * promptBefore, `warm read ${warm.usage.cacheRead} of ${promptBefore}`);
			assert.equal(warm.usage.output, 1);
		}
		// Warms are usage entries only: no messages were added to the conversation.
		assert.equal(host.entries().filter((e) => e.type === "message").length, messagesBefore);
		assert.match(host.status() ?? "", /^cache warm · 1 subagent · \d+ warms? \$/);
		assert.ok(
			host.messages().some((m) => /^Cache warmed for 1 subagent: \$0\.00\d+, read 99%/.test(m)),
			host.messages().join("\n"),
		);

		runs = [{ id: "r1", state: "complete" }];
		finishRun(host);
		assert.equal(host.status(), undefined, "status line clears when the last subagent finishes");
		const warmsAtFinish = host.forcedWarms().length;

		await host.wake("subagent r1 finished");
		const wake = host.assistants().at(-1).message.usage;
		assert.ok(wake.cacheRead / promptOf(wake) >= 0.9, `wake-up turn read ${JSON.stringify(wake)}`);
		const summary = host.messages().find((m) => m.startsWith("Cache kept warm"));
		assert.match(summary ?? "", /^Cache kept warm: \d+ warms \$0\.\d{3,}, read 9\d% from cache, avoided ≈ \$0\.\d{3,} miss$/);

		// No subagent any more: pi decides on its own and declines.
		await sleep(CACHE_EXPIRES_MS + 1_000);
		assert.equal(host.forcedWarms().length, warmsAtFinish, "no forced warm after the subagent finished");
		assert.equal(host.allWarms().length, warmsAtFinish, "and pi sent none of its own");

		// The repo's session-file check agrees, run on these real entries.
		if (spawnSync("jq", ["--version"]).status === 0) {
			const file = join(host.agentDir, "session.jsonl");
			writeFileSync(
				file,
				host
					.entries()
					.map((e) => JSON.stringify(e))
					.join("\n"),
			);
			const check = spawnSync(join(import.meta.dirname, "..", "scripts", "e2e-check.sh"), [file], { encoding: "utf8" });
			assert.equal(check.status, 0, check.stdout + check.stderr);
		}
	} finally {
		await host.dispose();
	}
});

test("a gateway that bills warms without serving them from cache is caught after one warm", async () => {
	const host = await startPi({ warmsMissCache: true });
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		await host.waitFor(() => host.forcedWarms().length >= 1, "the first forced warm");
		await host.waitFor(() => host.notices.some((n) => n.type === "warning"), "the unconfirmed warning");
		assert.match(host.notices.find((n) => n.type === "warning")!.message, /read only 0% of the prompt from cache on fake\/fake-model/);
		await sleep(CACHE_EXPIRES_MS + 1_000);
		assert.equal(host.forcedWarms().length, 1, "no more forced warms for that model");
		assert.equal(host.status(), undefined);
	} finally {
		await host.dispose();
	}
});

test("a model without a pi cache lifetime is never warmed and gets the config fix", async () => {
	const host = await startPi({ model: { promptCache: undefined } });
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		startRun(host, "r2");
		await sleep(2_000);
		assert.equal(host.requests.filter((r) => r.warm).length, 0, "pi never asks for a model without promptCache");
		const fixes = host.messages().filter((m) => m.includes("is not warmable by pi"));
		assert.equal(fixes.length, 1, host.messages().join("\n"));
		assert.match(fixes[0], /models\.json/);
		assert.match(fixes[0], /"fake": \{ "modelOverrides": \{ "fake-model": \{ "promptCache": \{ "short": 300 \} \}/);
	} finally {
		await host.dispose();
	}
});

test("the printed models.json fix makes pi warm that model", async () => {
	const first = await startPi({ model: { promptCache: undefined } });
	let fix: unknown;
	try {
		stubSubagents(first, () => [{ id: "r1", state: "running" }]);
		await first.prompt("hello");
		startRun(first);
		const notice = first.messages().find((m) => m.includes("is not warmable by pi")) ?? "";
		const line = notice.split("\n").find((l) => l.trim().startsWith('{ "providers"')) ?? "";
		// The real lifetime would make pi wait 4.5 minutes; shorten it for the test.
		fix = JSON.parse(line.replace('"short": 300', '"short": 11'));
	} finally {
		await first.dispose();
	}
	const host = await startPi({ model: { promptCache: undefined }, modelsJson: fix });
	try {
		assert.deepEqual(host.session.model?.promptCache, { short: 11 }, "pi applied the override");
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		await host.waitFor(() => host.forcedWarms().length >= 1, "a forced warm after the fix");
		assert.equal(host.messages().filter((m) => m.includes("is not warmable by pi")).length, 0);
	} finally {
		await host.dispose();
	}
});

test("with pi's own cacheWarming notice on, ours is skipped and the summary stays", async () => {
	const host = await startPi({ settings: { notices: { cacheWarming: true } } });
	let runs = [{ id: "r1", state: "running" }];
	try {
		stubSubagents(host, () => runs);
		await host.prompt("start a subagent");
		startRun(host);
		await host.waitFor(() => host.forcedWarms().length >= 2, "two forced warms");
		runs = [];
		finishRun(host);
		await host.wake("subagent r1 finished");
		assert.equal(host.messages().filter((m) => m.startsWith("Cache warmed for")).length, 0);
		assert.ok(
			host.messages().some((m) => m.startsWith("Cache kept warm")),
			host.messages().join("\n"),
		);
	} finally {
		await host.dispose();
	}
});

test("/subagents-cache-warm off in a running session stops forcing at pi's next decision", async () => {
	const host = await startPi();
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		await host.waitFor(() => host.forcedWarms().length >= 1, "a forced warm");
		await host.command("off");
		const warms = host.forcedWarms().length;
		await sleep(CACHE_EXPIRES_MS + 1_000);
		assert.ok(host.forcedWarms().length <= warms + 1, "at most a warm already in flight");
		assert.equal(host.status(), undefined);
	} finally {
		await host.dispose();
	}
});

test("Claude through a gateway baseUrl keeps pi's cache lifetime, so it stays warmable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-cache-warm-gw-"));
	try {
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({ providers: { anthropic: { baseUrl: "https://gateway.example.com/anthropic" } } }),
		);
		const runtime: any = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
		const models = runtime.getModels("anthropic");
		assert.ok(models.length > 0);
		for (const model of models) {
			assert.equal(model.baseUrl, "https://gateway.example.com/anthropic");
			assert.equal(model.promptCache?.short, 300, `${model.id} lost its cache lifetime`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("e2e-check.sh fails, not passes, on a file it cannot read", {
	skip: spawnSync("jq", ["--version"]).status === 0 ? false : "jq is not installed",
}, () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-cache-warm-e2e-"));
	try {
		const file = join(dir, "broken.jsonl");
		writeFileSync(file, '{"type":"message"\nnot json\n');
		const check = spawnSync(join(import.meta.dirname, "..", "scripts", "e2e-check.sh"), [file], { encoding: "utf8" });
		assert.equal(check.status, 1, check.stdout + check.stderr);
		assert.match(check.stderr, /could not read .* as a session file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi#10956: a turn_end handler plus a custom message in context kills pi's warmer; we detect and name it", async () => {
	// The production kill, reproduced deterministically: pi-subagents always
	// registers a turn_end handler, and its wake-up notify puts a custom message
	// in the context. pi then re-projects after every turn, the warmer's
	// identity check fails, and no warming decision is ever asked.
	const host = await startPi({ turnEndHandler: true });
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		// The wake-up turn leaves subagent-notify in the context.
		await host.wake("subagent r1 finished");
		startRun(host);
		await host.waitFor(() => host.session.isIdle, "the run to settle");
		// No notice at run end: the risk shows in the status only, and the one
		// warning comes when pi's first refresh was due and stayed silent.
		assert.ok(!host.messages().some((m) => /idle warming is dead/.test(m)), host.messages().join("\n---\n"));
		// Through the time pi's first refresh was due plus the slack: no warm,
		// and the confirmation naming the model and the likely cause.
		await sleep(1_000 + 30_000 + 2_000);
		assert.equal(host.allWarms().length, 0, "pi's warmer is dead, so nothing is warmed");
		assert.ok(
			host.messages().some((m) => /went silent on fake\/fake-model/.test(m) && /likely pi#10956/.test(m)),
			host.messages().join("\n---\n"),
		);
		// A miss after the silent wait carries the one-line cause.
		await host.wake("subagent r1 finished again");
		assert.ok(
			host.messages().some((m) => /Cache miss cause: pi's warmer stopped silently/.test(m)),
			host.messages().join("\n---\n"),
		);
		// Once per idle window: a later run end adds no further warnings (and
		// that turn's own request revives pi's warmer, which latches it healthy
		// for the session).
		await sleep(1_000);
		assert.equal(host.messages().filter((m) => /went silent/.test(m)).length, 1);
	} finally {
		await host.dispose();
	}
});

test("a healthy warmer clears the risk at its first decision; the confirmation never comes", async () => {
	// The same doomed-looking context, but without a turn_end handler pi's
	// warmer stays alive. Its first decision clears the risk and latches the
	// warmer healthy for the session — which is also what happens when a pi
	// release fixes pi#10956.
	const host = await startPi({});
	try {
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		startRun(host);
		await host.wake("subagent r1 finished");
		await host.waitFor(() => host.allWarms().length > 0, "the first forced warm");
		// The decision cleared the silence timer, so a short grace proves no
		// warning ever comes on a healthy warmer.
		await sleep(4_000);
		assert.ok(!host.messages().some((m) => /went silent|idle warming is dead/.test(m)), host.messages().join("\n---\n"));
		assert.ok(host.allWarms().length > 0, "warming continued");
	} finally {
		await host.dispose();
	}
});

test("the long tier needs no warmer: nothing is armed, nothing reported, status says not needed", async () => {
	const host = await startPi({ model: { promptCache: { short: 11, long: 3_600 } }, settings: { cacheWarming: "idle" } } as any);
	try {
		process.env.PI_CACHE_RETENTION = "long";
		stubSubagents(host, () => [{ id: "r1", state: "running" }]);
		await host.prompt("start a subagent");
		await host.wake("subagent r1 finished");
		startRun(host);
		await sleep(3_000);
		assert.ok(!host.messages().some((m) => /idle warming is dead|went silent/.test(m)), host.messages().join("\n---\n"));
		await host.command("status");
		assert.match(host.messages().at(-1) ?? "", /pi warming {4}idle — not needed — cache lifetime 60m outlasts pi's 30m idle limit/);
		assert.doesNotMatch(host.messages().at(-1) ?? "", /allows no forced warm/);
	} finally {
		delete process.env.PI_CACHE_RETENTION;
		await host.dispose();
	}
});
