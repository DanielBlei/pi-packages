/**
 * A session grant answered for a subagent has one owner, the session: removing it there removes it for
 * the subagent too (ADR 0009, SUB-7).
 * Run: node --test tests/integration/grant-ownership.test.ts
 */
import { after, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";
import { makeSandbox, restoreBell, startPi } from "../mocks/pi.ts";

const global = globalThis as unknown as Record<symbol, unknown>;
const relay = global[RELAY_KEY];
delete global[RELAY_KEY];
const sandbox = makeSandbox();
after(() => {
	if (relay === undefined) delete global[RELAY_KEY];
	else global[RELAY_KEY] = relay;
	sandbox.cleanup();
	restoreBell();
});

it("removing a grant in the session removes it for the subagent that asked for it", async () => {
	writeFileSync(join(sandbox.cwd, ".env"), "K=1\n");
	const parent = await startPi({ sandbox });
	await parent.session();
	const child = await startPi({ sandbox, entry: "child-default" });
	await child.session();
	const read = () => child.tool("read", { path: ".env" });

	parent.answer(/subagent/, "Yes, and allow read on this file this session");
	assert.equal((await read()).blocked, false);
	const asked = parent.dialogs.length;
	assert.equal((await read()).blocked, false, "the answer holds");
	assert.equal(parent.dialogs.length, asked);

	parent.answer(/Permission rules/, /\[session\] secret allowed for: read /);
	parent.answer(/secret allowed/, "Remove");
	await parent.command("permissions");
	parent.assertNoPendingAnswers();

	const before = parent.dialogs.length;
	parent.answer(/subagent/, "No");
	assert.equal((await read()).blocked, true, "the removed grant must not live on in the subagent");
	assert.equal(parent.dialogs.length, before + 1);
});
