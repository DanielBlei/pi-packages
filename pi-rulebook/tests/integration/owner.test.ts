/** Who runs the rules (docs/adr/0003-beside-pi-keeper.md, docs/adr/0004-trust.md). */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isChild, oldKeeperLoaded, PRESENCE } from "../../extensions/owner.ts";
import { RULE_FIRED_ENTRY, RULE_MESSAGE } from "../../extensions/rulebook.ts";
import type { Harness, Sandbox } from "../mocks/pi.ts";
import { BREAKS, NO_CLAIMS, projectRules, sandboxed, start, writeRule } from "../mocks/rules.ts";

const KEEPER = "/ext/pi-keeper/index.ts";
const OLD_KEEPER = [
	{ name: "keeper", path: KEEPER },
	{ name: "rules", path: KEEPER },
];
const print = { mode: "print", hasUI: false } as const;

function withRule(): Sandbox {
	const sb = sandboxed();
	writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
	return sb;
}
const ask = (h: Harness): boolean => {
	const question = { active: false };
	h.emit(PRESENCE, question);
	return question.active;
};
async function corrections(h: Harness): Promise<number> {
	const before = h.delivered(RULE_MESSAGE).length;
	await h.prompt("go");
	await h.toolResult("t", { command: "npm test" }, { toolName: "bash" });
	await h.turnEnd(BREAKS);
	await h.settle();
	return h.delivered(RULE_MESSAGE).length - before;
}

afterEach(() => {
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_RUNNER_PID;
});

describe("the presence question", () => {
	// OWN-1
	it("is answered from the factory on: before this extension's own session_start, and after it", async () => {
		const h = await start(withRule());
		assert.equal(ask(h), true);
		await h.session();
		assert.equal(ask(h), true);
		assert.doesNotThrow(() => h.emit(PRESENCE, undefined));
	});

	// OWN-2
	it("a child answers yes, so that pi-keeper does not police it instead", async () => {
		process.env.PI_SUBAGENT_CHILD = "1";
		const h = await start(withRule(), { ui: "none" });
		await h.session();
		assert.equal(ask(h), true);
		assert.equal(await corrections(h), 0);
	});
});

describe("beside an old pi-keeper", () => {
	// OWN-3
	it("is recognised by one path that owns /keeper and /rules, whatever number pi added", () => {
		const loaded = (...commands: Array<[string, string]>) =>
			oldKeeperLoaded({
				getCommands: () => commands.map(([name, path]) => ({ name, source: "extension", sourceInfo: { path } })) as never,
			});
		assert.equal(loaded(["keeper", KEEPER], ["rules", KEEPER]), true);
		assert.equal(loaded(["keeper:1", "/a"], ["rules:1", "/a"], ["keeper:2", "/b"], ["rules:2", "/b"]), true);
		assert.equal(loaded(["keeper", KEEPER]), false, "0.3 has not registered /rules when it is asked");
		assert.equal(loaded(["keeper", KEEPER], ["rules", "/ext/other.ts"]), false, "another extension's /rules");
		assert.equal(loaded(), false);
	});

	// OWN-4
	it("does nothing but ask for the update: no fire, record, import or folder", async () => {
		const sb = withRule();
		mkdirSync(join(sb.agentDir, "pi-keeper"), { recursive: true });
		writeFileSync(join(sb.agentDir, "pi-keeper", "rule-fires.json"), "{}");
		const h = await start(sb, { commands: OLD_KEEPER });
		assert.equal(ask(h), false);
		await h.session();
		assert.equal(ask(h), false);
		assert.equal(await corrections(h), 0);
		assert.deepEqual(h.entries, []);
		assert.deepEqual(readdirSync(join(sb.agentDir, "pi-rulebook")), ["rules"], "only the folder of the test's own rule");
		assert.deepEqual(readdirSync(join(sb.agentDir, "pi-rulebook", "rules")), ["no-claims.md"]);
		assert.equal(h.notifications.length, 1);
		assert.match(h.notifications[0]?.message ?? "", /Update pi-keeper to 0\.3\.0 or later/);
	});

	it("says nothing without a UI", async () => {
		const h = await start(withRule(), { commands: OLD_KEEPER, ui: "none" });
		await h.session();
		assert.deepEqual(h.notifications, []);
	});
});

