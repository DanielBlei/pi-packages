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

/** Whose dialog it is. Each session of a process has its own session manager, and two sessions can share this module. */
export interface DialogOwner {
	readonly sessionManager: object;
}

interface SessionDialogs {
	/** Ends of the dialogs that are open. */
	readonly open: Set<() => void>;
	/** Aborts when the session ends, for the dialogs still in line. */
	readonly closed: AbortController;
}
const sessions = new WeakMap<object, SessionDialogs>();

function dialogsOf(owner: DialogOwner): SessionDialogs {
	let dialogs = sessions.get(owner.sessionManager);
	if (dialogs === undefined) {
		dialogs = { open: new Set(), closed: new AbortController() };
		sessions.set(owner.sessionManager, dialogs);
	}
	return dialogs;
}

/** Runs fn once every earlier dialog has closed; undefined without running it when `signal` aborts or the session ends first. */
export async function withDialogLock<T>(owner: DialogOwner, fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (signal?.aborted) return undefined;
	const { open, closed } = dialogsOf(owner);
	const gaveUp = signal === undefined ? closed.signal : AbortSignal.any([signal, closed.signal]);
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
					gaveUp.addEventListener("abort", onAbort, { once: true });
				}),
			]);
			if (!turn || gaveUp.aborted) return undefined;
		}
		open.add(end);
		return await fn();
	} finally {
		if (onAbort !== undefined) gaveUp.removeEventListener("abort", onAbort);
		end();
	}
}

/** True while a dialog is open or waiting for its turn. */
export function isDialogLocked(): boolean {
	return queue().queued > 0;
}

/**
 * For `session_shutdown`: pi drops the dialogs that are open then and never settles them, and one of those, or one
 * still in line that opens later, would block every later dialog of the process. Other sessions keep theirs.
 */
export function endDialogs(owner: DialogOwner): void {
	const dialogs = sessions.get(owner.sessionManager);
	if (dialogs === undefined) return;
	// a reload keeps the session manager: its next dialogs start fresh
	sessions.delete(owner.sessionManager);
	dialogs.closed.abort();
	for (const end of [...dialogs.open]) end();
}
