/** The notice for users who have rulebook rules and no pi-rulebook (docs/adr/0010-rulebook.md). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isActiveRule, ruleFilesNotice } from "../../extensions/rule-files-notice.ts";
import { rulebookElsewhere } from "../../extensions/rulebook-owner.ts";
import { tempDir } from "../mocks/temp.ts";

const RULE = "---\ndescription: d\ncondition: x+y\n---\nbody\n";

test("a rule is frontmatter with a condition that is not turned off; other Markdown is not counted", () => {
	for (const text of [RULE, `\ufeff${RULE}`, RULE.replaceAll("\n", "\r\n"), RULE.replace("condition", "Condition")])
		assert.equal(isActiveRule(text), true, JSON.stringify(text));
	for (const text of [
		"# Style\ncondition: none\n",
		"---\npaths: src/**\n---\ncondition: in the body\n",
		RULE.replace("---\nbody", "enabled: FALSE\n---\nbody"),
		"---\ncondition:\n---\nbody\n",
		"",
	])
		assert.equal(isActiveRule(text), false, JSON.stringify(text));
});

test("the four folders are counted, the seeded example and unreadable entries are not", () => {
	const dir = tempDir("pk-notice-");
	const [cwd, agentDir] = [join(dir, "project"), join(dir, "agent")];
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const put = (folder: string, name: string, text = RULE): void => {
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, name), text);
	};
	put(join(agentDir, "pi-keeper", "rules"), "example-rule.md");
	put(join(cwd, ".pi", "rules"), "style.md", "# Style\n");
	mkdirSync(join(cwd, ".pi", "rules", "folder.md"));
	assert.equal(ruleFilesNotice(cwd, agentDir), undefined);

	put(join(agentDir, "pi-rulebook", "rules"), "a.md");
	assert.equal(
		ruleFilesNotice(cwd, agentDir),
		"1 rulebook rule in pi-rulebook's folders cannot run without pi-rulebook.\nTo keep them running: pi install npm:pi-rulebook",
	);
	put(join(agentDir, "pi-keeper", "rules"), "b.md");
	put(join(cwd, ".pi", "rules"), "c.md");
	put(join(cwd, ".pi", "rulebook"), "d.md");
	const notice = ruleFilesNotice(join(cwd), agentDir) ?? "";
	assert.match(notice, /pi-keeper runs 2 rulebook rules of yours/);
	assert.match(notice, /2 rulebook rules in pi-rulebook's folders cannot run/);
});

test("pi-rulebook is asked, and silence means that it is not there", () => {
	const answering = (active: boolean | undefined) => ({
		events: {
			on: () => () => {},
			emit: (channel: string, question: unknown) => {
				assert.equal(channel, "pi-rulebook.presence.v1");
				if (active !== undefined) (question as { active: boolean }).active = active;
			},
		},
	});
	assert.equal(rulebookElsewhere(answering(undefined)), false);
	assert.equal(rulebookElsewhere(answering(false)), false);
	assert.equal(rulebookElsewhere(answering(true)), true);
});
