// A minimal in-process event bus with pi's EventBus shape.

export class TestBus {
	private readonly handlers = new Map<string, Set<(data: unknown) => void>>();
	readonly emitted: { channel: string; data: unknown }[] = [];

	on(channel: string, handler: (data: unknown) => void): () => void {
		let set = this.handlers.get(channel);
		if (!set) {
			set = new Set();
			this.handlers.set(channel, set);
		}
		set.add(handler);
		return () => set.delete(handler);
	}

	emit(channel: string, data: unknown): void {
		this.emitted.push({ channel, data });
		for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
	}

	listeners(channel: string): number {
		return this.handlers.get(channel)?.size ?? 0;
	}
}

/** Answer pi-subagents `status` RPC requests with the given runs. */
export function answerStatus(bus: TestBus, runs: () => { id: string; state: string }[]): () => void {
	return bus.on("subagents:rpc:v1:request", (data) => {
		const request = data as { requestId: string; method: string };
		if (request.method !== "status") return;
		bus.emit(`subagents:rpc:v1:reply:${request.requestId}`, {
			version: 1,
			requestId: request.requestId,
			success: true,
			data: { asyncSnapshot: { runs: runs() } },
		});
	});
}
