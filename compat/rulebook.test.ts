/**
 * pi-keeper and pi-rulebook together on the real pi: one engine at any time, no repeated correction, and no rule
 * that stops without a word (pi-rulebook/docs/adr/0003-beside-pi-keeper.md; MOVE-1 to MOVE-7 in pi-keeper/docs/adr/0010-rulebook.md).
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CLAIM, type Home, home, KEEPER, OLD_KEEPER, openPi, type Pi, RULEBOOK, writeRule } from "./pi.ts";

const BOTH = [
	[KEEPER, RULEBOOK],
	[RULEBOOK, KEEPER],
];
const withRule = (): Home => {
	const at = home();
	writeRule(at);
	return at;
};
/** Corrections that one prompt with CLAIM adds. */
async function claim(pi: Pi): Promise<number> {
	const before = pi.corrections;
	await pi.say(CLAIM);
	return pi.corrections - before;
}
const wrote = (pi: Pi, prefix: string): boolean => pi.types.some((type) => type.startsWith(prefix));
const rulesCommands = (pi: Pi): string[] => pi.commands().filter((name) => name.startsWith("rules"));
/** The packages that offer `/new-rule`. */
const newRule = (pi: Pi): string[] =>
	pi.templates().map((template) => /(pi-[a-z]+)\/prompt-templates\/new-rule\.md$/.exec(template)?.[1] ?? template);
const installNotices = (pi: Pi): string[] => pi.notices.filter((notice) => notice.includes("pi install npm:pi-rulebook"));

const opened: Pi[] = [];
async function open(...args: Parameters<typeof openPi>): Promise<Pi> {
	const pi = await openPi(...args);
	opened.push(pi);
	return pi;
}
afterEach(async () => {
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_RUNNER_PID;
	for (const pi of opened.splice(0)) {
		await pi.close();
		assert.deepEqual(pi.errors, [], "no extension threw");
	}
});

test("pi-keeper alone, without rules: no notice", async () => {
	const pi = await open(home(), { load: [KEEPER] });
	await pi.reload();
	assert.deepEqual(installNotices(pi), [], "the seeded example is not a rule of the user");
	assert.deepEqual(rulesCommands(pi), ["rules"]);
});

test("pi-keeper alone, with rules: they run, and one notice names pi-rulebook, also after /reload", async () => {
	const pi = await open(withRule(), { load: [KEEPER] });
	assert.equal(await claim(pi), 1);
	await pi.reload();
	assert.equal(installNotices(pi).length, 1);
	assert.match(installNotices(pi)[0] ?? "", /^warning: pi-keeper runs 1 rulebook rule of yours\. From 0\.4\.0 it will not/);
	assert.deepEqual([rulesCommands(pi), newRule(pi)], [["rules"], ["pi-keeper"]]);
});

