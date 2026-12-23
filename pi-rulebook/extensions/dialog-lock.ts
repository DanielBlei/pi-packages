/**
 * One dialog at a time, for every extension that takes this lock. pi shows a dialog in the editor's place. Since
 * pi 1.4.0 a second one covers the first, so a key meant for the first can answer the second; before that it
 * replaced the first, whose promise never settled.
 *
 * A first-in, first-out mutex. A waiter whose signal aborts gives up without opening its dialog. Not reentrant:
 * code inside the lock must not take it again.
 *
 * The queue is plain data on `globalThis`, so copies of this file in other packages share it. Keep the key and the
 * shape; a change of either needs a new key.
 */

const LOCK_KEY = Symbol.for("pi.dialog-lock.v1");

interface Queue {
	/** Settles when the last dialog in line has closed; never rejects. */
	tail: Promise<void>;
	/** Dialogs open or in line. */
	queued: number;
}

const privateQueue: Queue = { tail: Promise.resolve(), queued: 0 };

function queue(): Queue {
	const root = globalThis as Record<symbol, unknown>;
	root[LOCK_KEY] ??= { tail: Promise.resolve(), queued: 0 } satisfies Queue;
	const found = root[LOCK_KEY] as Partial<Queue>;
	return found.tail instanceof Promise && typeof found.queued === "number" ? (found as Queue) : privateQueue;
}

/** Ends of the dialogs this copy has open. */
const open = new Set<() => void>();

/** Runs fn once every earlier dialog has closed; undefined without running it when `signal` aborts first. */
export function withDialogLock<T>(fn: () => Promise<T>): Promise<T>;
export function withDialogLock<T>(fn: () => Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined>;
export async function withDialogLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (signal?.aborted) return undefined;
	const line = queue();
	const previous = line.tail;
	const free = line.queued === 0;
	line.queued++;
	let pass!: () => void;
	line.tail = new Promise<void>((resolve) => {
		pass = resolve;
	});
	let ended = false;
	const end = (): void => {
		if (ended) return;
		ended = true;
		open.delete(end);
		// a waiter that gave up still passes the turn on only once the one ahead is done
		void previous.then(() => {
			line.queued--;
			pass();
		});
	};
	let onAbort: (() => void) | undefined;
	try {
		if (!free) {
			const turn = await Promise.race([
				previous.then(() => true),
				new Promise<false>((resolve) => {
					onAbort = () => resolve(false);
					signal?.addEventListener("abort", onAbort, { once: true });
				}),
			]);
			if (!turn || signal?.aborted) return undefined;
		}
		open.add(end);
		return await fn();
	} finally {
		if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
		end();
	}
}

/** True while a dialog is open or waiting for its turn. */
export function isDialogLocked(): boolean {
	return queue().queued > 0;
}

/**
 * Give up the turn of every dialog this copy has open. For a main session's `session_shutdown`: pi drops the dialogs
 * that are open then and never settles them, and one of those would block every later dialog of the process. Not for
 * a subagent child, which can share this module with its parent.
 */
export function releaseOpenDialogs(): void {
	for (const end of [...open]) end();
}
