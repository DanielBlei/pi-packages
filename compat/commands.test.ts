/** pi-rulebook's blocks and requests on the real pi, alone and beside pi-keeper (pi-rulebook/docs/adr/0002-rules-and-evidence.md, RB-32, RB-37 to RB-39). */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { type Home, home, KEEPER, openPi, type Pi, type PiOptions, RULEBOOK } from "./pi.ts";

const MARK = "marks/done";
const RUN = fauxToolCall("bash", { command: `mkdir -p marks && touch ${MARK}` });

/** A project whose rule keeps `touch` waiting for the user. */
function project(): Home {
	const at = home();
	const folder = join(at.agentDir, "pi-rulebook", "rules");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "touch.md"),
		"---\ndescription: Do not touch before the user asks.\non: command\ncondition: touch\\b\nunless-asked: (?i)^touch\\b\naction: block\n---\nAsk first.\n",
	);
	return at;
}
const opened: Pi[] = [];
async function open(at: Home, options: PiOptions): Promise<Pi> {
	const pi = await openPi(at, options);
	opened.push(pi);
	return pi;
}
afterEach(async () => {
	for (const pi of opened.splice(0)) {
		await pi.close();
		assert.deepEqual(pi.errors, [], "no extension threw");
	}
});
const count = (pi: Pi, type: string): number => pi.types.filter((one) => one === type).length;
/** What the model read back from its commands. */
const results = (pi: Pi): string =>
	JSON.stringify(pi.entries.filter((entry) => (entry.message as { role?: string } | undefined)?.role === "toolResult"));

test("a blocked command does not run, a request lets it run, and the next prompt needs a new one", async () => {
	const at = project();
	const pi = await open(at, { load: [RULEBOOK] });
	await pi.say(RUN, RUN);
	assert.equal(existsSync(join(at.cwd, MARK)), false);
	assert.match(results(pi), /It did not run/);
	assert.equal(count(pi, "pi-rulebook-fired"), 1, "two blocks in one run are one fire");

	await pi.ask("ok, touch it", RUN);
	assert.equal(existsSync(join(at.cwd, MARK)), true);
	assert.equal(count(pi, "pi-rulebook-fired"), 1);

	await pi.say(RUN);
	assert.equal(count(pi, "pi-rulebook-fired"), 2, "the request was used");
});

test("a request survives a resume", async () => {
	const at = project();
	const first = await open(at, { load: [RULEBOOK] });
	await first.ask("touch it", "Later.");
	const file = first.file();
	await first.close();
	const pi = await open(at, { load: [RULEBOOK], resume: file });
	await pi.say(RUN);
	assert.equal(existsSync(join(at.cwd, MARK)), true);
});

for (const [name, load] of [
	["pi-keeper first", [KEEPER, RULEBOOK]],
	["pi-rulebook first", [RULEBOOK, KEEPER]],
] as const)
	test(`${name}: a block stands beside pi-keeper, and a request ends it`, async () => {
		const at = project();
		const pi = await open(at, { load: [...load], mode: "rpc", select: () => "Yes" });
		await pi.say(RUN);
		assert.equal(existsSync(join(at.cwd, MARK)), false, "an approval in pi-keeper's dialog is no request");
		assert.equal(count(pi, "pi-rulebook-fired"), 1);
		assert.match(results(pi), /It did not run/);
		assert.equal(pi.dialogs.length, load[0] === KEEPER ? 1 : 0, "pi-keeper asks about a blocked command only when it loads first");
		await pi.ask("touch it", RUN);
		assert.equal(existsSync(join(at.cwd, MARK)), true);
	});

test("when-asked: a rule fires for the message that asks, and a steering message does not end it", async () => {
	const at = home();
	const folder = join(at.agentDir, "pi-rulebook", "rules");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "show.md"),
		"---\ndescription: Show it.\ncondition: I ran it\nrefire: true\nwhen-asked: (?i)^give me a command\\b\n---\nShow it and stop.\n",
	);
	let steer: (() => void) | undefined;
	const pi = await open(at, {
		load: [
			RULEBOOK,
			(api) =>
				api.on("turn_start", () => {
					steer?.();
					steer = undefined;
				}),
		],
	});
	await pi.ask("run the tests", "I ran it.");
	assert.equal(pi.corrections, 0);
	steer = () => void pi.session.prompt("only tcp", { streamingBehavior: "steer" });
	await pi.ask("Can you give me a command for the open ports?", "I ran it.", "Here it is.");
	assert.equal(pi.corrections, 1);
	await pi.ask("run the tests again", "I ran it.");
	assert.equal(pi.corrections, 1);
});

test("an edit in the same batch as the command ends the evidence", async () => {
	const at = home();
	const folder = join(at.agentDir, "pi-rulebook", "rules");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "touch.md"),
		"---\ndescription: Test before touching.\non: command\ncondition: touch\\b\nunless-ran: true\\b\naction: block\n---\nTest first.\n",
	);
	const pi = await open(at, { load: [RULEBOOK] });
	const proof = fauxToolCall("bash", { command: "true" });
	const batch = [fauxToolCall("write", { path: "a.txt", content: "x" }), RUN];
	// one answer with two calls
	await pi.say(proof, batch as unknown as typeof RUN);
	assert.equal(existsSync(join(at.cwd, "a.txt")), true);
	assert.equal(existsSync(join(at.cwd, MARK)), false);
	assert.match(results(pi), /It did not run/);
	await pi.say(proof, RUN);
	assert.equal(existsSync(join(at.cwd, MARK)), true);
});
