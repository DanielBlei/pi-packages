/**
 * The session scratch dir: one per session, not one per process. The first prompt records the
 * dir in the session (`pi-keeper-scratch`, with the session id); a process that continues the
 * session (`pi -c`, same id) restores and reuses it, so the mode message that names the dir is
 * not sent again. A fork (new id, inherited entries) and a child never reuse it.
 */

import { describe, before, it } from "node:test";
import { type Harness, startPi, type SessionEntry, scratchOf } from "../mocks/pi.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { sandboxed, PERMISSION } from "../mocks/flows.ts";

const SID = "continued-session";

/** The scratch records a session holds, oldest first. */
const records = (h: Harness): Array<{ dir: string; sessionId: string | undefined }> =>
	h.entries
		.filter((e) => e.type === "custom" && e.customType === "pi-keeper-scratch")
		.map((e) => e.data as { dir: string; sessionId: string | undefined });

const record = (dir: string, sessionId = SID): SessionEntry => ({
	type: "custom",
	id: "scratch-record",
	timestamp: new Date().toISOString(),
	customType: "pi-keeper-scratch",
	data: { dir, sessionId },
});

/** A harness over the given entries, as a process opening that session: same id continues it, a new id forks it. */
async function processOver(sb: ReturnType<typeof sandboxed>, entries: readonly SessionEntry[], sessionId = SID): Promise<Harness> {
	const h = await startPi({ sandbox: sb, sessionId, entries: [...entries] });
	await h.session("startup");
	return h;
}