describe("a subagent is not policed", () => {
	// CHILD-1
	it("background: the marker, and a runner pid that is this process or absent", () => {
		assert.equal(isChild(print, 0, { PI_SUBAGENT_CHILD: "1" }, 7), true);
		assert.equal(isChild(print, 0, { PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_RUNNER_PID: "7" }, 7), true);
		assert.equal(isChild(print, 0, { PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_RUNNER_PID: "8" }, 7), false, "a pi from a child's shell");
		assert.equal(isChild(print, 0, {}, 7), false);
	});

	// CHILD-2
	it("foreground: print mode without a UI beside a main session; alone it is pi -p", async () => {
		const sb = withRule();
		const alone = await start(sb, { ui: "none" });
		await alone.session();
		assert.equal(await corrections(alone), 1);
		await alone.shutdown();

		const parent = await start(sb);
		await parent.session();
		const child = await start(sb, { ui: "none" });
		await child.session();
		assert.equal(await corrections(child), 0);
		assert.deepEqual(child.entries, []);
		await child.shutdown();
		assert.equal(await corrections(parent), 1, "the child's end does not turn the parent off");
	});

	// CHILD-3
	it("two main sessions both keep their rules, and a reload does too; a parent that yields still counts", async () => {
		const sb = withRule();
		const first = await start(sb);
		await first.session();
		const second = await start(sb, { ui: "rpc" });
		await second.session();
		assert.deepEqual([await corrections(first), await corrections(second)], [1, 1]);
		await first.shutdown("reload");
		await second.shutdown();
		const reloaded = await start(sb, { ui: "none" });
		await reloaded.session("reload");
		assert.equal(await corrections(reloaded), 1, "nobody is left in the set");
		await reloaded.shutdown();

		const yields = await start(sb, { commands: OLD_KEEPER });
		await yields.session();
		const child = await start(sb, { ui: "none" });
		await child.session();
		assert.equal(await corrections(child), 0);
	});
});

// BASE-3
describe("a problem at the start is a warning, and the rules still run", () => {
	it("a broken config, a broken file to import and a state folder that cannot be written", async () => {
		const sb = withRule();
		writeFileSync(join(sb.agentDir, "pi-rulebook.json"), "{ broken");
		mkdirSync(join(sb.agentDir, "pi-keeper"), { recursive: true });
		writeFileSync(join(sb.agentDir, "pi-keeper", "rule-fires.json"), "{ broken");
		const h = await start(sb);
		await h.session();
		assert.equal(h.notifications.filter((n) => n.type === "warning").length, 2, JSON.stringify(h.notifications));
		assert.equal(await corrections(h), 1);

		const locked = withRule();
		chmodSync(join(locked.agentDir, "pi-rulebook"), 0o500);
		try {
			const other = await start(locked);
			await other.session();
			assert.equal(await corrections(other), 1);
		} finally {
			chmodSync(join(locked.agentDir, "pi-rulebook"), 0o700);
		}
	});
});

// FILE-6
it("a session that pi-keeper's rulebook worked in: its correction is not repeated", async () => {
	const at = new Date().toISOString();
	const h = await start(withRule(), {
		entries: [
			{ type: "custom_message", id: "k1", timestamp: at, customType: "pi-keeper-rule", content: "x", details: { rules: ["no-claims"] } },
			{ type: "custom", id: "k2", timestamp: at, customType: "pi-keeper-rule-fired", data: { rule: "no-claims", kind: "user", at } },
		],
	});
	await h.session("resume");
	assert.equal(await corrections(h), 0);
	assert.match(h.renderEntry("pi-keeper-rule-fired", { rule: "no-claims" }).join(""), /rule fired: no-claims/);
	await h.compact();
	assert.equal(await corrections(h), 1);
	assert.equal(h.records(RULE_FIRED_ENTRY).length, 1);
});

// TRUST-3
it("without a UI a project rule that nobody reviewed stays out, and nothing asks", async () => {
	const sb = sandboxed();
	writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2], projectRules(sb));
	const h = await start(sb, { ui: "none" });
	await h.session();
	assert.equal(await corrections(h), 0);
	assert.deepEqual(h.dialogs, []);
	assert.equal(existsSync(join(sb.agentDir, "pi-rulebook", "trusted-rules.json")), false);
});

// LOCK-2
it("a review left open at shutdown does not block the next session's review", async () => {
	const sb = sandboxed();
	writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2], projectRules(sb));
	const first = await start(sb);
	first.answer(/Load a rulebook rule/, "hang");
	void first.session();
	while (first.dialogs.length === 0) await new Promise((resolve) => setImmediate(resolve));
	await first.shutdown("reload");
	const next = await start(sb);
	next.answer(/Load a rulebook rule/, "Load them");
	await next.session("reload");
	assert.equal(await corrections(next), 1);
});
