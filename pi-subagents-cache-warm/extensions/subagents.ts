// Which async pi-subagents of this session are still running.
//
// pi-subagents (0.90) publishes its lifecycle on pi's in-process event bus:
//   subagent:async-started   {id, sessionId, ...}         a background run began
//   subagent:async-complete  {runId, success, ...}        it finished, failed, timed out or stopped
//   subagent:jobs-changed    {version: 1}                 something changed; re-read status
// and answers `status` over the bus RPC (docs/extension-api.md, "In-process
// event-bus RPC"). The RPC reply's `asyncSnapshot.runs[]` is the ground truth:
// a run is active only in state `queued` or `running`; every other state
// (complete, failed, stopped, paused, partial, rejected) counts as finished.
//
// Failure policy: when the RPC is missing or slow, fall back to the set built
// from events. Wrongly believing a run is active costs one warm (~0.1x the
// prompt); wrongly believing none is costs a full miss (~1.25x). Only when
// nothing at all is known (no RPC answer, no start event) is the answer "none".

import type { EventBus } from "@earendil-works/pi-coding-agent";

export const EVENT_STARTED = "subagent:async-started";
export const EVENT_COMPLETE = "subagent:async-complete";
export const EVENT_JOBS = "subagent:jobs-changed";
export const RPC_REQUEST = "subagents:rpc:v1:request";
export const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
/** pi-subagents' own isActiveAsyncState: only these two are active. */
export const ACTIVE_STATES: ReadonlySet<string> = new Set(["queued", "running"]);
export const RPC_TIMEOUT_MS = 1_000;

export type ActiveSource = "rpc" | "events" | "unknown";

export interface ActiveRuns {
	count: number;
	source: ActiveSource;
}

export interface TrackerOptions {
	events: EventBus;
	/** The names pi-subagents may use for this session: its file, then its id. */
	sessionIds: () => readonly (string | undefined)[];
	makeId?: () => string;
	/** Called after a start or finish event, for notices and the status line. */
	onChange?: (kind: "started" | "complete") => void;
	/** Called on `jobs-changed`; the caller coalesces the refreshes. */
	onJobsChanged?: () => void;
}

export class SubagentTracker {
	private readonly fromEvents = new Set<string>();
	private sawEvent = false;
	private rpcWorks = false;
	private disposed = false;
	/** Status requests in flight, and the start/finish events seen while one was. */
	private inFlight = 0;
	private readonly lateStarts = new Set<string>();
	private readonly lateEnds = new Set<string>();
	/** Resolvers of in-flight requests, so `dispose()` can end them at once. */
	private readonly cancelPending = new Set<() => void>();
	private readonly unsubscribe: (() => void)[] = [];
	private readonly options: TrackerOptions;
	private readonly sessionIds: () => readonly (string | undefined)[];
	private readonly makeId: () => string;
	private readonly onChange: (kind: "started" | "complete") => void;

	constructor(options: TrackerOptions) {
		this.options = options;
		this.sessionIds = options.sessionIds;
		this.makeId = options.makeId ?? (() => crypto.randomUUID());
		this.onChange = options.onChange ?? (() => {});
		this.unsubscribe.push(
			options.events.on(EVENT_STARTED, (data) => this.started(data)),
			options.events.on(EVENT_COMPLETE, (data) => this.completed(data)),
			options.events.on(EVENT_JOBS, () => this.jobsChanged()),
		);
	}

	dispose(): void {
		this.disposed = true;
		for (const off of this.unsubscribe.splice(0)) off();
		for (const cancel of [...this.cancelPending]) cancel();
		this.lateStarts.clear();
		this.lateEnds.clear();
		this.fromEvents.clear();
	}

	/** Active run count from the events alone, without asking pi-subagents. */
	cached(): ActiveRuns {
		if (this.fromEvents.size > 0 || this.sawEvent) return { count: this.fromEvents.size, source: "events" };
		return { count: 0, source: "unknown" };
	}

