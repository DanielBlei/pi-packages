/**
 * What a "work in <dir>/" grant covers, and what still asks under it (ADR 0004).
 * Run: node --test tests/unit/grants.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engineSandbox } from "../mocks/engine.ts";

const { root, asks, runs } = engineSandbox();

test("running in another directory asks even with outside reads allowed, until that directory is granted", () => {
	const home = join(homedir(), ".cache");
	const dir = mkdtempSync(join(home, "pk-run-"));
	try {
		const reads = { outsideReadsAllowed: true };
		asks(
			[
				`cd ${dir} && make`,
				`cd ${dir} && git commit -m x`,
				`git -C ${dir} commit -m x`,
				`make -C ${dir}`,
				`cd ${dir} && for f in a; do touch $f; done`,
				`cd ${dir} && python3 -c 'open("x","w")'`,
			],
			reads,
		);
		runs([`cd ${dir} && ls`, `cd ${dir} && grep -n x a || true`, "cd src && make"], reads);
		const granted = { outsideRunDirs: [dir], outsideReadDirs: [dir] };
		runs([`cd ${dir} && make`, `cd ${dir} && git commit -m x`, `cd ${dir} && echo x > a`], granted);
		asks([`cd ${dir} && git push`, `cd ${dir} && echo x > ../a`, `cd ${dir} && cat .env`], granted);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a delete inside a granted directory runs", () => {
	const dir = mkdtempSync(join(homedir(), ".cache", "pk-work-"));
	try {
		mkdirSync(join(dir, "build"));
		runs([`cd ${dir} && rm -rf build`, `rm -rf ${dir}/build`], {
			outsideReadsAllowed: true,
			outsideRunDirs: [dir],
			outsideReadDirs: [dir],
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("git scoped to a repository inside a work grant needs no second ask", () => {
	const repo = join(root, "granted");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const grant = { outsideRunDirs: [repo], outsideReadDirs: [repo] };
	runs(`git -C ${repo} restore file`, grant);
	asks(`git -C ${repo} restore file`);
	// a grant on a folder inside the repository does not cover the repository
	mkdirSync(join(repo, "sub"), { recursive: true });
	asks(`git -C ${join(repo, "sub")} reset --hard`, { outsideRunDirs: [join(repo, "sub")], outsideReadDirs: [join(repo, "sub")] });
});

test("a work grant offered for a repository covers writing into it", () => {
	const repo = join(root, "grant-self");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const grant = { outsideRunDirs: [repo], outsideReadDirs: [repo] };
	runs(`cp .env.example ${repo}`, grant);
	runs(`tar -C ${repo} -xf a.tar`, grant);
	// removing the granted directory itself still asks
	asks(`rm -rf ${repo}`, grant);
});
