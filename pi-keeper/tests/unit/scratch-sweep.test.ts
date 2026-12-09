/**
 * The scratch sweep: a scratch dir (createScratchDir's `pi-keeper-XXXXXX` name, mode 0700) nothing used for
 * the max age goes; everything else stays — recent, touched, capped, holding a mount, shaped otherwise, or
 * not this user's. Links are never followed and never deleted.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	lutimesSync,
	mkdirSync,
	readdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tempDir } from "../mocks/temp.ts";
import { join } from "node:path";
import { type SweepFs, sweepStaleScratchDirs } from "../../extensions/bash/paths.ts";

const DAY = 86_400_000;
const OLD = new Date(Date.now() - 90 * DAY);
/** Names shaped like createScratchDir's: `pi-keeper-` and six letters or digits. */
const STALE = "pi-keeper-old001";
const FRESH = "pi-keeper-new001";

/** A root with the given dirs, each 0700 with a note inside, all old unless named fresh (a fresh file keeps its dir). */
function rootWith(fresh: readonly string[] = [], extra: readonly string[] = []): string {
	const root = tempDir("sweep-test-");
	for (const name of [STALE, "pi-keeper-pyan-old001", "not-keeper", ...extra, ...fresh]) {
		mkdirSync(join(root, name));
		chmodSync(join(root, name), 0o700);
		writeFileSync(join(root, name, "note.txt"), "x");
	}
	for (const name of readdirSync(root)) {
		utimesSync(join(root, name), OLD, OLD); // the dirs themselves are old; a fresh file inside keeps its dir
		if (!fresh.includes(name)) utimesSync(join(root, name, "note.txt"), OLD, OLD);
	}
	return root;
}

const sweep = (root: string): void => sweepStaleScratchDirs({ bases: [root] });

/** The real fs, with one field of what lstat reports replaced. */
const realFs = (patch: (path: string, st: ReturnType<SweepFs["lstat"]>) => Partial<ReturnType<SweepFs["lstat"]>>): SweepFs => ({
	uid: process.getuid?.(),
	lstat: (path: string) => {
		const st = lstatSync(path);
		const base = {
			uid: st.uid,
			mode: st.mode,
			dev: st.dev,
			mtimeMs: st.mtimeMs,
			isSymbolicLink: () => st.isSymbolicLink(),
			isDirectory: () => st.isDirectory(),
		};
		return { ...base, ...patch(path, base) };
	},
	readdir: readdirSync,
	rm: rmSync,
});

describe("sweepStaleScratchDirs", () => {
	it("removes an old scratch dir, keeps a fresh one and every other name", () => {
		const root = rootWith([FRESH], ["pi-keeper-shared-notes", "pi-keeper-x"]);
		sweep(root);
		assert.ok(!existsSync(join(root, STALE)), "the old dir goes");
		assert.ok(existsSync(join(root, FRESH)));
		assert.ok(existsSync(join(root, "pi-keeper-pyan-old001")), "the analyzer's dirs are never touched");
		assert.ok(existsSync(join(root, "not-keeper")));
		assert.ok(existsSync(join(root, "pi-keeper-shared-notes")), "not a mkdtemp name: an agent's or the user's dir");
		assert.ok(existsSync(join(root, "pi-keeper-x")));
	});

	it("keeps a scratch-named dir that is not 0700 (a shared dir an agent made by hand)", () => {
		const root = rootWith();
		chmodSync(join(root, STALE), 0o755);
		utimesSync(join(root, STALE), OLD, OLD);
		sweep(root);
		assert.ok(existsSync(join(root, STALE)));
	});

	it("keeps a dir whose contents changed recently (a session that keeps writing)", () => {
		const root = rootWith();
		writeFileSync(join(root, STALE, "note.txt"), "new");
		sweep(root);
		assert.ok(existsSync(join(root, STALE)));
	});

	it("keeps a dir touched by a restore or a prompt (the dir's own mtime)", () => {
		const root = rootWith();
		utimesSync(join(root, STALE), new Date(), new Date());
		sweep(root);
		assert.ok(existsSync(join(root, STALE)));
	});

	it("keeps an old symlink with a scratch name and its target, and an old plain file with one", () => {
		const root = rootWith();
		const victim = join(root, "not-keeper");
		const link = join(root, "pi-keeper-lnk001");
		symlinkSync(victim, link);
		lutimesSync(link, OLD, OLD); // old, so only the link check keeps it
		writeFileSync(join(root, "pi-keeper-fil001"), "x");
		utimesSync(join(root, "pi-keeper-fil001"), OLD, OLD);
		sweep(root);
		assert.ok(existsSync(join(victim, "note.txt")), "the link's target is untouched");
		assert.equal(lstatSync(link).isSymbolicLink(), true, "the link itself is not deleted");
		assert.ok(existsSync(join(root, "pi-keeper-fil001")));
	});

	it("keeps another user's dir", () => {
		const root = rootWith();
		const uid = process.getuid?.() ?? 0;
		const foreign = uid === 1000 ? 1001 : 1000;
		sweepStaleScratchDirs({ bases: [root], fs: realFs(() => ({ uid: foreign })) });
		assert.ok(existsSync(join(root, STALE)));
	});

	it("keeps a dir that holds a mount point: rm would cross into another device", () => {
		const root = rootWith();
		const mounted = join(root, STALE, "mnt");
		mkdirSync(mounted);
		utimesSync(mounted, OLD, OLD);
		utimesSync(join(root, STALE), OLD, OLD);
		sweepStaleScratchDirs({ bases: [root], fs: realFs((path, st) => (path === mounted ? { dev: st.dev + 1 } : {})) });
		assert.ok(existsSync(mounted));
		// control: the same tree on one device goes
		sweep(root);
		assert.ok(!existsSync(join(root, STALE)));
	});

	it("keeps a dir past the walk cap", () => {
		const root = tempDir("sweep-test-");
		const dir = join(root, "pi-keeper-big001");
		mkdirSync(dir, { mode: 0o700 });
		for (let i = 0; i <= 1001; i++) writeFileSync(join(dir, `f${i}`), "x");
		for (const name of readdirSync(dir)) utimesSync(join(dir, name), OLD, OLD);
		utimesSync(dir, OLD, OLD);
		sweep(root);
		assert.ok(existsSync(dir), "too much to judge means keep");
	});
});
