/**
 * End-to-end flows: project rules and workflow commands.
 */

import { describe, before, it, after } from "node:test";
import { startPi, type Harness, restoreBell } from "../mocks/pi.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { sandboxed, PERMISSION, telemetry, PACKAGE_ROOT, notes, writeRules, rulesFile, trustStore } from "../mocks/flows.ts";

after(() => restoreBell());

describe("flow 2: trust review of a hand-edited rules file", () => {
	const sb = sandboxed();
	before(() => writeRules(sb, { allow: ["Bash(make build *)"], deny: ["Bash(npm publish *)"] }));

	it("ignoring the review leaves the allow rule inactive and the deny rule active", async () => {
		const h = await startPi({ sandbox: sb });
		h.answer(/Load 1 allow rule/, "Ignore for this session");
		await h.session();
		assert.deepEqual(
			telemetry(h, "rules-review").map((e) => [e.choice, e.rules]),
			[["ignore", 1]],
		);
		assert.match(h.dialogs[0].title, /make build \*/);

		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "make build -j4" })).blocked, false);
		assert.equal(h.dialogs.length, 2, "the allow rule did not apply: it asked");

		const denied = await h.tool("bash", { command: "npm publish --dry-run" });
		assert.equal(denied.blocked, true);
		assert.match(denied.reason ?? "", /blocked by the project rule Bash\(npm publish \*\)/);
		assert.equal(h.dialogs.length, 2);
		assert.equal(telemetry(h, "decide").pop()?.matcher, "projectDeny");
		h.assertNoPendingAnswers();
	});

	it("loading it next session makes the allow rule run silently and records trust", async () => {
		const h = await startPi({ sandbox: sb });
		h.answer(/Load 1 allow rule/, "Load them");
		await h.session();
		assert.deepEqual(
			telemetry(h, "rules-review").map((e) => [e.choice, e.rules]),
			[["load", 1]],
		);
		assert.ok(trustStore(sb)[rulesFile(sb)]);
		assert.ok(notes(h).some((m) => /Loaded 1 allow rule/.test(m)));

		assert.equal((await h.tool("bash", { command: "make build -j4" })).blocked, false);
		assert.equal(h.dialogs.length, 1, "only the review");
		assert.equal(telemetry(h, "decide").pop()?.matcher, "projectAllowBash");

		// edited mid-run (as the model could): untrusted until the next prompt's review
		writeRules(sb, { allow: ["Bash(make build *)", "Bash(make test *)"], deny: ["Bash(npm publish *)"] });
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "make build -j4" })).blocked, false);
		assert.equal(h.dialogs.length, 2, "the edited file's rules are inactive: asked");

		h.answer(/Load 2 allow rules/, "Load them");
		await h.prompt("go on");
		assert.equal((await h.tool("bash", { command: "make test" })).blocked, false);
		assert.equal(h.dialogs.length, 3, "reviewed at the prompt, then silent");
		h.assertNoPendingAnswers();
	});
});

describe("flow 2b: a rules file that cannot be read", () => {
	const sb = sandboxed();
	before(() => writeRules(sb, { deny: ["Bash(npm publish *)"] }));

	it("/permissions add says it was not saved and leaves the file alone", { skip: process.getuid?.() === 0 }, async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		const content = readFileSync(rulesFile(sb), "utf8");
		chmodSync(rulesFile(sb), 0o000);
		try {
			await h.command("permissions", "add ask git push *");
		} finally {
			chmodSync(rulesFile(sb), 0o600);
		}
		assert.match(notes(h).join("\n"), /Could not save to .*cannot be read \(EACCES\); not overwriting it/);
		assert.equal(readFileSync(rulesFile(sb), "utf8"), content);
	});
});

