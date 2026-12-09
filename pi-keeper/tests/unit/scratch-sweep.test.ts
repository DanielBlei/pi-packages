/**
 * The scratch sweep: a `pi-keeper-*` temp dir nothing used for the max age goes; everything
 * else stays — recent, touched, capped, or not this user's. Links are never followed and
 * never deleted.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepStaleScratchDirs } from "../../extensions/bash/paths.ts";

const DAY = 86_400_000;
/** A root with the given `pi-keeper-*` dirs and files, all old unless named fresh (a fresh file keeps its dir). */
function rootWith(fresh: readonly string[] = []): string {
	const root = mkdtempSync(join(tmpdir(), "sweep-test-"));
	const old = new Date(Date.now() - 90 * DAY);
	for (const name of ["pi-keeper-old", "pi-keeper-pyan-old", "not-keeper", ...fresh]) {
		mkdirSync(join(root, name));
		writeFileSync(join(root, name, "note.txt"), "x");
	}
	for (const name of readdirSync(root)) {
		utimesSync(join(root, name), old, old); // the dirs themselves are old; a fresh file inside keeps its dir
		if (!fresh.includes(name)) utimesSync(join(root, name, "note.txt"), old, old);
	}
	return root;
}

const sweep = (root: string): void => sweepStaleScratchDirs({ bases: [root] });

describe("sweepStaleScratchDirs", () => {
	it("removes an old dir, keeps a fresh one and every other name", () => {
		const root = rootWith(["pi-keeper-fresh"]);
		sweep(root);
		assert.ok(!existsSync(join(root, "pi-keeper-old")), "the old dir goes");
		assert.ok(existsSync(join(root, "pi-keeper-fresh")));
		assert.ok(existsSync(join(root, "pi-keeper-pyan-old")), "the analyzer's dirs are never touched");
		assert.ok(existsSync(join(root, "not-keeper")));
	});

	it("keeps a dir whose contents changed recently (a session that keeps writing)", () => {
		const root = rootWith();
		const note = join(root, "pi-keeper-old", "note.txt");
		writeFileSync(note, "new");
		sweep(root);
		assert.ok(existsSync(join(root, "pi-keeper-old")));
	});

	it("keeps a dir touched by a restore or a prompt (the dir's own mtime)", () => {
		const root = rootWith();
		utimesSync(join(root, "pi-keeper-old"), new Date(), new Date());
		sweep(root);
		assert.ok(existsSync(join(root, "pi-keeper-old")));
	});

	it("keeps a symlink and its target, and a plain file with a keeper name", () => {
		const root = rootWith();
		const victim = join(root, "not-keeper");
		symlinkSync(victim, join(root, "pi-keeper-link"));
		writeFileSync(join(root, "pi-keeper-file"), "x");
		utimesSync(join(root, "pi-keeper-file"), new Date(Date.now() - 90 * DAY), new Date(Date.now() - 90 * DAY));
		sweep(root);
		assert.ok(existsSync(victim), "the link's target is untouched");
		assert.equal(lstatSync(join(root, "pi-keeper-link"))?.isSymbolicLink(), true, "the link itself is not deleted");
		assert.ok(existsSync(join(root, "pi-keeper-file")));
	});

	it("keeps another user's dir", () => {
		const root = rootWith();
		const uid = process.getuid?.() ?? 0;
		const foreign = uid === 1000 ? 1001 : 1000;
		sweepStaleScratchDirs({
			bases: [root],
			fs: {
				uid,
				lstat: (path: string) => ({ uid: foreign, mtimeMs: lstatSync(path).mtimeMs, isSymbolicLink: () => false, isDirectory: () => true }),
				readdir: readdirSync,
				rm: rmSync,
			},
		});
		assert.ok(existsSync(join(root, "pi-keeper-old")));
	});

	it("keeps a dir past the walk cap", () => {
		const root = mkdtempSync(join(tmpdir(), "sweep-test-"));
		const dir = join(root, "pi-keeper-huge");
		const old = new Date(Date.now() - 90 * DAY);
		mkdirSync(dir);
		for (let i = 0; i <= 1001; i++) writeFileSync(join(dir, `f${i}`), "x");
		for (const name of readdirSync(dir)) utimesSync(join(dir, name), old, old);
		utimesSync(dir, old, old);
		sweep(root);
		assert.ok(existsSync(dir), "too much to judge means keep");
	});
});
