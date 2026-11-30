/**
 * A session grant answered for a subagent has one owner, the session: removing it there removes it for
 * the subagent too (ADR 0009, SUB-7). Every session grant is listed by /permissions, can be removed
 * there, and the call then asks again.
 * Run: node --test tests/integration/grant-ownership.test.ts
 */
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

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

const TMPDIR = process.env.TMPDIR;
const created: Sandbox[] = [];
afterEach(() => {
	delete global[RELAY_KEY];
});
after(() => {
	for (const sb of created) sb.cleanup();
});

const noPython = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed";

type Call = [tool: string, input: Record<string, unknown>];
interface Kind {
	name: string;
	choice: RegExp;
	/** The entry /permissions shows for the grant. */
	listed: (sb: Sandbox) => string;
	call: (sb: Sandbox) => Call;
	/** The mode that offers the grant, when it is not default. */
	auto?: boolean;
	skip?: string | false;
}

/** A directory beside the project, with one file. */
function outsideDir(sb: Sandbox): string {
	const dir = join(realpathSync(sb.root), "other");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "a.txt"), "a\n");
	return dir;
}

const KINDS: Kind[] = [
	{
		name: "work in a directory",
		choice: /^Yes, allow working in .* this session/,
		listed: (sb) => `[session] work in ${outsideDir(sb)}/ allowed`,
		call: (sb) => ["write", { path: join(outsideDir(sb), "b.txt"), content: "b\n" }],
		auto: true,
	},
	{
		name: "loops over globs",
		choice: /^Yes, and allow loops over globs this session/,
		listed: () => "[session] Loops over globs: allowed this session",
		call: (sb) => {
			mkdirSync(join(sb.cwd, "data"), { recursive: true });
			writeFileSync(join(sb.cwd, "data", "a.json"), "{}");
			return ["bash", { command: 'for f in data/*.json; do cat "$f"; done' }];
		},
	},
	{
		name: "python while loops",
		choice: /^Yes, and allow python `while` loops this session/,
		listed: () => "[session] Python while loops: allowed this session",
		call: () => ["bash", { command: "python3 - <<'PYEOF'\nn = 3\nwhile n:\n    n -= 1\nPYEOF" }],
		skip: noPython,
	},
	{
		name: "a command prefix",
		choice: /^Yes, and don't ask again for `npm test` this session/,
		listed: () => "[session] npm test *",
		call: () => ["bash", { command: "npm test" }],
	},
	{
		name: "edits in the working directory",
		choice: /^Yes, allow all edits this session/,
		listed: () => "[session] edits in the working directory allowed (default mode)",
		call: (sb) => {
			writeFileSync(join(sb.cwd, "a.ts"), "const x = one;\n");
			return ["edit", { path: "a.ts", edits: [{ oldText: "one", newText: "two" }] }];
		},
	},
	{
		name: "all outside reads",
		choice: /^Yes, allow reads outside the working directory for this session/,
		listed: () => "[session] reads outside the working directory allowed",
		call: (sb) => ["read", { path: join(outsideDir(sb), "a.txt") }],
	},
];

/** A fresh session (and, when asked, an in-process subagent), with no relay left from another test. */
async function start(kind: Kind, withChild: boolean): Promise<{ sb: Sandbox; parent: Harness; child: Harness | undefined }> {
	delete global[RELAY_KEY];
	if (TMPDIR === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = TMPDIR;
	const sb = makeSandbox();
	created.push(sb);
	const parent = await startPi({ sandbox: sb });
	await parent.session();
	if (!withChild) {
		if (kind.auto) await parent.command("mode", "auto");
		return { sb, parent, child: undefined };
	}
	const child = await startPi({ sandbox: sb, entry: kind.auto ? "child-auto" : "child-default" });
	await child.session();
	return { sb, parent, child };
}

/** /permissions: the grant is listed; picking it and Remove takes it away. */
async function remove(parent: Harness, label: string): Promise<void> {
	const base = parent.dialogs.length;
	parent.answer(/Permission rules/, label);
	parent.answer(label, "Remove");
	await parent.command("permissions");
	parent.assertNoPendingAnswers();
	assert.deepEqual(parent.dialogs[base].options, [label]);
}

describe("/permissions removes a session grant, and the call asks again", () => {
	for (const kind of KINDS) {
		it(kind.name, { skip: kind.skip ?? false }, async () => {
			const { sb, parent } = await start(kind, false);
			const run = () => parent.tool(...kind.call(sb));

			parent.answer(/Permission|Reads outside/, kind.choice);
			assert.equal((await run()).blocked, false);
			const asked = parent.dialogs.length;
			assert.equal((await run()).blocked, false, "the answer holds");
			assert.equal(parent.dialogs.length, asked);

			await remove(parent, kind.listed(sb));

			const before = parent.dialogs.length;
			parent.answer(/Permission|Reads outside/, "No");
			assert.equal((await run()).blocked, true, "asked again");
			assert.equal(parent.dialogs.length, before + 1);
		});

		it(`${kind.name}, answered for a subagent`, { skip: kind.skip ?? false }, async () => {
			const { sb, parent, child } = await start(kind, true);
			const run = () => child!.tool(...kind.call(sb));

			parent.answer(/subagent/, kind.choice);
			assert.equal((await run()).blocked, false);
			const asked = parent.dialogs.length;
			assert.equal((await run()).blocked, false, "the answer holds");
			assert.equal(parent.dialogs.length, asked);

			await remove(parent, kind.listed(sb));

			const before = parent.dialogs.length;
			parent.answer(/subagent/, "No");
			assert.equal((await run()).blocked, true, "the removed grant must not live on in the subagent");
			assert.equal(parent.dialogs.length, before + 1);
		});
	}
});

it("a tool the project file cannot take is held by the session, even when a subagent asked", async () => {
	const sb = makeSandbox();
	created.push(sb);
	const parent = await startPi({ sandbox: sb });
	await parent.session();
	const child = await startPi({ sandbox: sb, entry: "child-default" });
	await child.session();
	// a directory where the rules file belongs: saving fails, and the grant is for the session
	mkdirSync(join(sb.cwd, ".pi", "settings.local.json"), { recursive: true });
	const run = () => child.tool("docs_lookup", { id: "1" });

	parent.answer(/subagent/, /^Yes, and always allow `Tool\(docs_lookup\)` in this project/);
	assert.equal((await run()).blocked, false);
	const asked = parent.dialogs.length;
	assert.equal((await run()).blocked, false, "the answer holds");
	assert.equal(parent.dialogs.length, asked);

	await remove(parent, "[session] Tool(docs_lookup) allowed");

	parent.answer(/subagent/, "No");
	assert.equal((await run()).blocked, true, "the removed grant must not live on in the subagent");
});
