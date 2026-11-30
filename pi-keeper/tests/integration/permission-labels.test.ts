/**
 * /permissions removes the entry that was picked, also when two entries would read the same (ADR 0009).
 * Run: node --test tests/integration/permission-labels.test.ts
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

const global = globalThis as unknown as Record<symbol, unknown>;
const relay = global[RELAY_KEY];
delete global[RELAY_KEY];
const created: Sandbox[] = [];
after(() => {
	if (relay === undefined) delete global[RELAY_KEY];
	else global[RELAY_KEY] = relay;
	for (const sb of created) sb.cleanup();
	restoreBell();
});

const ALLOW_FILE = /^Yes, and allow .* this session/;

async function session(): Promise<{ sb: Sandbox; parent: Harness }> {
	delete global[RELAY_KEY];
	const sb = makeSandbox();
	created.push(sb);
	const parent = await startPi({ sandbox: sb });
	await parent.session();
	return { sb, parent };
}

/** The entries /permissions offers, closing it again. */
async function listed(parent: Harness): Promise<string[]> {
	const base = parent.dialogs.length;
	parent.answer(/Permission rules/, "esc");
	await parent.command("permissions");
	return parent.dialogs[base].options ?? [];
}

/** Picks `label`, removes it and closes the list; returns the title of the confirmation. */
async function remove(parent: Harness, label: string): Promise<string> {
	const base = parent.dialogs.length;
	parent.answer(/Permission rules/, label);
	parent.answer(/./, "Remove");
	parent.answer(/Permission rules/, "esc");
	await parent.command("permissions");
	parent.assertNoPendingAnswers();
	return parent.dialogs[base + 1].title;
}

describe("/permissions tells apart grants that would read the same", () => {
	it("the same secret command in two directories", async () => {
		const { sb, parent } = await session();
		const children: Harness[] = [];
		for (const name of ["one", "two"]) {
			const cwd = join(sb.cwd, name);
			mkdirSync(join(cwd, ".git"), { recursive: true });
			writeFileSync(join(cwd, ".env"), "K=1\n");
			const child = await startPi({ sandbox: { ...sb, cwd }, entry: "child-default" });
			await child.session();
			parent.answer(/subagent/, ALLOW_FILE);
			assert.equal((await child.tool("bash", { command: "cat .env" })).blocked, false);
			children.push(child);
		}
		const labels = await listed(parent);
		assert.equal(labels.length, 2);
		assert.notEqual(labels[0], labels[1]);
		assert.ok(labels[0].includes(join(sb.cwd, "one")), labels[0]);
		assert.ok(labels[1].includes(join(sb.cwd, "two")), labels[1]);

		await remove(parent, labels[1]);

		const asked = parent.dialogs.length;
		assert.equal((await children[0].tool("bash", { command: "cat .env" })).blocked, false, "the other grant stays");
		assert.equal(parent.dialogs.length, asked);
		parent.answer(/subagent/, "No");
		assert.equal((await children[1].tool("bash", { command: "cat .env" })).blocked, true, "the picked grant is gone");
		parent.assertNoPendingAnswers();
	});

	it("two secret commands alike in their first characters", async () => {
		const { sb, parent } = await session();
		writeFileSync(join(sb.cwd, ".env"), "K=1\n");
		writeFileSync(join(sb.cwd, ".env.local"), "K=2\n");
		const padding = "./".repeat(80);
		const commands = [`cat ${padding}.env`, `cat ${padding}.env.local`];
		for (const command of commands) {
			parent.answer(/Permission/, ALLOW_FILE);
			assert.equal((await parent.tool("bash", { command })).blocked, false);
		}
		const labels = await listed(parent);
		assert.equal(new Set(labels).size, 2, labels.join("\n"));

		const title = await remove(parent, labels[1]);
		assert.ok(title.includes(commands[1]), "the confirmation shows the whole command");

		const asked = parent.dialogs.length;
		assert.equal((await parent.tool("bash", { command: commands[0] })).blocked, false, "the other grant stays");
		assert.equal(parent.dialogs.length, asked);
		parent.answer(/Permission/, "No");
		assert.equal((await parent.tool("bash", { command: commands[1] })).blocked, true, "the picked grant is gone");
		parent.assertNoPendingAnswers();
	});

	it("two exact commands alike in their first characters", async () => {
		const { parent } = await session();
		const padding = "a".repeat(120);
		const commands = [`echo ${padding} > one.txt`, `echo ${padding} > two.txt`];
		for (const command of commands) {
			parent.answer(/Permission/, /exact command/);
			assert.equal((await parent.tool("bash", { command })).blocked, false);
		}
		const labels = await listed(parent);
		assert.equal(new Set(labels).size, 2, labels.join("\n"));

		await remove(parent, labels[1]);

		const asked = parent.dialogs.length;
		assert.equal((await parent.tool("bash", { command: commands[0] })).blocked, false, "the other grant stays");
		assert.equal(parent.dialogs.length, asked);
		parent.answer(/Permission/, "No");
		assert.equal((await parent.tool("bash", { command: commands[1] })).blocked, true, "the picked grant is gone");
		parent.assertNoPendingAnswers();
	});
});