	/** Ask pi-subagents for status; fall back to the event set on failure or timeout. */
	async active(timeoutMs: number = RPC_TIMEOUT_MS): Promise<ActiveRuns> {
		this.inFlight += 1;
		let ids: string[] | undefined;
		try {
			ids = await this.requestStatus(timeoutMs);
		} finally {
			this.inFlight -= 1;
		}
		if (ids === undefined) {
			this.clearLate();
			return this.cached();
		}
		this.rpcWorks = true;
		// The RPC is authoritative: drop finished runs the events missed. Events
		// that arrived while the request was out are newer than the reply.
		const active = new Set(ids);
		for (const id of this.lateStarts) active.add(id);
		for (const id of this.lateEnds) active.delete(id);
		this.clearLate();
		this.fromEvents.clear();
		for (const id of active) this.fromEvents.add(id);
		return { count: active.size, source: "rpc" };
	}

	private clearLate(): void {
		if (this.inFlight > 0) return;
		this.lateStarts.clear();
		this.lateEnds.clear();
	}

	get rpcAvailable(): boolean {
		return this.rpcWorks;
	}

	private jobsChanged(): void {
		if (this.disposed) return;
		this.options.onJobsChanged?.();
	}

	private started(data: unknown): void {
		const event = record(data);
		const id = text(event.id);
		if (!id) return;
		if (this.foreign(event.sessionId)) return;
		this.sawEvent = true;
		this.fromEvents.add(id);
		if (this.inFlight > 0) {
			this.lateStarts.add(id);
			this.lateEnds.delete(id);
		}
		this.onChange("started");
	}

	private completed(data: unknown): void {
		const event = record(data);
		const id = text(event.runId) ?? text(event.id);
		if (!id) return;
		if (this.foreign(event.sessionId)) return;
		this.sawEvent = true;
		if (this.inFlight > 0) {
			this.lateEnds.add(id);
			this.lateStarts.delete(id);
		}
		if (this.fromEvents.delete(id)) this.onChange("complete");
	}

	/**
	 * pi-subagents names a session by its file, or by its id when it has none.
	 * An unnamed session keeps counting: wrongly believing a run is active costs
	 * one warm (~0.1x the prompt), wrongly believing none runs costs a full miss
	 * (~1.25x).
	 */
	private foreign(value: unknown): boolean {
		const session = text(value);
		const own = this.sessionIds().filter(Boolean);
		return session !== undefined && own.length > 0 && !own.includes(session);
	}

	/** Ids of the session's active async runs, or undefined when the RPC gave no answer. */
	private requestStatus(timeoutMs: number): Promise<string[] | undefined> {
		return new Promise((resolve) => {
			const requestId = this.makeId();
			let done = false;
			let off: (() => void) | undefined;
			const finish = (value: string[] | undefined) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				off?.();
				this.cancelPending.delete(cancel);
				resolve(value);
			};
			const cancel = () => finish(undefined);
			// Not unref'd: it is short, and an unref'd timer can let a host exit with the promise pending.
			const timer = setTimeout(cancel, timeoutMs);
			if (this.disposed) {
				cancel();
				return;
			}
			this.cancelPending.add(cancel);
			try {
				off = this.options.events.on(`${RPC_REPLY_PREFIX}${requestId}`, (reply) => finish(activeIdsFromReply(reply)));
				this.options.events.emit(RPC_REQUEST, { version: 1, requestId, method: "status", params: {} });
			} catch {
				finish(undefined);
			}
		});
	}
}

/** Active run ids from a `status` reply; undefined for an error or an unknown shape. */
export function activeIdsFromReply(reply: unknown): string[] | undefined {
	const body = record(reply);
	if (body.success !== true) return undefined;
	const snapshot = record(record(body.data).asyncSnapshot);
	if (!Array.isArray(snapshot.runs)) return undefined;
	const ids: string[] = [];
	for (const run of snapshot.runs) {
		const entry = record(run);
		const id = text(entry.id);
		const state = text(entry.state);
		if (id && state && ACTIVE_STATES.has(state)) ids.push(id);
	}
	return ids;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}
