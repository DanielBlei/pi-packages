import assert from "node:assert/strict";
import test from "node:test";
import { activeIdsFromReply, EVENT_COMPLETE, EVENT_JOBS, EVENT_STARTED, SubagentTracker } from "../extensions/subagents.ts";
import { answerStatus, TestBus } from "./bus.ts";

let counter = 0;
const ids = () => `req-${++counter}`;

test("nothing known: zero runs, source unknown, after the RPC times out", async () => {
	const bus = new TestBus();
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: ids });
	assert.deepEqual(await tracker.active(20), { count: 0, source: "unknown" });
	tracker.dispose();
});

test("events: start adds, complete removes, other sessions are ignored", async () => {
	const bus = new TestBus();
	const changes: string[] = [];
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: ids, onChange: (kind) => changes.push(kind) });
	bus.emit(EVENT_STARTED, { id: "a", sessionId: "s1" });
	bus.emit(EVENT_STARTED, { id: "b", sessionId: "s1" });
	bus.emit(EVENT_STARTED, { id: "x", sessionId: "other" });
	assert.deepEqual(tracker.cached(), { count: 2, source: "events" });
	bus.emit(EVENT_COMPLETE, { runId: "a", success: false });
	assert.deepEqual(await tracker.active(20), { count: 1, source: "events" });
	assert.deepEqual(changes, ["started", "started", "complete"]);
	tracker.dispose();
});

test("RPC answer is authoritative and replaces a stale event set", async () => {
	const bus = new TestBus();
	let runs = [
		{ id: "a", state: "running" },
		{ id: "b", state: "failed" },
		{ id: "c", state: "queued" },
	];
	answerStatus(bus, () => runs);
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: ids });
	bus.emit(EVENT_STARTED, { id: "dead", sessionId: "s1" });
	assert.deepEqual(await tracker.active(), { count: 2, source: "rpc" });
	assert.equal(tracker.rpcAvailable, true);
	runs = [{ id: "a", state: "complete" }];
	assert.deepEqual(await tracker.active(), { count: 0, source: "rpc" });
	assert.equal(tracker.cached().count, 0);
	tracker.dispose();
});

test("a run that starts or finishes while the status request is out is not lost", async () => {
	const bus = new TestBus();
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: ids });
	bus.emit(EVENT_STARTED, { id: "old", sessionId: "s1" });
	// pi-subagents answers later; in between, "new" starts and "old" finishes.
	bus.on("subagents:rpc:v1:request", (data) => {
		const { requestId } = data as { requestId: string };
		setTimeout(() => {
			bus.emit(EVENT_STARTED, { id: "new", sessionId: "s1" });
			bus.emit(EVENT_COMPLETE, { runId: "old", sessionId: "s1", success: true });
			// The reply was built before both events.
			bus.emit(`subagents:rpc:v1:reply:${requestId}`, {
				success: true,
				data: { asyncSnapshot: { runs: [{ id: "old", state: "running" }] } },
			});
		}, 5);
	});
	assert.deepEqual(await tracker.active(), { count: 1, source: "rpc" });
	assert.deepEqual(tracker.cached(), { count: 1, source: "events" });
	tracker.dispose();
});

test("pending is not an active state, as in pi-subagents", () => {
	const reply = {
		success: true,
		data: {
			asyncSnapshot: {
				runs: [
					{ id: "p", state: "pending" },
					{ id: "q", state: "queued" },
				],
			},
		},
	};
	assert.deepEqual(activeIdsFromReply(reply), ["q"]);
});

test("RPC reply listeners are removed after each request", async () => {
	const bus = new TestBus();
	answerStatus(bus, () => []);
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: () => "fixed" });
	await tracker.active();
	await tracker.active(10);
	assert.equal(bus.listeners("subagents:rpc:v1:reply:fixed"), 0);
	tracker.dispose();
	assert.equal(bus.listeners(EVENT_STARTED), 0);
});

test("activeIdsFromReply: errors and unknown shapes are no answer", () => {
	assert.equal(activeIdsFromReply({ success: false, error: { code: "x" } }), undefined);
	assert.equal(activeIdsFromReply({ success: true, data: {} }), undefined);
	assert.deepEqual(
		activeIdsFromReply({
			success: true,
			data: { asyncSnapshot: { runs: [{ id: "a", state: "paused" }, { id: "b", state: "running" }, { state: "running" }] } },
		}),
		["b"],
	);
});

test("jobs-changed is forwarded to the caller and stops after dispose", () => {
	const bus = new TestBus();
	let changes = 0;
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: ids, onJobsChanged: () => (changes += 1) });
	bus.emit(EVENT_JOBS, { version: 1 });
	bus.emit(EVENT_JOBS, { version: 1 });
	assert.equal(changes, 2);
	tracker.dispose();
	bus.emit(EVENT_JOBS, { version: 1 });
	assert.equal(changes, 2);
	assert.equal(bus.listeners(EVENT_JOBS), 0);
});

test("dispose ends a request that is still out, without waiting for its timeout", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const bus = new TestBus();
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["s1"], makeId: () => "out" });
	// The mocked 5s timer never fires: settling proves dispose cancelled it.
	const settled = Promise.race([
		tracker.active(5_000),
		new Promise<"still pending">((resolve) => setImmediate(() => resolve("still pending"))),
	]);
	tracker.dispose();
	assert.deepEqual(await settled, { count: 0, source: "unknown" }, "resolved without waiting for the timeout");
	assert.equal(bus.listeners("subagents:rpc:v1:reply:out"), 0);
	t.mock.timers.reset();
});

test("an unnamed session keeps counting its runs: a warm is cheaper than a miss", async () => {
	const bus = new TestBus();
	// getSessionFile and getSessionId both threw, as after a shutdown.
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => [], makeId: ids });
	bus.emit(EVENT_STARTED, { id: "a", sessionId: "/sessions/other.jsonl" });
	assert.equal(tracker.cached().count, 1);
	tracker.dispose();
});

test("a saved session is named by its file, as pi-subagents does", () => {
	const bus = new TestBus();
	const tracker = new SubagentTracker({ events: bus, sessionIds: () => ["/sessions/a.jsonl", "s1"], makeId: ids });
	bus.emit(EVENT_STARTED, { id: "a", sessionId: "/sessions/a.jsonl" });
	bus.emit(EVENT_STARTED, { id: "x", sessionId: "/sessions/other.jsonl" });
	assert.equal(tracker.cached().count, 1);
	bus.emit(EVENT_COMPLETE, { runId: "a", sessionId: "/sessions/a.jsonl" });
	assert.equal(tracker.cached().count, 0);
	tracker.dispose();
});
