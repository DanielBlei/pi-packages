/** `/rules` and `/new-rule` (docs/adr/0002-rules-and-evidence.md). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEY, type Harness, type Sandbox } from "../mocks/pi.ts";
import { BREAKS, NO_CLAIMS, projectRules, sandboxed, start, stateOf, userRules, writeRule } from "../mocks/rules.ts";
import { sha256 } from "../../extensions/project.ts";
import { RULE_EDITED_ENTRY, RULE_MESSAGE } from "../../extensions/rulebook.ts";

describe("/rules renders the rulebook", () => {
	it("in a TUI it opens the coloured panel: name, source, fires and description", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		await h.prompt("go");
		await h.turnEnd(BREAKS);
		h.answer(/Rulebook rules/, "esc");
		await h.command("rules");
		const panel = h.dialogs.at(-1);
		assert.equal(panel?.kind, "custom", "a panel, not a muted notification");
		assert.match(panel?.title ?? "", /Rulebook rules/);
		assert.match(panel?.title ?? "", /no-claims/);
		assert.match(panel?.title ?? "", /user/);
		assert.match(panel?.title ?? "", /1 fire/);
		assert.match(panel?.title ?? "", /Do not claim tests pass/);
		assert.match(panel?.title ?? "", /Enter opens/, "the footer says how to get more");
		assert.deepEqual(
			h.notifications.filter((n) => /Rulebook rules/.test(n.message)),
			[],
			"no plain-text listing when a panel opened",
		);
	});

	it("session start alone creates the folder and the example, so an updated install is retrofitted", async () => {
		const sb = sandboxed();
		const h = await start(sb);
		await h.session();
		assert.equal(existsSync(join(userRules(sb), "example-rule.md")), true);
	});

	it("on a fresh install /rules creates the folder, seeds the example, switched off, and lists it", async () => {
		const sb = sandboxed();
		const dir = userRules(sb);
		assert.equal(existsSync(dir), false);
		const h = await start(sb);
		await h.session();
		h.answer(/Rulebook rules/, "esc");
		await h.command("rules");
		assert.equal(existsSync(join(dir, "example-rule.md")), true, "the example is written");
		const panel = h.dialogs.at(-1);
		assert.equal(panel?.kind, "custom", "something is shown, not nothing");
		assert.match(panel?.title ?? "", /example-rule/);
		assert.match(panel?.title ?? "", /example-rule · user · off/);
	});

	// RB-21
	it("Enter opens one rule as a panel; Esc goes back to the list, which Esc closes", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		h.answer(/Rulebook rules/, { keys: [KEY.enter] });
		h.answer(/Rule no-claims \(user\)/, "esc");
		h.answer(/Rulebook rules/, "esc");
		await h.command("rules");
		const titles = h.dialogs.map((d) => d.title);
		assert.equal(titles.length, 3);
		assert.match(titles[1] ?? "", /Settings/);
		assert.match(titles[1] ?? "", /Enabled +on/);
		assert.match(titles[1] ?? "", /Judge model +default \(the session's model\)/);
		assert.deepEqual(h.dialogs[1]?.options.slice(0, 7), ["Enabled", "Reads", "On a match", "My request", "Judge", "Judge model", "Refire"]);
	});

	it("without a TUI, /rules <name> prints that one rule; an unknown name says so", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		writeRule(sb, "other.md", "description: Another rule.\ncondition: (?i)\\bother thing\\b", "Other body.");
		const h = await start(sb, { ui: "none" });
		await h.session();
		await h.command("rules", "no-claims");
		const shown = h.notifications.at(-1);
		assert.equal(shown?.type, "info");
		assert.match(shown?.message ?? "", /no-claims \(user\) — not fired/);
		assert.match(shown?.message ?? "", /Do not claim tests pass when they did not run\./);
		assert.match(shown?.message ?? "", /condition: \(\?i\)\\ball tests pass\\b/);
		assert.match(shown?.message ?? "", /Run the tests with `npm test`, then quote the line that shows the result\./);
		assert.doesNotMatch(shown?.message ?? "", /Other body\./, "only the named rule is printed");

		await h.command("rules", "nope");
		const missing = h.notifications.at(-1);
		assert.equal(missing?.type, "error");
		assert.match(missing?.message ?? "", /No rulebook rule is named nope\. Known: no-claims, other/);
	});

	it("without a TUI it notifies the plain listing, including the files it skipped", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		writeRule(sb, "broken.md", "description: Broken.\ncondition: (?i)[", "body");
		const h = await start(sb, { ui: "none" });
		await h.session();
		await h.prompt("go");
		await h.command("rules");
		const text = h.notifications.at(-1)?.message ?? "";
		assert.match(text, /no-claims · user · not fired yet · Do not claim tests pass/);
		assert.match(text, /broken\.md · skipped: the condition does not compile/);
		assert.match(text, /New rules go in/);
	});
});

describe("lifetime fire counts", () => {
	async function rulesListing(h: Harness): Promise<string> {
		h.answer(/Rulebook rules/, "esc");
		await h.command("rules");
		return h.dialogs.at(-1)?.title ?? "";
	}
	const readStore = (sb: Sandbox): { user: Record<string, number>; projects: Record<string, Record<string, number>> } =>
		JSON.parse(readFileSync(stateOf(sb, "rule-fires.json"), "utf8"));

	it("a user rule that fires in two sessions shows 2 in the second", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const first = await start(sb);
		await first.session();
		assert.match(await rulesListing(first), /not fired yet/);
		await first.prompt("go");
		await first.turnEnd(BREAKS);
		assert.match(await rulesListing(first), /1 fire · fired this session/);

		const second = await start(sb);
		await second.session();
		const before = await rulesListing(second);
		assert.match(before, /1 fire/, "the lifetime count from the first session");
		assert.doesNotMatch(before, /fired this session/);
		await second.prompt("go");
		await second.turnEnd(BREAKS);
		assert.match(await rulesListing(second), /2 fires · fired this session/);
	});

	it("a project rule is counted per project; a user rule across projects", async () => {
		const sb = sandboxed();
		const other = { ...sb, cwd: join(sb.root, "other") };
		mkdirSync(join(other.cwd, ".git"), { recursive: true });
		writeRule(sb, "global.md", "description: Global.\ncondition: (?i)\\ball tests pass\\b", "Global fix.");
		writeRule(sb, "local.md", "description: Local.\ncondition: (?i)\\beverything is done\\b", "Local fix.", projectRules(sb));
		writeRule(other, "local.md", "description: Local.\ncondition: (?i)\\beverything is done\\b", "Local fix.", projectRules(other));

		for (const box of [sb, sb, other]) {
			const h = await start(box);
			h.answer(/Load .*rulebook rule/, "Load them");
			await h.session();
			await h.prompt("go");
			await h.turnEnd(BREAKS);
		}
		const store = readStore(sb);
		assert.deepEqual(store.user, { global: 3 }, "a user rule is counted across all projects");
		assert.deepEqual(
			Object.values(store.projects)
				.map((counts) => counts.local)
				.sort(),
			[1, 2],
			"a project rule is counted in its own project",
		);

		const again = await start(other); // reviewed already: no prompt
		await again.session();
		const listing = await rulesListing(again);
		assert.match(listing, /global.*3 fires/);
		assert.match(listing, /local · project · 1 fire · Local/);
	});
});

describe("/rules changes a rule", () => {
	const edited = (h: Harness) =>
		h.entries
			.filter((e) => e.type === "custom" && e.customType === RULE_EDITED_ENTRY)
			.map((e) => (e as unknown as { data: Record<string, string> }).data);

	// RB-16, RB-18
	it("Enabled off writes enabled: false, logs the change, and the rule stops firing but stays listed", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		h.answer(/Rule no-claims/, { keys: [KEY.enter, KEY.escape] });
		await h.command("rules", "no-claims");
		assert.match(readFileSync(file, "utf8"), /enabled: false\n---/);
		assert.deepEqual(edited(h), [{ rule: "no-claims", file, key: "enabled", from: "true", to: "false" }]);
		await h.prompt("go");
		await h.turnEnd(BREAKS);
		assert.equal(h.delivered(RULE_MESSAGE).length, 0, "a rule that is off never fires");
		h.answer(/Rulebook rules/, "esc");
		await h.command("rules");
		assert.match(h.dialogs.at(-1)?.title ?? "", /no-claims · user · off · /);
	});

	// RB-19
	it("a project rule changed in /rules stays approved: no review, it still fires, the trust store has the new hash", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2], projectRules(sb));
		const h = await start(sb);
		h.answer(/Load .*rulebook rule/, "Load them");
		await h.session();
		// Refire is the seventh row
		h.answer(/Rule no-claims \(project\)/, { keys: [...Array(6).fill(KEY.down), KEY.enter, KEY.escape] });
		await h.command("rules", "no-claims");
		assert.match(readFileSync(file, "utf8"), /refire: true/);
		await h.prompt("go");
		await h.turnEnd(BREAKS);
		assert.equal(h.delivered(RULE_MESSAGE).length, 1, "approved without a second review");
		const store = JSON.parse(readFileSync(stateOf(sb, "trusted-rules.json"), "utf8")) as Record<string, string>;
		assert.equal(store[file], sha256(readFileSync(file, "utf8")));
		const again = await start(sb);
		await again.session(); // no "Load" answer scripted: a review dialog here would throw
	});

	// RB-18
	it("judge: evidence is refused on a rule without unless-ran; nothing is written", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const before = readFileSync(file, "utf8");
		const h = await start(sb);
		await h.session();
		h.answer(/Rule no-claims/, { keys: [...Array(4).fill(KEY.down), KEY.enter, KEY.escape] });
		await h.command("rules", "no-claims");
		assert.equal(readFileSync(file, "utf8"), before);
		assert.deepEqual(edited(h), []);
	});

	// RB-18
	it("Reads is picked from a list, then a match can block", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		h.answer(/Rule no-claims/, { keys: [KEY.down, KEY.enter, KEY.down, KEY.enter, KEY.down, KEY.enter, KEY.escape] });
		await h.command("rules", "no-claims");
		assert.match(readFileSync(file, "utf8"), /on: command\naction: block\n---/);
	});

	// RB-41
	it("My request switches the mode, and is refused on a rule without a request regex", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}\nunless-asked: ^claim`, NO_CLAIMS[2]);
		const plain = writeRule(sb, "plain.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const before = readFileSync(plain, "utf8");
		const h = await start(sb);
		await h.session();
		for (const name of ["no-claims", "plain"]) {
			h.answer(new RegExp(`Rule ${name}`), { keys: [KEY.down, KEY.down, KEY.down, KEY.enter, KEY.escape] });
			await h.command("rules", name);
		}
		assert.match(readFileSync(file, "utf8"), /\nwhen-asked: \^claim\n/);
		assert.equal(readFileSync(plain, "utf8"), before);
	});

	// RB-17
	it("the judge model is picked from pi's models and kept in pi-rulebook.json by file; the judge then asks that model", async () => {
		const sb = sandboxed();
		const file = writeRule(
			sb,
			"no-claims.md",
			`${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}\nunless-ran: \\bnpm test\\b\njudge: evidence`,
			NO_CLAIMS[2],
		);
		const h = await start(sb);
		h.knownModels.push({ provider: "acme", id: "tiny-judge" });
		await h.session();
		// Judge model row, open the picker, filter, pick
		h.answer(/Rule no-claims/, { keys: [...Array(5).fill(KEY.down), KEY.enter, ..."tiny", KEY.enter, KEY.escape] });
		await h.command("rules", "no-claims");
		const config = JSON.parse(readFileSync(join(sb.agentDir, "pi-rulebook.json"), "utf8")) as { ruleJudgeModels: Record<string, string> };
		assert.deepEqual(config.ruleJudgeModels, { [file]: "acme/tiny-judge" });
		await h.prompt("go");
		h.modelReply = () => "yes";
		await h.toolResult("t1", { command: "npm test" }, { toolName: "bash" });
		await h.turnEnd(BREAKS);
		assert.equal(h.modelCalls.at(-1)?.model, "acme/tiny-judge");
	});

	// RB-17
	it("an own judge model pi does not know is no model: the claim fires as no verdict, never on another provider", async () => {
		const sb = sandboxed();
		const file = writeRule(
			sb,
			"no-claims.md",
			`${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}\nunless-ran: \\bnpm test\\b\njudge: evidence`,
			NO_CLAIMS[2],
		);
		writeFileSync(join(sb.agentDir, "pi-rulebook.json"), JSON.stringify({ ruleJudgeModels: { [file]: "gone/model" } }));
		const h = await start(sb);
		await h.session();
		await h.prompt("go");
		await h.toolResult("t1", { command: "npm test" }, { toolName: "bash" });
		await h.turnEnd(BREAKS);
		assert.equal(h.modelCalls.length, 0);
		assert.equal(h.delivered(RULE_MESSAGE).length, 1);
		assert.ok(h.notifications.some((n) => /no-claims: its judge model "gone\/model" is not a model pi knows/.test(n.message)));
	});

	// RB-20
	it("Rewrite the match hands the user's words to the model, fenced, after the run when one is going", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		h.idle = false;
		// the first row of the second tab
		h.answer(/Rule no-claims/, { keys: ["\t", KEY.enter, ..."fires on ```not yet```", KEY.enter] });
		await h.command("rules", "no-claims");
		const sent = h.userMessages.at(-1);
		assert.equal(sent?.options?.deliverAs, "followUp");
		const text = String(sent?.content);
		assert.match(text, new RegExp(`Change the rulebook rule "no-claims" in ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
		assert.match(text, /````\nfires on ```not yet```\n````/, "a fence longer than any inside");
		assert.equal((sent?.options as { expandPromptTemplates?: boolean } | undefined)?.expandPromptTemplates, undefined);
	});

	// RB-20
	it("New rule sends /new-rule with the user's words, as a template", async () => {
		const sb = sandboxed();
		writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		h.answer(/Rulebook rules/, { keys: [KEY.down, KEY.enter] });
		h.answer(/New rule/, { input: "claims it is   deployed project" });
		await h.command("rules");
		const sent = h.userMessages.at(-1);
		assert.equal(sent?.content, "/new-rule claims it is deployed project");
		assert.deepEqual(sent?.options, { expandPromptTemplates: true });
	});
});

// RB-23, RB-27
describe("Review the rule…", () => {
	it("it hands the model the rule's figures and last fires, and asks it to wait", async () => {
		const sb = sandboxed();
		const file = writeRule(sb, "no-claims.md", `${NO_CLAIMS[0]}\n${NO_CLAIMS[1]}`, NO_CLAIMS[2]);
		const h = await start(sb);
		await h.session();
		await h.prompt("go");
		await h.turnEnd(BREAKS);
		await h.settle();
		// the second row of the second tab
		h.answer(/Rule no-claims/, { keys: ["\t", KEY.down, KEY.enter] });
		await h.command("rules", "no-claims");
		assert.match(h.dialogs.at(-1)?.title ?? "", /Settings \/ Ask the model \/ Rule \/ Stats/);
		const text = String(h.userMessages.at(-1)?.content);
		assert.match(text, new RegExp(`Review the rulebook rule "no-claims" in ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`));
		assert.match(text, /1 fire · regex 1/);
		assert.match(text, /“All tests pass\.” · regex · no chance/);
		assert.match(text, /Do not save anything yet/);
	});
});

describe("the four rule folders", () => {
	// FILE-2, FILE-4
	it("a rule is listed, changed in place and followed in each, and pi-keeper's own files stay as they are", async () => {
		const sb = sandboxed();
		const keeper = join(sb.agentDir, "pi-keeper");
		mkdirSync(keeper, { recursive: true });
		const own = { "rule-fires.json": "{}", "rule-stats.json": "{}", "trusted-rules.json": "{}" };
		for (const [name, text] of Object.entries(own)) writeFileSync(join(keeper, name), text);
		writeFileSync(join(sb.agentDir, "pi-keeper.json"), "{}");
		const folders = [userRules(sb), join(keeper, "rules"), projectRules(sb), join(sb.cwd, ".pi", "rules")];
		const files = folders.map((dir, i) => writeRule(sb, `rule-${i}.md`, `description: Rule ${i}.\n${NO_CLAIMS[1]}`, "Fix it.", dir));
		const h = await start(sb);
		h.answer(/Load 2 rulebook rules/, "Load them");
		await h.session();
		for (const [i, file] of files.entries()) {
			// Refire is the seventh row
			h.answer(new RegExp(`Rule rule-${i}`), { keys: [...Array(6).fill(KEY.down), KEY.enter, KEY.escape] });
			await h.command("rules", `rule-${i}`);
			assert.match(readFileSync(file, "utf8"), /refire: true/, file);
		}
		await h.prompt("go");
		await h.turnEnd(BREAKS);
		await h.settle();
		for (const i of folders.keys()) assert.match(h.delivered(RULE_MESSAGE)[0] ?? "", new RegExp(`Rule: rule-${i}`));
		for (const [name, text] of Object.entries(own)) assert.equal(readFileSync(join(keeper, name), "utf8"), text, name);
		assert.equal(readFileSync(join(sb.agentDir, "pi-keeper.json"), "utf8"), "{}");
	});
});

// OWN-5, RB-12
it("/rules and /new-rule are offered only where the rules run", async () => {
	const offered = async (h: Harness): Promise<[boolean, number]> => {
		assert.equal(h.commands.has("rules"), false, "not before session_start: pi-keeper asks first");
		await h.session();
		const paths = (await h.fire("resources_discover", { reason: "startup" })).flatMap(
			(result) => (result as { promptPaths?: string[] } | undefined)?.promptPaths ?? [],
		);
		for (const path of paths) assert.match(readFileSync(path, "utf8"), /^---\ndescription: Write a rulebook rule/);
		return [h.commands.has("rules"), paths.length];
	};
	const sb = sandboxed();
	assert.deepEqual(await offered(await start(sb)), [true, 1]);
	assert.deepEqual(await offered(await start(sb, { ui: "none" })), [false, 0], "a child of the session above");
	const old = ["keeper", "rules"].map((name) => ({ name, path: "/ext/pi-keeper/index.ts" }));
	assert.deepEqual(await offered(await start(sb, { commands: old })), [false, 0]);
});
