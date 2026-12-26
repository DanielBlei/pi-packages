/** The prompts that open on their own have the permission dialog's Enter guard (ADR 0001, UI-5). */
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createFlowSettings } from "../../extensions/keeper/flow-settings.ts";
import { createProjectReview } from "../../extensions/keeper/project-review.ts";
import { createRulebookReview } from "../../extensions/keeper/rulebook-review.ts";
import { tempDir } from "../mocks/temp.ts";

let now = 0;
mock.method(performance, "now", () => now);
const KEYS = { enter: "\r", escape: "\x1b", down: "\x1b[B", end: "\x1b[F" };

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

let cwd = "";
let agentDir = "";
beforeEach(() => {
	cwd = tempDir("keeper-guard-");
	agentDir = tempDir("keeper-guard-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(join(cwd, ".pi", "rules"), { recursive: true });
});

function fakeContext(mode: "tui" | "rpc", signal?: AbortSignal) {
	const opened: Component[] = [];
	const selects: Array<{ title: string; options: string[]; opts: unknown }> = [];
	const notices: string[] = [];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	const ctx = {
		mode,
		hasUI: true,
		cwd,
		signal,
		sessionManager: { getSessionId: () => "s1" },
		ui: {
			notify: (message: string) => void notices.push(message),
			setEditorText: () => undefined,
			select: async (title: string, options: string[], opts: unknown) => void selects.push({ title, options, opts }),
			custom: (factory: (...args: unknown[]) => Component) =>
				new Promise((resolve) => opened.push(factory({ requestRender() {}, terminal: { rows: 24 } }, theme, {}, resolve))),
		},
	} as unknown as ExtensionContext;
	/** The dialog number `at`, once it is on screen. */
	const dialog = async (at = 0): Promise<Component> => {
		for (let i = 0; i < 100 && opened.length <= at; i++) await new Promise((resolve) => setImmediate(resolve));
		assert.ok(opened[at], `no dialog ${at + 1}`);
		return opened[at];
	};
	return { ctx, dialog, opened, selects, notices };
}

const text = (dialog: Component): string => dialog.render(100).join("\n");
const whileWaiting = <T>(_ctx: ExtensionContext, run: () => Promise<T>): Promise<T> => run();

function projectRules(count: number) {
	const allow = Array.from({ length: count }, (_, i) => `Bash(make target${i})`);
	writeFileSync(join(cwd, ".pi", "settings.local.json"), JSON.stringify({ "pi-keeper": { permissions: { allow } } }));
	const state = {} as { approvedKey?: string; ignoredKey?: string };
	const { reviewProject } = createProjectReview({
		pi: { appendEntry: () => undefined } as never,
		projectRulesState: state as never,
		whileWaiting,
	});
	return { state, reviewProject };
}

function rulebook(body: string) {
	writeFileSync(join(cwd, ".pi", "rules", "claims.md"), `---\ndescription: d\ncondition: tests pass\n---\n${body}\n`);
	const state = { approved: new Map<string, string>() } as { approved: Map<string, string>; ignoredKey?: string };
	const { reviewRules } = createRulebookReview({
		off: () => false,
		rulebookState: state as never,
		judgeModel: () => undefined,
		ruleJudgeModels: () => ({}),
		whileWaiting,
	});
	return { state, reviewRules };
}

function ccFix() {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-cc-extensions"] }));
	const settingsState = { config: { ccExtensionsPrompt: true, modeShortcuts: [] as string[] }, ccPromptSession: undefined };
	const { offerCcExtensionsFix } = createFlowSettings({ settingsState, pi: { getCommands: () => [] } } as never);
	return offerCcExtensionsFix;
}

test("UI-5: the project rules prompt ignores an early Enter, says so, and a later one loads", async () => {
	const { ctx, dialog, notices } = fakeContext("tui");
	const { state, reviewProject } = projectRules(2);
	const done = reviewProject(ctx);
	const open = await dialog();
	assert.match(text(open), /Load 2 allow rules[\s\S]*make target1[\s\S]*> Load them[\s\S]*esc ignore for this session/);
	now += 499;
	open.handleInput(KEYS.enter);
	assert.match(text(open), /enter ignored/);
	assert.equal(state.approvedKey, undefined);
	now += 500;
	open.handleInput(KEYS.enter);
	await done;
	assert.ok(state.approvedKey);
	assert.deepEqual(notices, ["Loaded 2 allow rules from .pi/settings.local.json"]);
});

test("UI-5: Esc ignores the project rules at once; a long list scrolls instead of overflowing", async () => {
	const { ctx, dialog } = fakeContext("tui");
	const { state, reviewProject } = projectRules(30);
	const done = reviewProject(ctx);
	const open = await dialog();
	assert.ok(open.render(100).length <= 24);
	assert.match(text(open), /Load 30 allow rules[\s\S]*lines 1–\d+ of 30/);
	assert.doesNotMatch(text(open), /make target29/);
	open.handleInput(KEYS.end);
	assert.match(text(open), /make target29/);
	open.handleInput(KEYS.escape);
	await done;
	assert.ok(state.ignoredKey);
});

test("UI-5: each page of the rulebook review has its own guard", async () => {
	const { ctx, dialog } = fakeContext("tui");
	const { state, reviewRules } = rulebook(Array.from({ length: 30 }, (_, i) => `line ${i}.`).join("\n"));
	const done = reviewRules(ctx);
	const first = await dialog(0);
	assert.match(text(first), /Page 1 of 2[\s\S]*line 0\.[\s\S]*> Next page \(2 of 2\)/);
	now += 500;
	first.handleInput(KEYS.enter);
	const second = await dialog(1);
	assert.match(text(second), /line 29\.[\s\S]*> Load them/);
	second.handleInput(KEYS.enter);
	assert.match(text(second), /enter ignored/);
	assert.equal(state.approved.size, 0);
	now += 500;
	second.handleInput(KEYS.enter);
	await done;
	assert.equal(state.approved.size, 1);
});

test("UI-5: the pi-cc-extensions prompt ignores an early Enter, and Esc changes nothing", async () => {
	const { ctx, dialog, notices } = fakeContext("tui");
	const done = ccFix()(ctx);
	const open = await dialog();
	open.handleInput(KEYS.enter);
	assert.match(text(open), /enter ignored[\s\S]*esc not now|press it again · esc not now/);
	open.handleInput(KEYS.escape);
	await done;
	assert.deepEqual(notices, []);
});

test("UI-5: an abort closes the prompt and loads nothing", async () => {
	const abort = new AbortController();
	const { ctx, dialog } = fakeContext("tui", abort.signal);
	const { state, reviewProject } = projectRules(1);
	const done = reviewProject(ctx);
	await dialog();
	abort.abort();
	await done;
	assert.equal(state.approvedKey, undefined);
});

test("UI-5: outside the TUI the prompts stay ctx.ui.select with the same text", async () => {
	const { ctx, selects, opened } = fakeContext("rpc");
	await projectRules(1).reviewProject(ctx);
	await rulebook("Run them.").reviewRules(ctx);
	await ccFix()(ctx);
	assert.equal(opened.length, 0);
	assert.equal(
		selects[0]?.title,
		"Load 1 allow rule from .pi/settings.local.json?\n(The file was not written by pi-keeper or changed since; allowed commands, reads, fetches and tool calls run without asking.)\n\n  Bash(make target0)",
	);
	assert.match(selects[1]?.title ?? "", /^Load a rulebook rule from this project\?\n\(A project file[\s\S]*\nRun them\.$/);
	assert.match(selects[2]?.title ?? "", /^pi-cc-extensions hides pi-keeper's plan approval\n/);
	assert.deepEqual(selects[0]?.options, ["Load them", "Ignore for this session"]);
});
