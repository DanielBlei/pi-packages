/**
 * The git and date lines in the delivered messages: the parent's mode message
 * and a child's rules message both name the session's own branch and today's
 * date, and re-send only when one of them changes (extensions/context-line.ts,
 * prompt-blocks.ts nextDelivery). The fake repos are plain files: no `git`
 * process runs in either the extension or the test.
 * Run: npm run test:integration
 */
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";

after(() => restoreBell());

const root = globalThis as unknown as Record<symbol, unknown>;
let savedRelay: unknown;
beforeEach(() => {
	savedRelay = root[RELAY_KEY];
});
afterEach(() => {
	if (savedRelay === undefined) delete root[RELAY_KEY];
	else root[RELAY_KEY] = savedRelay;
});

/** A fake repo in the sandbox project dir (makeSandbox leaves an empty `.git` there, which alone yields no git line). */
function fakeRepo(cwd: string, head: string, originHead?: string): void {
	mkdirSync(join(cwd, ".git", "refs", "remotes", "origin"), { recursive: true });
	writeFileSync(join(cwd, ".git", "HEAD"), head);
	if (originHead !== undefined) writeFileSync(join(cwd, ".git", "refs", "remotes", "origin", "HEAD"), originHead);
}

/** A child harness in `cwd` (same agent dir and temp as the sandbox; the parent's relay stays registered). */
async function childIn(sandbox: Sandbox, cwd: string): Promise<Harness> {
	const child = await startPi({ sandbox: { ...sandbox, cwd }, entry: "child-default" });
	await child.session();
	return child;
}

describe("the git and date lines in the delivered messages", () => {
	const sb = makeSandbox();
	after(() => sb.cleanup());

	it("the parent's mode message names the branch and the date", async () => {
		fakeRepo(sb.cwd, "ref: refs/heads/main\n", "ref: refs/remotes/origin/main\n");
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.prompt("go");
		const block = h.modeBlocks().at(-1) ?? "";
		assert.match(block, /Git: branch main \(default: main\)/);
		assert.match(block, /^Today: \d{4}-\d{2}-\d{2} \([^)]+\)$/m);
	});

	it("a second prompt with nothing changed adds no mode message", async () => {
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.prompt("go");
		await h.prompt("again");
		assert.equal(h.modeBlocks().length, 1, "the branch and the date did not change: nothing to re-send");
	});

	it("a branch change re-sends the mode message once", async () => {
		fakeRepo(sb.cwd, "ref: refs/heads/main\n", "ref: refs/remotes/origin/main\n");
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.prompt("go");
		assert.equal(h.modeBlocks().length, 1);
		fakeRepo(sb.cwd, "ref: refs/heads/feat-x\n", "ref: refs/remotes/origin/main\n");
		await h.prompt("after the switch");
		assert.equal(h.modeBlocks().length, 2, "the branch moved: the block is re-sent");
		assert.match(h.modeBlocks()[1], /Git: branch feat-x \(default: main\)/);
		await h.prompt("and again");
		assert.equal(h.modeBlocks().length, 2, "and is not duplicated afterwards");
	});

	it("a compaction re-delivers the lines with the mode text", async () => {
		fakeRepo(sb.cwd, "ref: refs/heads/main\n", "ref: refs/remotes/origin/main\n");
		const h = await startPi({ sandbox: sb });
		await h.session();
		await h.prompt("go");
		assert.equal(h.modeBlocks().length, 1);
		await h.compact();
		await h.prompt("after the compaction");
		assert.equal(h.modeBlocks().length, 2, "the mode text survives a compaction that dropped it");
		assert.match(h.modeBlocks()[1], /Git: branch main \(default: main\)/);
		assert.match(h.modeBlocks()[1], /^Today: \d{4}-\d{2}-\d{2} \([^)]+\)$/m);
		await h.prompt("and again");
		assert.equal(h.modeBlocks().length, 2, "and is not duplicated afterwards");
	});

	it("a child in a linked worktree names its own branch, not the parent's", async () => {
		fakeRepo(sb.cwd, "ref: refs/heads/main\n", "ref: refs/remotes/origin/main\n");
		// a worktree of the parent's repo, checked out on another branch (childCwdProblem accepts it)
		const gitDir = join(sb.cwd, ".git", "worktrees", "wt1");
		mkdirSync(gitDir, { recursive: true });
		writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feat-child\n");
		writeFileSync(join(gitDir, "commondir"), "../..\n");
		const childCwd = join(sb.root, "worktrees", "proj", "pi-worktree-r1-0");
		mkdirSync(childCwd, { recursive: true });
		writeFileSync(join(childCwd, ".git"), `gitdir: ${gitDir}\n`);

		const parent = await startPi({ sandbox: sb });
		await parent.session();
		await parent.prompt("go");
		const child = await childIn(sb, childCwd);
		await child.prompt("go");

		const rules = child.rulesBlocks().at(-1) ?? "";
		assert.match(rules, /Git: branch feat-child \(default: main\)/);
		assert.match(rules, /^Today: \d{4}-\d{2}-\d{2} \([^)]+\)$/m);
		assert.match(parent.modeBlocks().at(-1) ?? "", /Git: branch main /, "the parent still names its own branch");
	});
});