describe("the session scratch dir", () => {
	const sb = sandboxed();
	let a: Harness;

	before(async () => {
		a = await startPi({ sandbox: sb, sessionId: SID });
		await a.session();
	});

	it("the first prompt records the dir it names, with the session id", async () => {
		await a.prompt("hi");
		const dir = scratchOf(a);
		assert.match(dir, /pi-keeper-/);
		assert.equal(records(a).length, 1);
		assert.equal(records(a)[0].dir, dir);
		assert.equal(records(a)[0].sessionId, SID);
	});

	it("a second prompt adds no record", async () => {
		await a.prompt("hi again");
		assert.equal(records(a).length, 1);
	});

	it("a continued process reuses the dir and sends no mode message", async () => {
		const dir = scratchOf(a);
		const modeMessages = a.modeBlocks().length;
		const b = await processOver(sb, a.entries);
		await b.prompt("hi again");
		assert.equal(b.modeBlocks().length, modeMessages, "no new pi-keeper-mode message");
		assert.equal(records(b).length, 1, "no second record");
		// enforcement reads the restored dir: a write into it needs no dialog
		const dialogs = b.dialogs.length;
		assert.equal((await b.tool("write", { path: join(dir, "note.txt"), content: "x" })).blocked, false);
		assert.equal(b.dialogs.length, dialogs, "a write into the reused scratch dir asks nobody");
	});

	it("a deleted dir means exactly one resend and a fresh record", async () => {
		const dir = scratchOf(a);
		rmSync(dir, { recursive: true, force: true });
		const b = await processOver(sb, a.entries);
		await b.prompt("hi again");
		assert.equal(b.modeBlocks().length, a.modeBlocks().length + 1, "exactly one resend");
		const fresh = scratchOf(b);
		assert.notEqual(fresh, dir);
		assert.ok(existsSync(fresh));
		assert.equal(records(b).length, 2, "a record for the fresh dir");
		assert.equal(records(b).at(-1)?.dir, fresh);
	});

	it("a fork (same entries, new session id) never reuses the dir", async () => {
		const b = await processOver(sb, a.entries, "forked-session");
		await b.prompt("hi");
		assert.notEqual(scratchOf(b), scratchOf(a));
		assert.equal(records(b).length, 2);
		assert.equal(records(b).at(-1)?.sessionId, "forked-session");
	});

	it("/new in the same process records the new session's dir", async () => {
		await a.session("new");
		await a.prompt("fresh start");
		const all = records(a);
		assert.equal(all.length, 2, "the new session appends its own record");
		assert.notEqual(all.at(-1)?.dir, all[0].dir);
	});

	it("a branch without a record keeps the live dir and records it for the branch", async () => {
		const dir = scratchOf(a);
		const count = records(a).length;
		a.branch = [];
		await a.tree();
		await a.prompt("on the other branch");
		assert.equal(scratchOf(a), dir, "the live dir is kept");
		assert.equal(records(a).length, count + 1, "recorded for this branch");
		assert.equal(records(a).at(-1)?.dir, dir);
	});

	for (const [name, make] of [
		["a symlink", (dir: string, target: string) => symlinkSync(target, dir)],
		[
			"a group-writable dir",
			(dir: string) => {
				mkdirSync(dir, { recursive: true });
				chmodSync(dir, 0o770);
			},
		],
	] as const) {
		it(`a recorded ${name} is not restored`, async () => {
			const b = await startPi({ sandbox: sb, sessionId: SID });
			await b.session("startup");
			const dir = join(sb.tmp, `pi-keeper-${name.replace(/\W+/g, "")}`);
			const target = join(sb.tmp, "symlink-target");
			mkdirSync(target, { recursive: true });
			make(dir, target);
			b.entries.push(record(dir));
			await b.prompt("hi");
			assert.notEqual(scratchOf(b), dir, "a fresh dir is made instead");
			assert.equal(records(b).at(-1)?.dir, scratchOf(b));
		});
	}

	it("a recorded pyan dir and a deeper path are not restored", async () => {
		const b = await startPi({ sandbox: sb, sessionId: SID });
		await b.session("startup");
		const pyan = join(sb.tmp, "pi-keeper-pyan-x");
		const deeper = join(sb.tmp, "pi-keeper-real", "inside");
		mkdirSync(pyan, { recursive: true });
		mkdirSync(deeper, { recursive: true });
		b.entries.push(record(pyan));
		await b.prompt("hi");
		assert.notEqual(scratchOf(b), pyan);
		b.branch = [record(deeper)];
		await b.tree();
		await b.prompt("hi");
		assert.notEqual(scratchOf(b), deeper);
	});

	it("a child never restores the parent's record", async () => {
		const parentDir = scratchOf(a);
		const child = await startPi({ sandbox: sb, entry: "child-default", ui: "none", entries: [...a.entries] });
		await child.session();
		const count = records(child).length;
		const run = await child.prompt("hi");
		const found = /Scratch dir: (\S+)/.exec(run.systemPrompt);
		assert.ok(found, "the child names its own scratch dir");
		assert.notEqual(found[1], parentDir);
		assert.equal(records(child).length, count, "the child records nothing");
	});
});

