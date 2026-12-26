/** The review of a project's rules opens on its own, so its Enter is guarded (docs/adr/0004-trust.md, TRUST-7). */
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createReview, IGNORE_RULES, LOAD_RULES } from "../../extensions/trust-review.ts";
import type { Session } from "../../extensions/session.ts";
import { tempDir } from "../mocks/temp.ts";

let now = 0;
mock.method(performance, "now", () => now);
process.env.PI_RULEBOOK_BELL = "0";
const KEYS = { enter: "\r", escape: "\x1b", down: "\x1b[B" };

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

let cwd = "";
beforeEach(() => {
	cwd = tempDir("rulebook-guard-");
	process.env.PI_CODING_AGENT_DIR = tempDir("rulebook-guard-agent-");
	mkdirSync(join(cwd, ".pi", "rulebook"), { recursive: true });
});

function review(body: string, mode: "tui" | "rpc" = "tui", signal?: AbortSignal) {
	writeFileSync(join(cwd, ".pi", "rulebook", "claims.md"), `---\ndescription: d\ncondition: tests pass\n---\n${body}\n`);
	const opened: Component[] = [];
	const selects: Array<{ title: string; options: string[] }> = [];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	const ctx = {
		mode,
		hasUI: true,
		cwd,
		signal,
		sessionManager: {},
		ui: {
			notify: () => undefined,
			select: async (title: string, options: string[]) => void selects.push({ title, options }),
			custom: (factory: (...args: unknown[]) => Component) =>
				new Promise((resolve) => opened.push(factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, resolve))),
		},
	} as unknown as ExtensionContext;
	const session = {
		approved: new Map<string, string>(),
		closed: new AbortController(),
		config: { ruleJudgeModels: {} },
	} as unknown as Session;
	const done = createReview(session).reviewRules(ctx);
	const dialog = async (at = 0): Promise<Component> => {
		for (let i = 0; i < 100 && opened.length <= at; i++) await new Promise((resolve) => setImmediate(resolve));
		assert.ok(opened[at], `no dialog ${at + 1}`);
		return opened[at];
	};
	return { session, done, dialog, opened, selects };
}

const text = (dialog: Component): string => dialog.render(100).join("\n");

test("TRUST-7: an early Enter loads nothing and says so; a later one loads", async () => {
	const { session, done, dialog } = review("Run them.");
	const open = await dialog();
	assert.match(text(open), /Load a rulebook rule[\s\S]*Run them\.[\s\S]*> Load them[\s\S]*esc ignore for this session/);
	now += 499;
	open.handleInput(KEYS.enter);
	assert.match(text(open), /enter ignored/);
	assert.equal(session.approved.size, 0);
	now += 500;
	open.handleInput(KEYS.enter);
	await done;
	assert.equal(session.approved.size, 1);
});

test("TRUST-7: typing holds Enter off; j and k move but count as typing", async () => {
	const { session, done, dialog } = review("Run them.");
	const open = await dialog();
	now += 500;
	open.handleInput("j");
	assert.match(text(open), new RegExp(`> ${IGNORE_RULES}`));
	open.handleInput("k");
	assert.match(text(open), new RegExp(`> ${LOAD_RULES}`));
	open.handleInput(KEYS.enter);
	assert.equal(session.approved.size, 0);
	open.handleInput(KEYS.escape);
	await done;
	assert.equal(session.approved.size, 0);
});

test("TRUST-7: each page has its own guard; arrows and Esc work at once", async () => {
	const { session, done, dialog } = review(Array.from({ length: 30 }, (_, i) => `line ${i}.`).join("\n"));
	const first = await dialog(0);
	now += 500;
	first.handleInput(KEYS.enter);
	const second = await dialog(1);
	second.handleInput(KEYS.enter);
	assert.match(text(second), /Page 2 of 2[\s\S]*enter ignored/);
	second.handleInput(KEYS.down);
	assert.match(text(second), new RegExp(`> ${IGNORE_RULES}`));
	second.handleInput(KEYS.escape);
	await done;
	assert.equal(session.approved.size, 0);
});

test("TRUST-7: an abort closes the review, and an aborted signal opens none", async () => {
	const abort = new AbortController();
	const open = review("Run them.", "tui", abort.signal);
	await open.dialog();
	abort.abort();
	await open.done;
	assert.equal(open.session.approved.size, 0);
	const late = review("Run them.", "tui", abort.signal);
	await late.done;
	assert.equal(late.opened.length, 0);
});

test("TRUST-7: outside the TUI the review stays ctx.ui.select", async () => {
	const { done, selects, opened } = review("Run them.", "rpc");
	await done;
	assert.equal(opened.length, 0);
	assert.match(selects[0]?.title ?? "", /^Load a rulebook rule from this project\?\n\(A project file[\s\S]*\nRun them\.$/);
	assert.deepEqual(selects[0]?.options, [LOAD_RULES, IGNORE_RULES]);
});
