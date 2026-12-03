/**
 * What the user sees: the first outside read offers the grants and the second does not ask; analyzed scripts run
 * in scratch; parallel calls that could change a script under the check ask. Synthetic data only.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, restoreBell, scratchOf, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

const skip = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed";
const TMPDIR = process.env.TMPDIR;
const created: Sandbox[] = [];
after(() => {
	restoreBell();
	for (const sandbox of created) sandbox.cleanup();
});
async function start(mode: string): Promise<{ h: Harness; sb: Sandbox; data: string }> {
	if (TMPDIR === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = TMPDIR;
	const sb = makeSandbox();
	created.push(sb);
	const data = join(realpathSync(sb.root), "data");
	mkdirSync(data, { recursive: true });
	for (const name of ["a.ts", "b.ts"]) writeFileSync(join(data, name), "one\n");
	writeFileSync(join(data, ".env"), "TOKEN=synthetic\n");
	const h = await startPi({ sandbox: sb });
	await h.session();
	if (mode !== "default") await h.command("mode", mode);
	return { h, sb, data };
}

describe("a first outside read offers the grants, a second one under them does not ask", () => {
	for (const mode of ["default", "plan"]) {
		for (const [name, pick] of [
			["project", 1],
			["session", 2],
			["all reads", 3],
		] as const) {
			it(`${mode}: ${name}`, async () => {
				const { h, data } = await start(mode);
				const glob = `rtk grep -rn -i "one\\|two" ${data}/*.ts | head -20`;
				const labels = [
					`Yes, and always allow reading from ${data}/ in this project`,
					`Yes, and allow reading from ${data}/ this session`,
					"Yes, allow reads outside the working directory for this session",
				];
				h.answer(/Reads outside the working directory/, labels[pick - 1] as string);
				assert.equal((await h.tool("bash", { command: glob })).blocked, false);
				assert.deepEqual(h.dialogs.at(-1)?.options, ["Yes", ...labels, "No", "No, and tell pi what to do instead"]);
				const asked = h.dialogs.length;
				for (const command of [glob, `grep -n one ${data}/*.ts`, `cat ${data}/b.ts`])
					assert.equal((await h.tool("bash", { command })).blocked, false, command);
				assert.equal(h.dialogs.length, asked);
				// a secret there still asks
				h.answer(/Permission required/, "Yes");
				await h.tool("bash", { command: `cat ${data}/.env` });
				assert.equal(h.dialogs.length, asked + 1);
			});
		}
	}
});

describe("a script that may change under the check is not run unasked", { skip }, () => {
	for (const mode of ["default", "plan"]) {
		async function setup(): Promise<{ h: Harness; scratch: string; run: string }> {
			const { h } = await start(mode);
			await h.prompt("go");
			const scratch = scratchOf(h);
			assert.match(scratch, /pi-keeper-/);
			writeFileSync(join(scratch, "count.py"), "import json, sys\nprint(int(sys.argv[1]))\n");
			return { h, scratch, run: `cd ${scratch} && python3 count.py 5 2>&1 | head -10` };
		}
		const blocked = async (h: Harness, tool: string, input: Record<string, unknown>): Promise<void> => {
			const before = h.dialogs.length;
			h.answer(/Permission required/, "No");
			await h.tool(tool, input);
			assert.equal(h.dialogs.length, before + 1, JSON.stringify(input));
		};
		it(`${mode}: alone it runs, before and after another call has finished`, async () => {
			const { h, scratch, run } = await setup();
			await h.tool("write", { path: join(scratch, "note.txt"), content: "x" }, { id: "w" });
			await h.toolResult("w");
			for (const id of ["a", "b"]) {
				assert.equal((await h.tool("bash", { command: run }, { id })).blocked, false);
				await h.toolResult(id);
			}
			assert.equal((await h.tool("write", { path: join(scratch, "json.py"), content: "x" })).blocked, false, "nothing is running");
			assert.equal(h.dialogs.length, 0);
		});
		it(`${mode}: a write judged first and still running`, async () => {
			for (const [tool, input] of [
				["write", "json.py"],
				["write", "count.py"],
				["bash", "touch json.py"],
			] as const) {
				const { h, scratch, run } = await setup();
				await h.tool(
					tool,
					tool === "write" ? { path: join(scratch, input), content: "x" } : { command: input.replace("json", `${scratch}/json`) },
					{ id: "w" },
				);
				assert.equal(h.dialogs.length, 0);
				await blocked(h, "bash", { command: run });
			}
		});
		it(`${mode}: a write judged while the script runs`, async () => {
			for (const input of ["json.py", "count.py"]) {
				const { h, scratch, run } = await setup();
				assert.equal((await h.tool("bash", { command: run }, { id: "r" })).blocked, false);
				await blocked(h, "write", { path: join(scratch, input), content: "x" });
			}
			const { h, scratch, run } = await setup();
			await h.tool("bash", { command: run }, { id: "r" });
			await blocked(h, "bash", { command: `touch ${scratch}/json.py` });
		});
		it(`${mode}: a write judged while a script that a session grant allows runs`, async () => {
			for (const input of ["json.py", "while.py"]) {
				const { h, scratch } = await setup();
				writeFileSync(join(scratch, "while.py"), "import json\nn = 3\nwhile n:\n    n -= 1\nprint(n)\n");
				const run = `cd ${scratch} && python3 while.py`;
				h.answer(/Permission required/, /allow python `while` loops this session/);
				assert.equal((await h.tool("bash", { command: run }, { id: "first" })).blocked, false);
				await h.toolResult("first");
				const asked = h.dialogs.length;
				assert.equal((await h.tool("bash", { command: run }, { id: "r" })).blocked, false);
				assert.equal(h.dialogs.length, asked, "the grant covers it");
				await blocked(h, "write", { path: join(scratch, input), content: "x" });
			}
		});
		it(`${mode}: a read-only script that a session grant allows does not hold up another one`, async () => {
			const { h, scratch } = await setup();
			writeFileSync(join(scratch, "while.py"), "n = 3\nwhile n:\n    n -= 1\nprint(n)\n");
			const loop = `python3 ${scratch}/while.py`;
			h.answer(/Permission required/, /allow python `while` loops this session/);
			await h.tool("bash", { command: loop }, { id: "first" });
			await h.toolResult("first");
			await h.tool("bash", { command: loop }, { id: "r" });
			const asked = h.dialogs.length;
			assert.equal((await h.tool("bash", { command: `python3 ${scratch}/count.py 5` }, { id: "s" })).blocked, false);
			assert.equal(h.dialogs.length, asked);
		});
	}
});