describe("a scratch dir that vanishes mid-session", () => {
	const sb = sandboxed();
	let h: Harness;

	before(async () => {
		h = await startPi({ sandbox: sb, sessionId: "vanishing" });
		await h.session();
		await h.prompt("hi");
	});

	it("a dir that still passes the checks is kept: no resend, no new record", async () => {
		const dir = scratchOf(h);
		const messages = h.modeBlocks().length;
		const count = records(h).length;
		await h.prompt("again");
		assert.equal(scratchOf(h), dir);
		assert.equal(h.modeBlocks().length, messages, "no resend");
		assert.equal(records(h).length, count);
	});

	it("a deleted dir is replaced: one resend, a fresh record, and the old path loses its own-dir privileges", async () => {
		const old = scratchOf(h);
		const messages = h.modeBlocks().length;
		const count = records(h).length;
		rmSync(old, { recursive: true, force: true });
		await h.prompt("again");
		const fresh = scratchOf(h);
		assert.notEqual(fresh, old);
		assert.equal(h.modeBlocks().length, messages + 1, "exactly one resend");
		assert.equal(records(h).length, count + 1, "the fresh dir is recorded");
		assert.equal(records(h).at(-1)?.dir, fresh);
		// creating under a missing pi-keeper-* name stays allowed (the shared-temp rule: the dir it
		// makes is this user's); what the drop revokes is the own-dir treatment of the old path
		assert.equal((await h.tool("write", { path: join(old, "f"), content: "x" })).blocked, false);
		// removals run unasked in the own dir only: in the old path they ask again
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("bash", { command: `rm ${join(old, "f")}` })).blocked, true, "rm in the old path asks");
		assert.equal((await h.tool("bash", { command: `rm ${join(fresh, "f")}` })).blocked, false, "rm in the fresh dir runs");
	});

	for (const [name, tamper] of [
		[
			"replaced by a symlink",
			(dir: string, target: string) => {
				rmSync(dir, { recursive: true, force: true });
				symlinkSync(target, dir);
			},
		],
		[
			"replaced by a group-writable dir",
			(dir: string) => {
				rmSync(dir, { recursive: true, force: true });
				mkdirSync(dir, { recursive: true });
				chmodSync(dir, 0o770);
			},
		],
	] as const) {
		it(`a dir ${name} is dropped, and a write to it asks`, async () => {
			const old = scratchOf(h);
			const messages = h.modeBlocks().length;
			const count = records(h).length;
			tamper(old, join(sb.tmp, "vanish-target"));
			await h.prompt("again");
			const fresh = scratchOf(h);
			assert.notEqual(fresh, old);
			assert.equal(h.modeBlocks().length, messages + 1, "exactly one resend");
			assert.equal(records(h).length, count + 1, "the fresh dir is recorded");
			h.answer(PERMISSION, "No");
			assert.equal((await h.tool("write", { path: join(old, "f"), content: "x" })).blocked, true, "a write to the old path asks");
		});
	}

	it("a dir replaced mid-run loses its own-dir treatment at the next call, before any prompt", async () => {
		await h.prompt("again"); // a valid dir, named by the mode message
		const old = scratchOf(h);
		const target = join(sb.tmp, "midrun-target");
		mkdirSync(target, { recursive: true });
		rmSync(old, { recursive: true, force: true });
		symlinkSync(target, old);
		// no prompt in between: the gate itself re-checks the dir
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("write", { path: join(old, "f"), content: "x" })).blocked, true, "a write through the swapped path asks");
		assert.equal(existsSync(join(target, "f")), false);
		const messages = h.modeBlocks().length;
		await h.prompt("after");
		assert.notEqual(scratchOf(h), old, "the next prompt names a fresh dir");
		assert.equal(h.modeBlocks().length, messages + 1, "exactly one resend");
	});

	it("a child's dir keeps its name in the frozen prompt: a vanished one is made again there, a replaced one loses its privileges", async () => {
		const child = await startPi({ sandbox: sb, entry: "child-default", ui: "none" });
		await child.session();
		const prompt = (await child.prompt("hi")).systemPrompt;
		const dir = /Scratch dir: (\S+)/.exec(prompt)?.[1];
		assert.ok(dir);
		rmSync(dir, { recursive: true, force: true });
		// the path is in the child's forced system prompt: a new one would be a prefix change (docs/adr/0008)
		assert.equal((await child.prompt("hi again")).systemPrompt, prompt, "the prompt never changes");
		assert.ok(existsSync(dir), "made again at the same path");
		assert.equal((await child.tool("write", { path: join(dir, "f"), content: "x" })).blocked, false, "its own dir again");
		const target = join(sb.tmp, "child-target");
		mkdirSync(target, { recursive: true });
		rmSync(dir, { recursive: true, force: true });
		symlinkSync(target, dir);
		h.answer(PERMISSION, "No"); // a relayed ask, if the parent's UI relay is registered; denied without one
		assert.equal((await child.tool("write", { path: join(dir, "g"), content: "x" })).blocked, true, "a swapped path is not its scratch");
		assert.equal(existsSync(join(target, "g")), false);
		assert.equal((await child.prompt("third")).systemPrompt, prompt, "still the same prompt");
	});
});
