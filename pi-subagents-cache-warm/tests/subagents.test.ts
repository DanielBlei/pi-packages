import assert from "node:assert/strict"
import test from "node:test"
import { activeIdsFromReply, EVENT_COMPLETE, EVENT_STARTED, SubagentTracker } from "../extensions/subagents.ts"
import { answerStatus, TestBus } from "./bus.ts"

let counter = 0
const ids = () => `req-${++counter}`

test("nothing known: zero runs, source unknown, after the RPC times out", async () => {
	const bus = new TestBus()
	const tracker = new SubagentTracker(bus, () => ["s1"], ids)
	assert.deepEqual(await tracker.active(20), { count: 0, source: "unknown" })
	tracker.dispose()
})

test("events: start adds, complete removes, other sessions are ignored", async () => {
	const bus = new TestBus()
	const changes: string[] = []
	const tracker = new SubagentTracker(bus, () => ["s1"], ids, (kind) => changes.push(kind))
	bus.emit(EVENT_STARTED, { id: "a", sessionId: "s1" })
	bus.emit(EVENT_STARTED, { id: "b", sessionId: "s1" })
	bus.emit(EVENT_STARTED, { id: "x", sessionId: "other" })
	assert.deepEqual(tracker.cached(), { count: 2, source: "events" })
	bus.emit(EVENT_COMPLETE, { runId: "a", success: false })
	assert.deepEqual(await tracker.active(20), { count: 1, source: "events" })
	assert.deepEqual(changes, ["started", "started", "complete"])
	tracker.dispose()
})

test("RPC answer is authoritative and replaces a stale event set", async () => {
	const bus = new TestBus()
	let runs = [
		{ id: "a", state: "running" },
		{ id: "b", state: "failed" },
		{ id: "c", state: "queued" },
	]
	answerStatus(bus, () => runs)
	const tracker = new SubagentTracker(bus, () => ["s1"], ids)
	bus.emit(EVENT_STARTED, { id: "dead", sessionId: "s1" })
	assert.deepEqual(await tracker.active(), { count: 2, source: "rpc" })
	assert.equal(tracker.rpcAvailable, true)
	runs = [{ id: "a", state: "complete" }]
	assert.deepEqual(await tracker.active(), { count: 0, source: "rpc" })
	assert.equal(tracker.cached().count, 0)
	tracker.dispose()
})

test("a run that starts or finishes while the status request is out is not lost", async () => {
	const bus = new TestBus()
	const tracker = new SubagentTracker(bus, () => ["s1"], ids)
	bus.emit(EVENT_STARTED, { id: "old", sessionId: "s1" })
	// pi-subagents answers later; in between, "new" starts and "old" finishes.
	bus.on("subagents:rpc:v1:request", (data) => {
		const { requestId } = data as { requestId: string }
		setTimeout(() => {
			bus.emit(EVENT_STARTED, { id: "new", sessionId: "s1" })
			bus.emit(EVENT_COMPLETE, { runId: "old", sessionId: "s1", success: true })
			// The reply was built before both events.
			bus.emit(`subagents:rpc:v1:reply:${requestId}`, { success: true, data: { asyncSnapshot: { runs: [{ id: "old", state: "running" }] } } })
		}, 5)
	})
	assert.deepEqual(await tracker.active(), { count: 1, source: "rpc" })
	assert.deepEqual(tracker.cached(), { count: 1, source: "events" })
	tracker.dispose()
})

test("pending is not an active state, as in pi-subagents", () => {
	const reply = { success: true, data: { asyncSnapshot: { runs: [{ id: "p", state: "pending" }, { id: "q", state: "queued" }] } } }
	assert.deepEqual(activeIdsFromReply(reply), ["q"])
})

test("RPC reply listeners are removed after each request", async () => {
	const bus = new TestBus()
	answerStatus(bus, () => [])
	const tracker = new SubagentTracker(bus, () => ["s1"], () => "fixed")
	await tracker.active()
	await tracker.active(10)
	assert.equal(bus.listeners("subagents:rpc:v1:reply:fixed"), 0)
	tracker.dispose()
	assert.equal(bus.listeners(EVENT_STARTED), 0)
})

test("activeIdsFromReply: errors and unknown shapes are no answer", () => {
	assert.equal(activeIdsFromReply({ success: false, error: { code: "x" } }), undefined)
	assert.equal(activeIdsFromReply({ success: true, data: {} }), undefined)
	assert.deepEqual(
		activeIdsFromReply({
			success: true,
			data: { asyncSnapshot: { runs: [{ id: "a", state: "paused" }, { id: "b", state: "running" }, { state: "running" }] } },
		}),
		["b"],
	)
})

test("a saved session is named by its file, as pi-subagents does", () => {
	const bus = new TestBus()
	const tracker = new SubagentTracker(bus, () => ["/sessions/a.jsonl", "s1"], ids)
	bus.emit(EVENT_STARTED, { id: "a", sessionId: "/sessions/a.jsonl" })
	bus.emit(EVENT_STARTED, { id: "x", sessionId: "/sessions/other.jsonl" })
	assert.equal(tracker.cached().count, 1)
	bus.emit(EVENT_COMPLETE, { runId: "a", sessionId: "/sessions/a.jsonl" })
	assert.equal(tracker.cached().count, 0)
	tracker.dispose()
})
