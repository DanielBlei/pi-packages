/**
 * Auto owns a temp entry only through a call that ran: one blocked or aborted after keeper judged it never gets
 * a tool_result, only tool_execution_end, and leaves nothing behind (ADR 0003).
 * Run: node --test tests/integration/temp-settle.test.ts
 */
import { after, it, mock } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

const created: Sandbox[] = [];
after(() => {
	for (const sb of created) sb.cleanup();
	restoreBell();
});

type Handler = (event: unknown, ctx: unknown) => unknown;

/** An auto session, with a driver for tool_execution_end (the mock keeps its handlers in a Map by event name). */
async function auto(): Promise<{ sb: Sandbox; h: Harness; end: (id: string) => Promise<void> }> {
	const sb = makeSandbox();
	created.push(sb);
	let handlers: Handler[] = [];
	const set = Map.prototype.set;
	const spy = mock.method(Map.prototype, "set", function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
		if (key === "tool_execution_end" && Array.isArray(value)) handlers = value as Handler[];
		return set.call(this, key, value);
	});
	let h: Harness;
	try {
		h = await startPi({ sandbox: sb });
	} finally {
		spy.mock.restore();
	}
	await h.session();
	await h.command("mode", "auto");
	const end = async (id: string): Promise<void> => {
		for (const handler of handlers)
			await handler({ type: "tool_execution_end", toolCallId: id, toolName: "write", result: { content: [] }, isError: true }, {});
	};
	return { sb, h, end };
}

const write = (h: Harness, path: string, id: string) => h.tool("write", { path, content: "x\n" }, { id });

/** Whether auto writes the existing `path` without asking. */
async function owns(h: Harness, path: string): Promise<boolean> {
	const asked = h.dialogs.length;
	h.answer(/Permission|outside/i, "No");
	const { blocked } = await write(h, path, `probe-${asked}`);
	h.clearAnswers();
	assert.equal(h.dialogs.length === asked, !blocked, "asked exactly when blocked");
	return !blocked;
}

it("a call that never ran leaves no entry for a later file of that name", async () => {
	const { sb, h, end } = await auto();
	const path = join(sb.tmp, "pk-never-ran");
	assert.equal((await write(h, path, "blocked")).blocked, false);
	await end("blocked"); // another handler blocked it: no tool_result
	writeFileSync(path, "someone else\n");
	assert.equal(await owns(h, path), false);
});

it("a call that ran keeps what it made, also when it failed", async () => {
	const { sb, h, end } = await auto();
	const path = join(sb.tmp, "pk-ran");
	assert.equal((await write(h, path, "ran")).blocked, false);
	writeFileSync(path, "made\n");
	await h.toolResult("ran");
	await end("ran");
	assert.equal(await owns(h, path), true);
});

it("a call that never ran does not take the entry from one still running", async () => {
	const { sb, h, end } = await auto();
	const path = join(sb.tmp, "pk-shared-name");
	assert.equal((await write(h, path, "first")).blocked, false);
	assert.equal((await write(h, path, "second")).blocked, false);
	await end("second");
	writeFileSync(path, "made by the first\n");
	await h.toolResult("first");
	await end("first");
	assert.equal(await owns(h, path), true);
});

it("calls that all never ran drop the name they shared", async () => {
	const { sb, h, end } = await auto();
	const path = join(sb.tmp, "pk-both-blocked");
	assert.equal((await write(h, path, "first")).blocked, false);
	assert.equal((await write(h, path, "second")).blocked, false);
	await end("first");
	await end("second");
	writeFileSync(path, "someone else\n");
	assert.equal(await owns(h, path), false);
});
