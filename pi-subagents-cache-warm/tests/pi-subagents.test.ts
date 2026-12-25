// Contract with the real pi-subagents (a dev dependency, pinned to the version
// the extension was written against), loaded into a real pi session next to
// this extension (see pi-host.ts).
//
// No subagent process is spawned: the test emits `subagent:async-started` and
// `subagent:async-complete` with the payloads pi-subagents' own spawner and
// result watcher send, and pi-subagents' real handlers turn them into the
// state its `status` RPC reports. Delivery of the result message is
// pi-subagents' own; the wake-up turn is sent the same way it sends it.

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { activeIdsFromReply, ACTIVE_STATES } from "../extensions/subagents.ts";
import { CACHE_EXPIRES_MS, type Host, promptOf, sleep, startPi, subagentsDir } from "./pi-host.ts";

const skip = subagentsDir() ? false : "pi-subagents is not installed (npm install)";

/** The `subagent:async-started` payload pi-subagents' async spawner emits (fields it reads). */
function started(host: Host, id: string, sessionId = host.sessionId) {
	return {
		lifecycleArtifactVersion: 1,
		id,
		pid: process.pid,
		sessionId,
		mode: "single",
		agent: "worker",
		description: "worker",
		agents: ["worker"],
		chain: ["worker"],
		chainStepCount: 1,
		cwd: host.agentDir,
		asyncDir: join(host.agentDir, "subagents-tmp", "async-subagent-runs", id),
	};
}

/** The `subagent:async-complete` payload of pi-subagents' result watcher: the result file plus `runId`. */
function complete(host: Host, id: string, outcome: Record<string, unknown>) {
	return { id, sessionId: host.sessionId, agent: "worker", ...outcome, runId: id, triggerTurn: true };
}

async function status(host: Host): Promise<any> {
	const requestId = `t-${Math.random().toString(36).slice(2)}`;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("pi-subagents did not answer status")), 2_000);
		host.bus.on(`subagents:rpc:v1:reply:${requestId}`, (reply: unknown) => {
			clearTimeout(timer);
			resolve(reply);
		});
		host.bus.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "status", params: {} });
	});
}

test("pi-subagents' status reply has the shape the extension reads, through start, finish, failure and timeout", { skip }, async () => {
	const host = await startPi({ subagents: true });
	try {
		await host.prompt("hello");
		assert.deepEqual(activeIdsFromReply(await status(host)), [], "no runs yet");

		for (const id of ["ok", "failed", "timeout"]) host.bus.emit("subagent:async-started", started(host, id));
		const reply = await status(host);
		assert.equal(reply.success, true);
		const runs = reply.data.asyncSnapshot.runs;
		assert.deepEqual(runs.map((r: any) => r.id).sort(), ["failed", "ok", "timeout"]);
		for (const run of runs) assert.ok(ACTIVE_STATES.has(run.state), `a just-started run is active, got ${run.state}`);
		assert.deepEqual(activeIdsFromReply(reply)?.sort(), ["failed", "ok", "timeout"]);

		host.bus.emit("subagent:async-complete", complete(host, "ok", { success: true, state: "complete" }));
		host.bus.emit("subagent:async-complete", complete(host, "failed", { success: false }));
		host.bus.emit("subagent:async-complete", complete(host, "timeout", { success: false, timedOut: true }));
		const after = await status(host);
		const states = Object.fromEntries(after.data.asyncSnapshot.runs.map((r: any) => [r.id, r.state]));
		for (const [id, state] of Object.entries(states)) {
			assert.ok(!ACTIVE_STATES.has(state as string), `${id} counts as finished, got ${state}`);
		}
		assert.deepEqual(activeIdsFromReply(after), []);
	} finally {
		await host.dispose();
	}
});

test("pi-subagents ignores another session's run, and so does the extension", { skip }, async () => {
	const host = await startPi({ subagents: true });
	try {
		await host.prompt("hello");
		host.bus.emit("subagent:async-started", started(host, "elsewhere", "another-session"));
		assert.deepEqual(activeIdsFromReply(await status(host)), []);
		await sleep(2_500);
		assert.equal(host.forcedWarms().length, 0);
	} finally {
		await host.dispose();
	}
});

for (const persist of [false, true])
	test(`with the real pi-subagents (${persist ? "saved" : "in-memory"} session): forced warms while its run is active, none after it finishes`, {
		skip,
	}, async () => {
		const host = await startPi({ subagents: true, persist });
		try {
			assert.equal(host.sessionId.endsWith(".jsonl"), persist);
			await host.prompt("start a subagent");
			const promptBefore = promptOf(host.assistants().at(-1).message.usage);
			host.bus.emit("subagent:async-started", started(host, "r1"));

			await host.waitFor(() => host.forcedWarms().length >= 2, "two forced warms");
			for (const warm of host.forcedWarms()) assert.ok(warm.usage.cacheRead >= 0.9 * promptBefore);
			await host.command("status");
			const report = host.messages().at(-1) ?? "";
			assert.match(report, /subagents {5}1 active — from pi-subagents status/, report);

			host.bus.emit("subagent:async-complete", complete(host, "r1", { success: true, state: "complete" }));
			await host.waitFor(() => host.status() === undefined, "the status line to clear");
			const warmsAtFinish = host.forcedWarms().length;
			await host.wake("subagent r1 finished");
			const wake = host.assistants().at(-1).message.usage;
			assert.ok(wake.cacheRead / promptOf(wake) >= 0.9, `wake-up turn read ${JSON.stringify(wake)}`);
			assert.ok(
				host.messages().some((m) => m.startsWith("Cache kept warm")),
				host.messages().join("\n"),
			);

			await sleep(CACHE_EXPIRES_MS + 1_000);
			assert.ok(host.forcedWarms().length <= warmsAtFinish + 1, "at most a warm already in flight at the finish");
			assert.equal(host.allWarms().length, host.forcedWarms().length, "pi sent none of its own");
		} finally {
			await host.dispose();
		}
	});

test("with the real pi-subagents: smart saving stops all warming before it costs a miss, until the next turn", { skip }, async () => {
	// Expensive cache reads: at 20k tokens a warm is ≈ $0.024, a miss ≈ $0.051,
	// so two warms fit under it and a third would not.
	const host = await startPi({ subagents: true, model: { cost: { input: 3, output: 15, cacheRead: 1.2, cacheWrite: 3.75 } } });
	try {
		await host.prompt("start a subagent");
		host.bus.emit("subagent:async-started", started(host, "r1"));
		const stopped = () => host.notices.filter((n) => n.message.includes("stopped warming to save money"));

		await host.waitFor(() => stopped().length === 1, "the smart-saving warning");
		assert.equal(stopped()[0].type, "warning");
		assert.equal(host.forcedWarms().length, 2);
		assert.equal(host.status(), undefined);
		await sleep(CACHE_EXPIRES_MS + 1_000);
		assert.equal(host.allWarms().length, 2, "neither the extension nor pi warms again");

		// The run is still active: the next real turn resets the budget.
		await host.prompt("how is it going?");
		await host.waitFor(() => stopped().length === 2, "a second stop after the reset");
		assert.equal(host.forcedWarms().length, 4);
	} finally {
		await host.dispose();
	}
});
