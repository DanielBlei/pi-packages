/** The lock two packages share (docs/adr/0003-beside-pi-keeper.md). The second copy is the same file loaded again. */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

type Lock = typeof import("../../extensions/dialog-lock.ts");
const KEY = Symbol.for("pi.dialog-lock.v1");
const root = globalThis as Record<symbol, unknown>;
const file = new URL("../../extensions/dialog-lock.ts", import.meta.url).href;
const ours = (await import(`${file}?copy=ours`)) as Lock;
const theirs = (await import(`${file}?copy=theirs`)) as Lock;

/** A dialog the test closes; `opened` tells whether it is on screen. */
function dialog(lock: Lock, signal?: AbortSignal) {
	const it = { opened: false, close: (_answer: string): void => {}, done: undefined as unknown as Promise<string | undefined> };
	it.done = lock.withDialogLock(
		() =>
			new Promise<string>((resolve) => {
				it.opened = true;
				it.close = resolve;
			}),
		signal,
	);
	return it;
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
	delete root[KEY];
});

// LOCK-1
test("two copies share one queue, in the order they asked", async () => {
	const first = dialog(ours);
	assert.equal(first.opened, true, "a free lock opens at once");
	const second = dialog(theirs);
	const third = dialog(ours);
	await tick();
	assert.deepEqual([second.opened, third.opened, theirs.isDialogLocked()], [false, false, true]);
	first.close("a");
	assert.equal(await first.done, "a");
	await tick();
	assert.deepEqual([second.opened, third.opened], [true, false]);
	second.close("b");
	await second.done;
	await tick();
	assert.equal(third.opened, true);
	third.close("c");
	await third.done;
	await tick();
	assert.equal(ours.isDialogLocked(), false);
	assert.deepEqual(Object.keys(root[KEY] as object).sort(), ["queued", "tail"]);
});

test("a waiter that aborts never opens, and the turn still passes in order", async () => {
	const first = dialog(ours);
	const abort = new AbortController();
	const second = dialog(theirs, abort.signal);
	const third = dialog(theirs);
	abort.abort();
	assert.equal(await second.done, undefined);
	await tick();
	assert.deepEqual([second.opened, third.opened], [false, false]);
	first.close("a");
	await tick();
	assert.equal(third.opened, true);
	third.close("c");
	await third.done;
	assert.equal(await ours.withDialogLock(async () => "never", AbortSignal.abort()), undefined);
});

test("a dialog that throws passes the turn on", async () => {
	await assert.rejects(
		ours.withDialogLock(async () => {
			throw new Error("no terminal");
		}),
		/no terminal/,
	);
	await tick();
	assert.equal(theirs.isDialogLocked(), false);
});

// LOCK-2
test("a dialog pi dropped at shutdown frees the next one, and a late answer frees nothing twice", async () => {
	const dropped = dialog(ours);
	const next = dialog(theirs);
	const last = dialog(theirs);
	await tick();
	assert.equal(next.opened, false);
	ours.releaseOpenDialogs();
	ours.releaseOpenDialogs();
	await tick();
	assert.deepEqual([next.opened, last.opened], [true, false]);
	dropped.close("late");
	await dropped.done;
	await tick();
	assert.equal(last.opened, false, "the late answer did not end the dialog that is open now");
	next.close("b");
	await tick();
	last.close("c");
	await last.done;
	await tick();
	assert.equal((root[KEY] as { queued: number }).queued, 0);
});

test("a release touches the open dialog of its own copy only, and no waiter", async () => {
	const first = dialog(theirs);
	const waiting = dialog(ours);
	ours.releaseOpenDialogs();
	await tick();
	assert.equal(waiting.opened, false);
	first.close("a");
	await tick();
	assert.equal(waiting.opened, true);
	waiting.close("b");
	await waiting.done;
});

// LOCK-3
test("another shape at the key means a private lock, and the value stays", async () => {
	for (const foreign of [{ version: 2 }, "x", { tail: {}, queued: 1 }]) {
		root[KEY] = foreign;
		const mine = dialog(ours);
		assert.equal(mine.opened, true);
		const other = dialog(ours);
		await tick();
		assert.equal(other.opened, false, "it still queues for itself");
		mine.close("a");
		await tick();
		other.close("b");
		await other.done;
		await tick();
		assert.equal(root[KEY], foreign);
	}
});