test("pi-keeper alone, with rules only in pi-rulebook's folders: the notice says they cannot run", async () => {
	const at = home();
	writeRule(at, join(at.agentDir, "pi-rulebook", "rules"));
	const pi = await open(at, { load: [KEEPER] });
	assert.equal(await claim(pi), 0);
	assert.match(installNotices(pi).join(), /1 rulebook rule in pi-rulebook's folders cannot run without pi-rulebook/);
});

test("pi-rulebook alone: one correction, one /rules, one /new-rule", async () => {
	const pi = await open(withRule(), { load: [RULEBOOK] });
	assert.equal(await claim(pi), 1);
	assert.equal(await claim(pi), 0, "the correction is still in context");
	assert.deepEqual([rulesCommands(pi), newRule(pi), pi.notices], [["rules"], ["pi-rulebook"], []]);
});

for (const load of BOTH)
	test(`both, ${load[0] === KEEPER ? "pi-keeper" : "pi-rulebook"} first: pi-rulebook runs the rules, before and after /reload`, async () => {
		const pi = await open(withRule(), { load });
		for (const reloaded of [false, true]) {
			if (reloaded) await pi.reload();
			assert.equal(await claim(pi), reloaded ? 0 : 1);
			assert.deepEqual([rulesCommands(pi), newRule(pi), installNotices(pi)], [["rules"], ["pi-rulebook"], []]);
		}
		assert.equal(wrote(pi, "pi-keeper-rule"), false);
		assert.equal(wrote(pi, "pi-rulebook-fired"), true);
	});

test("pi-rulebook installed, then removed: /reload hands over each time and repeats nothing", async () => {
	const pi = await open(withRule(), { load: [KEEPER] });
	assert.equal(await claim(pi), 1);
	await pi.reloadWith(KEEPER, RULEBOOK);
	assert.equal(await claim(pi), 0, "pi-keeper's correction counts");
	assert.deepEqual([rulesCommands(pi), newRule(pi)], [["rules"], ["pi-rulebook"]]);
	await pi.runtime.newSession();
	assert.equal(await claim(pi), 1);
	assert.equal(wrote(pi, "pi-rulebook-fired"), true);
	await pi.reloadWith(KEEPER);
	assert.equal(await claim(pi), 0, "and pi-rulebook's correction counts for pi-keeper");
	assert.deepEqual([rulesCommands(pi), newRule(pi)], [["rules"], ["pi-keeper"]]);
	await pi.runtime.newSession();
	assert.equal(await claim(pi), 1);
	assert.equal(wrote(pi, "pi-keeper-rule-fired"), true);
});

test("evidence that one package recorded counts for the other", async () => {
	for (const [before, after] of [
		[RULEBOOK, KEEPER],
		[KEEPER, RULEBOOK],
	] as const) {
		const at = home();
		writeRule(at, undefined, "unless-ran: ^true\\b\n");
		const pi = await open(at, { load: [before] });
		assert.equal(await claim(pi), 1, "no proof yet");
		await pi.say(fauxToolCall("bash", { command: "true" }));
		await pi.reloadWith(after);
		assert.equal(await claim(pi), 0);
	}
});

test("a compaction that drops the correction lets the rule fire again", async () => {
	const pi = await open(withRule(), { load: [KEEPER, RULEBOOK] });
	assert.equal(await claim(pi), 1);
	pi.session.sessionManager.appendCompaction("summary", null as never, 1);
	await pi.reload();
	assert.equal(await claim(pi), 1);
});

test("a background child is not corrected by either package", async () => {
	process.env.PI_SUBAGENT_CHILD = "1";
	process.env.PI_SUBAGENT_RUNNER_PID = String(process.pid);
	const childEntry = KEEPER.replace("index.ts", "child-default.ts");
	for (const load of [[RULEBOOK], [KEEPER, RULEBOOK], [childEntry, RULEBOOK]]) {
		const pi = await open(withRule(), { load, mode: "print" });
		assert.equal(await claim(pi), 0);
		assert.deepEqual(
			pi.types.filter((type) => /^pi-(rulebook|keeper-(rule|ran)$|keeper-rule-)/.test(type)),
			[],
		);
	}
});

test("a foreground child is not corrected, whether the parent's rules run or are off for an old pi-keeper", async () => {
	for (const parentLoad of [[RULEBOOK], [OLD_KEEPER, RULEBOOK]]) {
		const at = withRule();
		const parent = await open(at, { load: parentLoad });
		const child = await open(at, { load: [RULEBOOK], mode: "print" });
		assert.equal(await claim(child), 0);
		assert.equal(wrote(child, "pi-rulebook"), false);
		await child.close();
		assert.equal(await claim(parent), 1);
	}
});

test("a pi started from a child's shell, pi -p, and a second main session all keep their rules", async () => {
	process.env.PI_SUBAGENT_CHILD = "1";
	process.env.PI_SUBAGENT_RUNNER_PID = String(process.pid + 1);
	const nested = await open(withRule(), { load: [RULEBOOK], mode: "print" });
	assert.equal(await claim(nested), 1);
	assert.deepEqual([nested.notices, nested.dialogs], [[], []]);
	await nested.close();
	const [first, second] = [await open(withRule(), { load: [RULEBOOK] }), await open(withRule(), { load: [RULEBOOK] })];
	assert.deepEqual([await claim(first), await claim(second)], [1, 1]);
});

test("a script that disposes each session, with no shutdown event, keeps its rules in every one", async () => {
	for (let task = 0; task < 3; task++) {
		const pi = await open(withRule(), { load: [RULEBOOK], mode: "print" });
		assert.equal(await claim(pi), 1, `session ${task + 1}`);
		pi.session.dispose();
	}
});

test("/new, /resume and /fork keep the rules running", async () => {
	for (const load of [[KEEPER], [KEEPER, RULEBOOK]]) {
		const pi = await open(withRule(), { load });
		assert.equal(await claim(pi), 1);
		const file = pi.file();
		await pi.runtime.newSession();
		assert.equal(await claim(pi), 1, "a new session has no correction yet");
		await pi.runtime.switchSession(file);
		assert.equal(await claim(pi), 0, "the resumed one has");
		const prompt = pi.entries.find((entry) => (entry.message as { role?: string } | undefined)?.role === "user");
		await pi.runtime.fork(prompt?.id as string);
		assert.equal(await claim(pi), 1, "forked before the correction");
		assert.deepEqual(rulesCommands(pi), ["rules"]);
	}
});

for (const load of [
	[OLD_KEEPER, RULEBOOK],
	[RULEBOOK, OLD_KEEPER],
])
	test(`pi-keeper 0.2.4, ${load[0] === OLD_KEEPER ? "first" : "second"}: only its rulebook runs, and pi-rulebook asks for the update`, async () => {
		const at = withRule();
		const pi = await open(at, { load });
		assert.equal(await claim(pi), 1);
		assert.equal(wrote(pi, "pi-rulebook"), false);
		assert.deepEqual([rulesCommands(pi), newRule(pi)], [["rules"], []], "0.2.4's template comes with its package, not its entry file");
		assert.equal(pi.notices.filter((notice) => /Update pi-keeper to 0\.3\.0/.test(notice)).length, 1);
		assert.equal(existsSync(join(at.agentDir, "pi-rulebook")), false, "no import and no folder");
	});

test("another extension's continuation survives a fire that asks for none, in both orders", async () => {
	for (const rules of [KEEPER, RULEBOOK])
		for (const first of [true, false]) {
			let turns = 0;
			const other = (pi: ExtensionAPI): void => {
				pi.on("turn_end", () => {
					turns++;
					return turns <= 4 ? { continue: true } : undefined;
				});
			};
			const at = home();
			writeRule(at, undefined, "refire: true\n");
			const pi = await open(at, { load: first ? [other, rules] : [rules, other] });
			await pi.say(CLAIM, CLAIM, CLAIM, CLAIM, CLAIM);
			assert.ok(turns >= 5, `${turns} turns`);
			await pi.close();
		}
});

test("a dialog left open at /reload does not block the next permission prompt", async () => {
	const pi = await open(withRule(), { load: [KEEPER, RULEBOOK] });
	void pi.session.prompt("/rules");
	void pi.session.prompt("/keeper"); // waits in line, and must not open later
	while (pi.dialogs.length === 0) await new Promise((resolve) => setImmediate(resolve));
	await pi.reload();
	const run = pi.say(fauxToolCall("bash", { command: "touch /somewhere/else" }));
	const deadline = Date.now() + 5_000;
	while (pi.dialogs.length === 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(pi.dialogs.length, 2, "the permission prompt opened");
	pi.closeDialogs();
	await run;
});

test("a project rule needs one review, asked by the package that runs the rules", async () => {
	const at = home();
	writeRule(at, join(at.cwd, ".pi", "rules"));
	const pi = await open(at, { load: [KEEPER, RULEBOOK], select: () => "Load them" });
	assert.equal(pi.dialogs.length, 1);
	assert.equal(await claim(pi), 1);
	const trust = (name: string): string => join(at.agentDir, name, "trusted-rules.json");
	assert.deepEqual([existsSync(trust("pi-rulebook")), existsSync(trust("pi-keeper"))], [true, false]);
});

test("pi-keeper's figures are taken over once, and its approvals are not", async () => {
	const at = home();
	writeRule(at, join(at.cwd, ".pi", "rules"));
	const before = await open(at, { load: [KEEPER], select: () => "Load them" });
	assert.equal(await claim(before), 1);
	await before.close();
	const pi = await open(at, { load: [KEEPER, RULEBOOK], select: () => "Load them" });
	assert.equal(pi.dialogs.length, 1, "the rule is reviewed again, with its whole text");
	assert.equal(await claim(pi), 1);
	const fires = JSON.parse(readFileSync(join(at.agentDir, "pi-rulebook", "rule-fires.json"), "utf8")) as {
		projects: Record<string, object>;
	};
	assert.deepEqual(Object.values(fires.projects), [{ claims: 2 }]);
	writeFileSync(join(at.cwd, ".pi", "rules", "claims.md"), "---\ndescription: x\ncondition: changed\n---\ny\n");
	await pi.close();
	const changed = await open(at, { load: [RULEBOOK], select: () => "Ignore" });
	assert.equal(changed.dialogs.length, 1, "a changed file is asked about again");
});

test("the dialog lock is the same file in both packages: they share its queue", () => {
	const lock = (entry: string): string => readFileSync(join(entry, "..", "dialog-lock.ts"), "utf8");
	assert.equal(lock(KEEPER), lock(RULEBOOK));
});

test("the regex check runs from an install outside pi's own tree", async () => {
	for (const [entry, probed] of [
		[RULEBOOK, "pi-rulebook-probed"],
		[KEEPER, "pi-keeper-rule-probed"],
	] as const) {
		const at = home();
		const source = dirname(dirname(entry));
		const installed = join(at.agentDir, "node_modules", "installed");
		for (const part of ["package.json", "extensions", "prompts", "prompt-templates"])
			cpSync(join(source, part), join(installed, part), { recursive: true });
		const pi = await open(at, { load: [join(installed, "extensions", "index.ts")], mode: "rpc", select: () => "Yes" });
		const path = join(at.agentDir, entry === RULEBOOK ? "pi-rulebook" : "pi-keeper", "rules", "new.md");
		await pi.say(fauxToolCall("write", { path, content: "---\ndescription: d\ncondition: \\btests pass\\b\n---\nQuote it.\n" }));
		assert.equal(existsSync(path), true);
		const check = JSON.stringify(pi.entries.find((entry) => entry.customType === probed));
		assert.match(check, /Rule new/);
		assert.doesNotMatch(check, /could not run|did not finish/);
	}
});
