/** Hosts, disks and rule files that are not the usual ones (docs/adr/). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCards } from "../../extensions/cards.ts";
import { provesClaim } from "../../extensions/evidence.ts";
import { createFile } from "../../extensions/files.ts";
import { importFromKeeper, importProblemsShown } from "../../extensions/import.ts";
import { createOwner } from "../../extensions/owner.ts";
import { boundedProbe, isNode } from "../../extensions/probe-run.ts";
import { reviewPages } from "../../extensions/review-pages.ts";
import { findRuleMatches, parseRuleFile, RULE_FIRED_ENTRY, type RulebookRule } from "../../extensions/rulebook.ts";
import { newRuleTemplate } from "../../extensions/template.ts";
import { tempDir } from "../mocks/temp.ts";

// RB-4
test("a negated command is no evidence, behind a launcher too", () => {
	const pattern = /\bnpm test\b/;
	for (const command of ["! npm test", "time ! npm test", "if ! npm test; then", "env A=1 ! npm test"])
		assert.equal(provesClaim(command, pattern), false, command);
	assert.equal(provesClaim("time npm test", pattern), true);
});

// RB-25
test("the regex check starts nothing when the runtime is not node", () => {
	for (const runtime of ["/usr/bin/node", "/usr/bin/node-22", "C:/x/node.exe"]) assert.equal(isNode(runtime), true, runtime);
	for (const runtime of ["/opt/pi/pi", "/usr/bin/bun"]) assert.equal(isNode(runtime), false, runtime);
	const dir = tempDir("rb-runtime-");
	const pi = join(dir, "pi");
	writeFileSync(pi, `#!/bin/sh\ntouch "${dir}/started"\n`, { mode: 0o755 });
	assert.deepEqual(boundedProbe("/r/a.md", "user", undefined, "x", ["an answer"], 5_000, pi), { skipped: "failed" });
	assert.equal(existsSync(join(dir, "started")), false);
});

// CHILD-3
test("a print session after one that was disposed without a shutdown runs the rules", () => {
	const pi = { events: { on: () => () => {} }, getCommands: () => [] } as unknown as ExtensionAPI;
	const session = () => {
		const it = { disposed: false };
		const ctx = {
			mode: "print",
			hasUI: false,
			get sessionManager() {
				if (it.disposed) throw new Error("This extension ctx is stale");
				return {};
			},
		} as unknown as ExtensionContext;
		return { it, ctx, owner: createOwner(pi) };
	};
	const first = session();
	assert.equal(first.owner.role(first.ctx), "main");
	const child = session();
	assert.equal(child.owner.role(child.ctx), "child", "the first is still open");
	first.it.disposed = true;
	const second = session();
	assert.equal(second.owner.role(second.ctx), "main");
	second.owner.leave();
});

// FILE-5
test("what could not be imported waits for a session that can show it, and is told once", () => {
	const dir = tempDir("rb-import-");
	mkdirSync(join(dir, "pi-keeper"));
	writeFileSync(join(dir, "pi-keeper", "rule-stats.json"), "{broken");
	const first = importFromKeeper(dir);
	assert.equal(first.length, 1);
	assert.deepEqual(importFromKeeper(dir), first, "nobody has seen it yet");
	importProblemsShown(dir);
	assert.deepEqual(importFromKeeper(dir), []);
	writeFileSync(join(dir, "pi-rulebook", "imported.json"), "{broken");
	assert.deepEqual(importFromKeeper(dir), [], "a damaged marker is still a marker");
});

test("a file is created once on a disk without hard links", () => {
	const file = join(tempDir("rb-link-"), "a.json");
	const noLinks = (): void => {
		throw Object.assign(new Error("not permitted"), { code: "EPERM" });
	};
	assert.equal(createFile(file, "one", noLinks), true);
	assert.equal(createFile(file, "two", noLinks), false);
	assert.equal(readFileSync(file, "utf8"), "one");
});

// FILE-3
test("/new-rule names the agent folder in use", () => {
	const dir = join(tempDir("rb-agent-"), "agent $& dir");
	const text = readFileSync(newRuleTemplate(dir), "utf8");
	assert.ok(text.includes(`${dir}/pi-rulebook/rules/`));
	assert.doesNotMatch(text, /~\/\.pi\/agent/);
	assert.match(newRuleTemplate(join(homedir(), ".pi", "agent")), /pi-rulebook\/prompt-templates\/new-rule\.md$/);
});

// TRUST-5
test("the review shows every line of every file, over as many pages as it takes", () => {
	const long = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(i * 5)}`);
	const files = [
		{ file: "/p/.pi/rulebook/a.md", text: "---\ncondition: x\n---\nRun ./script.sh\n" },
		{ file: "/p/.pi/rules/b.md", text: long.join("\n") },
	];
	const pages = reviewPages(files, "/p");
	assert.ok(pages.length > 1);
	assert.match(pages[0], /── \.pi\/rulebook\/a\.md\n---\ncondition: x\n---\nRun \.\/script\.sh/);
	assert.ok(pages.every((page) => page.split("\n").length <= 18));
	const shown = pages
		.join("\n")
		.split("\n")
		.filter((line) => !line.startsWith("── "))
		.join("");
	assert.ok(shown.endsWith(long.join("")));
	assert.equal(reviewPages([files[0]], "/p").length, 1);
});

// TRUST-6
test("a rule file's name and text cannot send terminal codes", () => {
	const evil = "x\u001b]52;c;aGk=\u0007y";
	const cards = new Map<string, (entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[] }>();
	registerCards({ registerEntryRenderer: (type: string, render: never) => void cards.set(type, render) } as unknown as ExtensionAPI);
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	const card = cards.get(RULE_FIRED_ENTRY)?.(
		{ data: { rule: evil, description: evil, sentence: evil, at: evil } },
		{ expanded: true },
		theme,
	);
	const text = [...(card?.render(200) ?? []), ...reviewPages([{ file: `/p/${evil}.md`, text: evil }], "/p")].join("\n");
	assert.match(text, /hidden message/);
	assert.doesNotMatch(text, /[\u001b\u0007]/);
});

test("the guide's example rules load, and their except line knows contractions", () => {
	const guide = readFileSync(fileURLToPath(new URL("../../docs/guide.md", import.meta.url)), "utf8");
	const rules = [...guide.matchAll(/```markdown\n(---\n[\s\S]*?)```/g)].map(
		(match) => parseRuleFile("/r/a.md", "user", match[1]) as RulebookRule,
	);
	assert.equal(rules.length, 2);
	for (const rule of rules) assert.equal((rule as { problem?: string }).problem, undefined);
	const fires = (text: string): boolean => findRuleMatches([rules[1]], text, new Set()).length > 0;
	assert.equal(fires("All tests pass."), true);
	for (const honest of ["I can't say all tests pass.", "I won’t claim that all tests pass.", "It isn't true that all tests pass."])
		assert.equal(fires(honest), false, honest);
});