describe("flow 7: workflow command grants", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({
			sandbox: sb,
			commands: [{ name: "commit", source: "prompt", path: join(PACKAGE_ROOT, "tests", "fixtures", "commit-template.md") }],
		});
		await h.session();
	});

	it("/commit grants git add and git commit for the run; git push still asks", async () => {
		await h.prompt("/commit tidy");
		assert.ok(
			notes(h).some((m) => /\/commit may run without asking during this run: .*git add \*, git commit \*/.test(m)),
			notes(h).join("\n"),
		);
		assert.equal((await h.tool("bash", { command: "git add ." })).blocked, false);
		assert.equal((await h.tool("bash", { command: "git commit -m x" })).blocked, false);
		assert.equal(h.dialogs.length, 0);
		assert.equal(h.renderCall("bash", "never-ran").length, 1);

		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("bash", { command: "git push" })).blocked, true);
		assert.equal(h.dialogs.length, 1);
	});

	it("the bash row says which grant allowed the call", async () => {
		await h.prompt("/commit again");
		await h.tool("bash", { command: "git commit -m y" }, { id: "granted" });
		assert.equal(h.renderCall("bash", "granted").at(-1), "  allowed by /commit: git commit *");
	});

	it("after agent_end the grant is gone", async () => {
		await h.agentEnd();
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "git commit -m z" })).blocked, false);
		assert.equal(h.dialogs.length, 2);
	});

	it("a queued steer neither starts nor ends a grant", async () => {
		await h.prompt("/commit once more");
		await h.prompt("/commit not a new run", { streaming: "steer" });
		assert.equal((await h.tool("bash", { command: "git add ." })).blocked, false);
		await h.prompt("plain steer", { streaming: "steer" });
		assert.equal((await h.tool("bash", { command: "git add ." })).blocked, false, "still granted");
		await h.agentEnd();
	});

	it("in plan mode the grants are ignored", async () => {
		await h.command("mode", "plan");
		await h.prompt("/commit in plan");
		assert.ok(notes(h).some((m) => /applies in default mode only/.test(m)));
		const before = h.dialogs.length;
		h.answer(PERMISSION, "Yes");
		assert.equal((await h.tool("bash", { command: "git add ." })).blocked, false);
		assert.equal(h.dialogs.length, before + 1, "asked despite the grant");
		h.assertNoPendingAnswers();
	});

	it("an extension command of the same name wins over the template", async () => {
		const other = await startPi({
			sandbox: sb,
			commands: [
				{ name: "commit", source: "extension" },
				{ name: "commit", source: "prompt", path: join(PACKAGE_ROOT, "tests", "fixtures", "commit-template.md") },
			],
		});
		await other.session();
		await other.prompt("/commit");
		other.answer(PERMISSION, "Yes");
		await other.tool("bash", { command: "git add ." });
		assert.equal(other.dialogs.length, 1);
	});
});

describe("flow 7b: skill command grants", () => {
	const sb = sandboxed();
	let h: Harness;
	before(async () => {
		h = await startPi({
			sandbox: sb,
			commands: [{ name: "skill:commit", source: "skill", path: join(PACKAGE_ROOT, "tests", "fixtures", "skills", "commit", "SKILL.md") }],
		});
		await h.session();
	});

	it("/skill:commit grants git add and git commit (rtk-wrapped too); git push still asks", async () => {
		await h.prompt("/skill:commit tidy");
		assert.ok(
			notes(h).some((m) => /\/skill:commit may run without asking during this run: .*git add \*, git commit \*/.test(m)),
			notes(h).join("\n"),
		);
		assert.equal((await h.tool("bash", { command: "git add ." })).blocked, false);
		assert.equal((await h.tool("bash", { command: "rtk git add ." })).blocked, false);
		assert.equal((await h.tool("bash", { command: "git commit -m x" })).blocked, false);
		assert.equal(h.dialogs.length, 0);
		h.answer(PERMISSION, "No");
		assert.equal((await h.tool("bash", { command: "git push" })).blocked, true);
		assert.equal(h.dialogs.length, 1);
	});

	it("the git commit grant never covers the dangerous forms the skill forbids: they still ask", async () => {
		for (const command of [
			"git commit --amend -m x",
			"rtk git commit --amend",
			"git commit --no-verify -m x",
			"git -c core.hooksPath=/dev/null commit -m x",
		]) {
			// a fresh run each time: a rejection auto-rejects the rest of its run
			await h.prompt("/skill:commit tidy");
			const before = h.dialogs.length;
			h.answer(PERMISSION, "No");
			assert.equal((await h.tool("bash", { command })).blocked, true, command);
			assert.equal(h.dialogs.length, before + 1, `${command} asked`);
		}
		h.assertNoPendingAnswers();
	});
});

describe("flow: a broken project rules file", () => {
	const sb = sandboxed();
	it("a broken rules file asks even for a command remembered for the session", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		h.answer(PERMISSION, /don't ask again for `git commit` this session/);
		assert.equal((await h.tool("bash", { command: "git commit -m x" })).blocked, false);
		assert.equal(h.dialogs.length, 1);

		// the file is edited into invalid JSON: every shell command asks again
		mkdirSync(join(sb.cwd, ".pi"), { recursive: true });
		writeFileSync(rulesFile(sb), "{ nope");
		h.answer(PERMISSION, "No");
		const result = await h.tool("bash", { command: "git commit -m x" });
		assert.equal(result.blocked, true);
		assert.equal(h.dialogs.length, 2);
	});
});

describe("flow: an ignored project rules review is asked again after /new", () => {
	const sb = sandboxed();
	before(() => writeRules(sb, { allow: ["Bash(make build *)"] }));

	it("ignore, /new, then the review is shown again", async () => {
		const h = await startPi({ sandbox: sb });
		h.answer(/Load 1 allow rule/, "Ignore for this session");
		await h.session();
		h.answer(/Load 1 allow rule/, "Ignore for this session");
		await h.session("new");
		assert.equal(h.dialogs.filter((d) => /Load 1 allow rule/.test(d.title)).length, 2);
		h.assertNoPendingAnswers();
	});
});
