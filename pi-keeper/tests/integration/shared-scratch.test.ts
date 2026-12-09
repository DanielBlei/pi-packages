/**
 * End to end through the real `tool_call` hook: the verdict each mode gives the reported deck command, recursive
 * name listings and writes into a `/tmp/pi-keeper-*` dir, for the main agent and for subagent children.
 * Run: npm run test:integration
 */
import { after, describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox, type StartOptions } from "../mocks/pi.ts";

const TMPDIR = process.env.TMPDIR;
/** As a real session has it: the harness points TMPDIR into its sandbox, but the verdicts here are about /tmp. */
function realTmp(): void {
	if (TMPDIR === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = TMPDIR;
}

const sandboxes: Sandbox[] = [];
const harnesses: Harness[] = [];
// another session's scratch dir: not the one any session under test owns
const other = realpathSync(mkdtempSync("/tmp/pi-keeper-e2e-"));
writeFileSync(join(other, "deck.json"), '{"slides": [], "layouts": [{}]}\n');
symlinkSync("/usr/share", join(other, "link"));
after(async () => {
	for (const h of harnesses) await h.shutdown();
	restoreBell();
	for (const sandbox of sandboxes) sandbox.cleanup();
	// these sessions make their scratch in the real /tmp (realTmp above): remove every dir they named
	for (const h of harnesses) {
		for (const block of [...h.modeBlocks()]) {
			const found = /Scratch dir: (\S+)/.exec(block);
			if (found) rmSync(found[1], { recursive: true, force: true });
		}
		const inPrompt = /Scratch dir: (\S+)/.exec(h.systemPrompt ?? "");
		if (inPrompt) rmSync(inPrompt[1], { recursive: true, force: true });
	}
	rmSync(other, { recursive: true, force: true });
	rmSync(`${other}-new`, { recursive: true, force: true });
});

const registry = globalThis as unknown as Record<symbol, unknown>;

interface Session {
	h: Harness;
	/** Where an ask would show: the child itself, and the parent it relays to. */
	askers: Harness[];
}

async function open(sandbox: Sandbox, entry: StartOptions["entry"] = "index"): Promise<Harness> {
	realTmp();
	const h = await startPi({ sandbox, entry });
	harnesses.push(h);
	await h.session();
	realTmp();
	return h;
}

function project(): Sandbox {
	realTmp();
	delete registry[RELAY_KEY];
	const sandbox = makeSandbox();
	sandboxes.push(sandbox);
	writeFileSync(join(sandbox.cwd, "a.py"), "x = 1\n");
	return sandbox;
}

async function main(mode?: "auto" | "plan"): Promise<Session> {
	const h = await open(project());
	if (mode !== undefined) await h.command("mode", mode);
	return { h, askers: [h] };
}

/** A child of a parent in the same project: in the foreground it asks through the relay, in the background it has none. */
async function child(entry: "child-default" | "child-auto" | "child-plan", where: "foreground" | "background"): Promise<Session> {
	const sandbox = project();
	const parent = await open(sandbox);
	await parent.prompt("delegate");
	if (where === "background") delete registry[RELAY_KEY];
	const h = await open(sandbox, entry);
	return { h, askers: [h, parent] };
}

const DECK = `python3 -c '
import json
d=json.load(open("${other}/deck.json"))
print("keys:", list(d.keys()))
print("n layouts:", len(d.get("layouts",[])), "n slides:", len(d.get("slides",[])))
print("first layout:", json.dumps(d["layouts"][0], indent=1)[:300])
for s in d.get("slides",[]):
    print("SLIDE", s["objectId"], json.dumps(s.get("slideProperties",{})))
'`;

const CALLS = {
	"reported deck command": ["bash", { command: DECK }],
	"count .py files by directory": [
		"bash",
		{
			command: `# Count Python files by directory\npython3 -c "from pathlib import Path; from collections import Counter; print(Counter(str(p.parent) for p in Path('.').rglob('*.py')))"`,
		},
	],
	"list all JSON files": [
		"bash",
		{ command: `# List all JSON files\npython3 -c "from pathlib import Path; print(*Path('.').rglob('*.json'), sep='\\n')"` },
	],
	"mkdir in a pi-keeper dir": ["bash", { command: `mkdir -p ${other}-new/sub` }],
	"redirect into a pi-keeper dir": ["bash", { command: `echo x > ${other}/out.txt` }],
	"write tool into a pi-keeper dir": ["write", { path: `${other}/notes.md`, content: "x\n" }],
	"write through a symlink in it": ["write", { path: `${other}/link/x`, content: "x\n" }],
	"`..` out of it": ["bash", { command: `echo x > ${other}/link/../x` }],
	"secret file inside it": ["write", { path: `${other}/.env`, content: "x\n" }],
	"secret read from python": ["bash", { command: `python3 -c 'print(open(".env").read())'` }],
} as const;

type Name = keyof typeof CALLS;
// every listing is inline python, which asks where python3 is missing
const hasPython = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const LISTINGS: Name[] = hasPython ? ["reported deck command", "count .py files by directory", "list all JSON files"] : [];
const WRITES: Name[] = ["mkdir in a pi-keeper dir", "redirect into a pi-keeper dir", "write tool into a pi-keeper dir"];
const GUARDED: Name[] = ["write through a symlink in it", "`..` out of it", "secret file inside it", "secret read from python"];

/** "unasked", "asked" (a dialog opened and was rejected) or "denied" (blocked without one). */
async function verdict({ h, askers }: Session, name: Name): Promise<string> {
	const [tool, input] = CALLS[name];
	await h.prompt("next step");
	realTmp();
	const asked = (): number => askers.reduce((n, a) => n + a.dialogs.length, 0);
	const before = asked();
	for (const a of askers) a.answer(/.*/, "esc");
	const outcome = await h.tool(tool, { ...input });
	if (asked() > before) return "asked";
	return outcome.blocked ? "denied" : "unasked";
}

async function check(t: TestContext, session: Session, label: string, names: Name[], ok: (got: string) => boolean): Promise<void> {
	for (const name of names) {
		const got = await verdict(session, name);
		t.diagnostic(`${label}: ${name}: ${got}`);
		assert.ok(ok(got), `${label}: ${name}: ${got}`);
	}
}

describe("main agent", () => {
	for (const mode of [undefined, "auto"] as const) {
		it(`${mode ?? "default"}: listings and pi-keeper writes run unasked, escapes and secrets do not`, async (t) => {
			const session = await main(mode);
			await check(t, session, mode ?? "default", [...LISTINGS, ...WRITES], (got) => got === "unasked");
			await check(t, session, mode ?? "default", GUARDED, (got) => got !== "unasked");
		});
	}

	it("plan: listings run unasked, writes outside its own scratch dir are as before", async (t) => {
		const session = await main("plan");
		await check(t, session, "plan", LISTINGS, (got) => got === "unasked");
		await check(t, session, "plan", [...WRITES, ...GUARDED], (got) => got !== "unasked");
	});
});

describe("subagent children", () => {
	for (const entry of ["child-default", "child-auto"] as const) {
		for (const where of ["foreground", "background"] as const) {
			it(`${where} ${entry}: writes into another pi-keeper dir run unasked, escapes do not`, async (t) => {
				const session = await child(entry, where);
				await check(t, session, `${where} ${entry}`, [...LISTINGS, ...WRITES], (got) => got === "unasked");
				await check(t, session, `${where} ${entry}`, GUARDED, (got) => got !== "unasked");
			});
		}
	}

	it("child-plan: no write outside its own scratch dir", async (t) => {
		const session = await child("child-plan", "foreground");
		await check(t, session, "child-plan", [...WRITES, ...GUARDED], (got) => got !== "unasked");
	});
});
