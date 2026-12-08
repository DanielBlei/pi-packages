/**
 * The scratch dir and shared temp dirs.
 */

import { test } from "node:test";
import { mkdtempSync, realpathSync, symlinkSync, rmSync, mkdirSync, writeFileSync, linkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createScratchDir, isClaimableScratchDir, isSharedScratchPath } from "../../extensions/bash/paths.ts";
import { type ModeName, MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import type { Action, EvalContext } from "../../extensions/rules/types.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { bashWhy } from "../../extensions/rules/why.ts";
import assert from "node:assert/strict";
import { AGENT_DIR, PLAN_FILE, file, bash, decide, CWD } from "../mocks/rule-context.ts";

test("scratch dir: writable in every mode, symlinks out are refused, bash redirects stay read-only", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-rules-scratch-"));
	try {
		const scratch = realpathSync(createScratchDir(base));
		symlinkSync(base, join(scratch, "escape"));
		const at = (mode: ModeName, tool: string, input: unknown): Action => {
			const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], scratchDir: scratch };
			return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: tool, input }, ctx).action;
		};
		for (const tool of ["write", "edit"]) {
			for (const mode of ["default", "auto", "plan"] as const) {
				assert.equal(at(mode, tool, file(`${scratch}/notes.md`)), "allow", `${mode} ${tool}`);
				assert.equal(at(mode, tool, file(`${scratch}/ref/.git/config`)), "allow", `${mode} ${tool} cloned repo`);
			}
			// elsewhere in the temp dir is not covered
			assert.equal(at("plan", tool, file(join(base, "other.md"))), "deny", tool);
			assert.equal(at("default", tool, file(join(base, "other.md"))), "ask", tool);
			assert.equal(at("auto", tool, file(join(base, "other.md"))), "ask", tool);
			// a symlink in the scratch dir that leaves it is refused
			assert.equal(at("plan", tool, file(`${scratch}/escape/other.md`)), "deny", tool);
			assert.equal(at("default", tool, file(`${scratch}/escape/other.md`)), "ask", tool);
			assert.equal(at("plan", tool, file(`${scratch}/../other.md`)), "deny", tool);
			// secrets keep asking where the secret rule applies
			assert.equal(at("default", tool, file(`${scratch}/.env`)), "ask", tool);
		}
		// reads of scratch files never ask, secrets still do
		for (const mode of ["default", "auto", "plan"] as const) {
			assert.equal(at(mode, "read", file(`${scratch}/notes.md`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`cat ${scratch}/notes.md`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`rg x ${scratch}/ref`)), "allow", mode);
			assert.equal(at(mode, "read", file(`${scratch}/.env`)), "ask", mode);
			assert.equal(at(mode, "read", file("/etc/hosts")), "ask", mode); // exists, outside the cwd and the temp dir (base is in the temp dir: no ask)
		}
		// bash redirects and mkdir/touch into the scratch dir are read-only: no prompt in plan
		assert.equal(at("plan", "bash", bash(`rg foo > ${scratch}/out.txt`)), "allow");
		assert.equal(at("plan", "bash", bash(`mkdir -p ${scratch}/a && touch ${scratch}/a/b`)), "allow");
		assert.equal(at("default", "bash", bash(`rg foo >> ${scratch}/out.txt`)), "allow");
		assert.equal(at("plan", "bash", bash("rg foo > /tmp/out.txt")), "ask");
		assert.equal(at("plan", "bash", bash(`rg foo > $SCRATCH/out.txt`)), "ask");
		assert.equal(at("plan", "bash", bash(`mkdir -p ${scratch}/a /tmp/b`)), "ask");
		// cp, mv, tee and git clone into the scratch dir are read-only too (every target a literal scratch path)
		for (const mode of ["default", "plan"] as const) {
			assert.equal(at(mode, "bash", bash(`git clone https://x/y ${scratch}/ref`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`cp src/a.ts ${scratch}/b`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`echo x | tee ${scratch}/t`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`cat > ${scratch}/n.md <<'EOF'\nhello $(sudo x)\nEOF`)), "allow", mode);
			assert.equal(at(mode, "bash", bash(`cat <<'EOF' > ${scratch}/n.md\nhello\nEOF`)), "allow", mode);
		}
		assert.equal(at("plan", "bash", bash(`git clone https://x/y ${join(scratch, "..", "other")}`)), "ask");
		assert.equal(at("plan", "bash", bash(`git clone https://x/y ref`)), "ask");
		assert.equal(at("plan", "bash", bash(`git clone -c core.fsmonitor=x https://x/y ${scratch}/ref`)), "ask");
		assert.equal(at("plan", "bash", bash(`git clone 'ext::sh -c id' ${scratch}/ref`)), "ask");
		assert.equal(at("plan", "bash", bash(`cp a ${scratch}/b ../c`)), "ask");
		assert.equal(at("plan", "bash", bash(`cp a ${scratch}/escape/b`)), "ask");
		assert.equal(at("plan", "bash", bash(`cp -t ${scratch} a`)), "ask");
		assert.equal(at("plan", "bash", bash(`cp .env ${scratch}/b`)), "ask");
		assert.equal(at("plan", "bash", bash(`cp a ${scratch}/.env`)), "ask");
		assert.equal(at("plan", "bash", bash(`mv a ${scratch}/b`)), "ask"); // mv removes its source
		assert.equal(at("plan", "bash", bash(`mv ${scratch}/a ${scratch}/b`)), "allow");
		assert.equal(at("plan", "bash", bash(`tee ${scratch}/t /tmp/x`)), "ask");
		// a heredoc fed to anything but cat, an unquoted one, or one redirected elsewhere is not data
		assert.equal(at("plan", "bash", bash(`sh > ${scratch}/n <<'EOF'\nls\nEOF`)), "ask");
		// an unquoted delimiter is data too when the body has nothing the shell would expand
		assert.equal(at("plan", "bash", bash(`cat > ${scratch}/n <<EOF\nhello\nEOF`)), "allow");
		assert.equal(at("plan", "bash", bash(`cat > ${scratch}/n <<EOF\nhello $USER\nEOF`)), "ask");
		assert.equal(at("plan", "bash", bash(`cat > out.md <<'EOF'\nhello\nEOF`)), "ask");
		assert.equal(at("plan", "bash", bash(`cat <<'EOF' | sh > ${scratch}/n\nls\nEOF`)), "ask");
		assert.equal(at("default", "bash", bash(`rg foo > ${scratch}/escape/out.txt`)), "ask");
		// without a scratch dir nothing changes
		assert.equal(decide("plan", "write", file(`${scratch}/notes.md`)), "deny");
		assert.equal(decide("plan", "bash", bash(`mkdir -p ${scratch}/a`)), "ask");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("default: a scratch dir target is inside", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-rules-scratch-write-"));
	try {
		const scratch = realpathSync(createScratchDir(base));
		const ctx: EvalContext = { cwd: CWD, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [["cp"], ["tee"]], scratchDir: scratch };
		const at = (mode: ModeName, command: string) =>
			evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: bash(command) }, ctx).action;
		assert.equal(at("default", `cp a ${scratch}/b`), "allow");
		assert.equal(at("default", `echo x | tee ${scratch}/o`), "allow");
		assert.equal(at("default", `cp a ${base}/b`), "ask");
		assert.equal(at("auto", `cp a ${scratch}/b`), "allow");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("scratch cannot be left through `..` after a link, a dangling link, or a link made by the same command", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pdf-rules-escape-")));
	try {
		const cwd = join(base, "proj");
		mkdirSync(join(cwd, "src"), { recursive: true });
		const scratch = realpathSync(createScratchDir(base));
		symlinkSync("/usr/share", join(scratch, "link"));
		symlinkSync("/nonexistent-outside/f", join(scratch, "dangle"));
		const at = (mode: ModeName, tool: string, input: unknown): Action =>
			evaluate(
				MODES[mode].permissions,
				GLOBAL_RULES,
				{ toolName: tool, input },
				{ cwd, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], scratchDir: scratch },
			).action;
		const escapes = [
			`echo x > ${scratch}/link/../f`,
			`mkdir -p ${scratch}/link/../newdir`,
			`echo x | tee ${scratch}/link/../t`,
			`cp a ${scratch}/link/../c`,
			`cd ${scratch}/link/.. && echo x > f`,
			`echo x > ${scratch}/dangle`,
			`cp a ${scratch}/dangle`,
			`cp -a src ${scratch}/x && echo x > ${scratch}/x`,
			`cp -r src ${scratch}/d && echo x > ${scratch}/d/inner`,
			`git clone https://x/y ${scratch}/r && echo x > ${scratch}/r/f`,
			`mv src ${scratch}/m && echo x | tee ${scratch}/m/y`,
			`cp -a src ${scratch}/y && cd ${scratch}/y && echo x > f`,
			`cp -a src ${scratch}/z && python3 -c 'open("${scratch}/z/f", "w").write("x")'`,
			`timeout 5 cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			`nice cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			`time cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			`rtk proxy cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			`! cp -a src ${scratch}/w; echo x > ${scratch}/w/f`,
			`{ cp -a src ${scratch}/w; echo x > ${scratch}/w/f; }`,
			`/usr/bin/env cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			`bash -c 'cp -a src ${scratch}/w && echo x > ${scratch}/w/f'`,
			`cp -a src ${scratch}/w && bash -c 'echo x > ${scratch}/w/f'`,
			`git clone --depth 1 https://x/y ${scratch}/r && echo x > ${scratch}/r/link/f`,
			`git clone -b main https://x/y ${scratch}/r && echo x > ${scratch}/r/link/f`,
			`git -C ${scratch} clone https://x/y r && echo x > ${scratch}/r/link/f`,
			`cp -a src ${scratch}/w && tar -xf a.tar -C ${scratch}/w`,
			`cp -a src ${scratch}/w && unzip a.zip -d ${scratch}/w`,
			`cp -a src ${scratch}/w && cd . > ${scratch}/w/f`,
			`cp -a -T src ${scratch}/a && echo x > ${scratch}/a/f`,
			`cp -a -- -t ${scratch}/w && echo x > ${scratch}/w/f`,
			`echo /etc/passwd | xargs touch ${scratch}/t`,
		];
		mkdirSync(join(scratch, "a"));
		const why = bashWhy(
			`cp -a src ${scratch}/w && echo x > ${scratch}/w/f`,
			{ cwd, agentDir: AGENT_DIR, planFile: PLAN_FILE, scratchDir: scratch },
			[],
		);
		assert.match(why[0] ?? "", /may write through a link/);
		for (const command of escapes) {
			assert.equal(at("default", "bash", bash(command)), "ask", command);
			assert.notEqual(at("plan", "bash", bash(command)), "allow", command);
		}
		for (const command of [
			`echo x > ${scratch}/link/../f`,
			`echo x > ${scratch}/dangle`,
			`rm -rf ${scratch}/link/../x`,
			`cp -a src ${scratch}/x && echo x > ${scratch}/x`,
		]) {
			assert.equal(at("auto", "bash", bash(command)), "ask", command);
		}
		assert.equal(at("default", "write", file(`${scratch}/dangle`)), "ask");
		assert.equal(at("plan", "write", file(`${scratch}/dangle`)), "deny");
		for (const command of [
			`mkdir -p ${scratch}/a && cp -r src ${scratch}/a`,
			`git clone https://x/y ${scratch}/ref && ls ${scratch}/ref`,
			`cp src/a ${scratch}/b && echo x > ${scratch}/b`,
			`cp -a src ${scratch}/k && echo x > ${scratch}/other`,
		]) {
			for (const mode of ["default", "auto", "plan"] as const)
				assert.equal(at(mode, "bash", bash(command)), "allow", `${mode}: ${command}`);
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("a shared temp dir must be the user's own real directory", () => {
	const dir = (over: Partial<{ uid: number; mode: number; link: boolean; nlink: number; isDir: boolean }> = {}) => ({
		uid: over.uid ?? 1000,
		mode: over.mode ?? 0o40700,
		nlink: over.nlink ?? 1,
		isSymbolicLink: () => over.link ?? false,
		isDirectory: () => over.isDir ?? true,
	});
	const missing = () => {
		throw Object.assign(new Error("missing"), { code: "ENOENT" });
	};
	const trusted = (path: string, entries: Record<string, ReturnType<typeof dir>>, uid: number | null = 1000) =>
		isSharedScratchPath(path, { bases: ["/tmp"], uid: uid ?? undefined, lstat: (p) => entries[p] ?? missing() });
	assert.equal(trusted("/tmp/pi-keeper-x/f", { "/tmp/pi-keeper-x": dir() }), true);
	assert.equal(trusted("/tmp/pi-keeper-x", {}), true, "not made yet");
	assert.equal(trusted("/tmp/pi-keeper-x/f", { "/tmp/pi-keeper-x": dir({ uid: 1001 }) }), false, "another user's dir");
	assert.equal(trusted("/tmp/pi-keeper-x/f", { "/tmp/pi-keeper-x": dir({ mode: 0o40777 }) }), false, "world writable");
	assert.equal(trusted("/tmp/pi-keeper-x/f", { "/tmp/pi-keeper-x": dir({ link: true }) }), false, "a linked root");
	assert.equal(trusted("/tmp/pi-keeper-x", { "/tmp/pi-keeper-x": dir({ isDir: false }) }), false, "the root is a file");
	assert.equal(trusted("/tmp/pi-keeper-x/f", { "/tmp/pi-keeper-x": dir() }, null), false, "no uid");
	assert.equal(trusted("/tmp/pi-keeper-pyan-x/f", {}), false, "the analyzer's own dir");
	assert.equal(trusted("/tmp/other/f", {}), false);
	assert.equal(trusted("/tmp/pi-keeper-x/../other", {}), false);
});

test("a claimable scratch dir is an existing pi-keeper dir of this user, directly under a temp base", () => {
	// TMPDIR may itself sit under a pi-keeper-* dir (this suite can run from one), so the real-fs cases use /tmp, always a base
	const real = realpathSync(mkdtempSync(join("/tmp", "pi-keeper-")));
	const link = join("/tmp", `pi-keeper-link-${process.pid}`);
	symlinkSync(real, link);
	const fake = (over: Partial<{ uid: number; mode: number; link: boolean; isDir: boolean }> = {}) => ({
		bases: ["/tmp"],
		uid: 1000,
		lstat: () => ({
			uid: over.uid ?? 1000,
			mode: over.mode ?? 0o40700,
			nlink: 1,
			isSymbolicLink: () => over.link ?? false,
			isDirectory: () => over.isDir ?? true,
		}),
	});
	const at = (over: Partial<{ uid: number; mode: number; link: boolean; isDir: boolean }> = {}) => isClaimableScratchDir(real, fake(over));
	try {
		assert.equal(isClaimableScratchDir(real), true);
		assert.equal(isClaimableScratchDir(link), false, "a symlink at the name");
		assert.equal(isClaimableScratchDir(join("/tmp", `pi-keeper-missing-${process.pid}`)), false, "not made yet");
		// the fake cases reuse the real dir, so the realpath check has something to resolve
		assert.equal(at(), true);
		assert.equal(at({ uid: 1001 }), false, "another user's");
		assert.equal(at({ mode: 0o40770 }), false, "group writable");
		assert.equal(at({ mode: 0o40777 }), false, "world writable");
		assert.equal(at({ link: true }), false, "a linked name");
		assert.equal(at({ isDir: false }), false, "a file");
		// pure path logic, rejected before the disk is read
		assert.equal(isClaimableScratchDir(join(real, "sub"), fake()), false, "deeper than one name");
		assert.equal(isClaimableScratchDir(join("/tmp", "not-keeper"), fake()), false, "wrong prefix");
		assert.equal(isClaimableScratchDir(join("/tmp", "pi-keeper-pyan-x"), fake()), false, "the analyzer's own dir");
		assert.equal(isClaimableScratchDir("/tmp/pi-keeper-x/..", fake()), false, "resolves above the base");
		// a base nested under a pi-keeper dir (a session run from a keeper scratch) still counts: the longest base
		// wins where keeperRoot's first match would name the outer dir and drop the claim
		const outer = mkdtempSync(join("/tmp", "pi-keeper-"));
		const nestedBase = join(outer, "tmp");
		mkdirSync(join(nestedBase, "pi-keeper-inner"), { mode: 0o700, recursive: true });
		try {
			const nested = { bases: ["/tmp", nestedBase], uid: 1000, lstat: fake().lstat };
			assert.equal(isClaimableScratchDir(join(nestedBase, "pi-keeper-inner"), nested), true);
			assert.equal(isClaimableScratchDir(join(nestedBase, "other"), nested), false, "not a keeper name under the nested base");
		} finally {
			rmSync(outer, { recursive: true, force: true });
		}
	} finally {
		rmSync(link, { force: true });
		rmSync(real, { recursive: true, force: true });
	}
});

/** A project, an own scratch dir and a trusted shared dir, with `judge` returning the verdict of a call. */
function tempWorld() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pdf-rules-review-")));
	const shared = realpathSync(mkdtempSync(join(tmpdir(), "pi-keeper-review-")));
	const cwd = join(base, "proj");
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "src", "a"), "x\n");
	const own = realpathSync(createScratchDir(base));
	const judge = (mode: ModeName, tool: string, input: unknown, extra: Partial<EvalContext> = {}): Action =>
		evaluate(
			MODES[mode].permissions,
			GLOBAL_RULES,
			{ toolName: tool, input },
			{ cwd, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], scratchDir: own, sharedScratch: mode !== "plan", ...extra },
		).action;
	const cleanup = () => {
		for (const dir of [base, shared]) rmSync(dir, { recursive: true, force: true });
	};
	return { base, shared, cwd, own, judge, cleanup };
}

test("protected names stay protected in a shared temp dir, and a project that lives in one is not shared", () => {
	const { shared, judge, cleanup } = tempWorld();
	try {
		const repo = join(shared, "repo");
		mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
		for (const path of [
			`${repo}/.git/config`,
			`${repo}/.git/hooks/post-checkout`,
			`${repo}/.pi/settings.local.json`,
			`${shared}/.bashrc`,
		]) {
			assert.equal(judge("default", "write", file(path)), "ask", path);
			assert.equal(judge("auto", "write", file(path)), "ask", path);
			assert.equal(judge("default", "bash", bash(`echo x > ${path}`)), "ask", path);
		}
		// a session whose project is in a temp dir shares none of them
		assert.equal(judge("default", "write", file(`${repo}/src.ts`), { cwd: repo }), "ask");
		assert.equal(judge("default", "write", file(`${shared}/notes.md`), { cwd: repo }), "ask");
		// `cd` into a shared dir is not free: git, or a tool that runs git, would read config found there
		assert.equal(judge("default", "bash", bash(`cd ${repo} && gh pr status`)), "ask");
	} finally {
		cleanup();
	}
});

test("copying into a directory is judged on where each file lands", () => {
	const { base, shared, own, cwd, judge, cleanup } = tempWorld();
	try {
		const outside = join(base, "outside-file");
		writeFileSync(outside, "x\n");
		for (const dir of [own, shared]) {
			mkdirSync(join(dir, "r", "sub", "deep"), { recursive: true });
			writeFileSync(join(dir, "r", "payload"), "p\n");
			symlinkSync(outside, join(dir, "r", "sub", "payload"));
			symlinkSync(outside, join(dir, "r", "a"));
			symlinkSync(outside, join(dir, "r", "sub", "deep", "link"));
			for (const command of [
				`cp ${dir}/r/payload ${dir}/r/sub/`,
				`cp ${dir}/r/payload ${dir}/r/sub`,
				`cp src/a ${dir}/r`,
				`cp src/* ${dir}/r/`,
				`cp -r ${dir}/r/sub ${dir}/r/`,
				`cp -r src/. ${dir}/r`,
			]) {
				assert.equal(judge("default", "bash", bash(command)), "ask", command);
				assert.equal(judge("auto", "bash", bash(command)), "ask", command);
				if (dir === own) assert.notEqual(judge("plan", "bash", bash(command)), "allow", command);
			}
			mkdirSync(join(dir, "clean"), { recursive: true });
			for (const command of [`cp src/a ${dir}/clean/`, `cp -r src ${dir}/clean/`, `cp src/a ${dir}/clean/new`]) {
				assert.equal(judge("default", "bash", bash(command)), "allow", command);
				assert.equal(judge("auto", "bash", bash(command)), "allow", command);
			}
		}
		// the same planted link inside the project
		mkdirSync(join(cwd, "into"));
		symlinkSync(outside, join(cwd, "into", "a"));
		assert.equal(judge("auto", "bash", bash("cp src/a into/")), "ask");
	} finally {
		cleanup();
	}
});

test("only creating commands count a shared temp dir", () => {
	const { shared, own, judge, cleanup } = tempWorld();
	try {
		writeFileSync(join(shared, "deck.json"), "{}\n");
		mkdirSync(join(shared, "sub"));
		mkdirSync(join(own, "osub"));
		for (const command of [
			`rsync -a --delete src/ ${shared}/`,
			`ln -f src/a ${shared}/deck.json`,
			`cp --remove-destination src/a ${shared}/deck.json`,
			`mv -T ${own}/osub ${shared}/sub`,
		]) {
			assert.equal(judge("auto", "bash", bash(command)), "ask", command);
			assert.equal(judge("default", "bash", bash(command), { remembered: [["rsync"], ["ln"]] }), "ask", command);
		}
	} finally {
		cleanup();
	}
});

test("archive and sync tools, and `-t`, also count as making links before a write", () => {
	const { shared, own, judge, cleanup } = tempWorld();
	try {
		for (const dir of [own, shared]) {
			for (const command of [
				`tar -xf x.tar -C ${dir} && echo x > ${dir}/l/f`,
				`unzip -o x.zip -d ${dir} && echo x > ${dir}/l/f`,
				`rsync -a src/ ${dir}/r && echo x > ${dir}/r/link/f`,
				`cp -t ${dir} -r src && echo x > ${dir}/src/link/f`,
				`cp --target-directory=${dir} -r src && echo x > ${dir}/src/link/f`,
			]) {
				const remembered = [["tar"], ["unzip"], ["rsync"]];
				assert.equal(judge("auto", "bash", bash(command)), "ask", command);
				assert.equal(judge("default", "bash", bash(command), { remembered }), "ask", command);
				assert.notEqual(judge("plan", "bash", bash(command), { remembered }), "allow", command);
			}
		}
		assert.equal(judge("default", "bash", bash(`cp -r src ${own}/ && echo x > ${own}/notes.md`)), "allow");
	} finally {
		cleanup();
	}
});

test("a hard link in the own scratch dir is not a scratch file", () => {
	const { cwd, own, judge, cleanup } = tempWorld();
	try {
		linkSync(join(cwd, "src", "a"), join(own, "hl"));
		for (const mode of ["default", "plan"] as const) assert.equal(judge(mode, "bash", bash(`echo x >> ${own}/hl`)), "ask", mode);
	} finally {
		cleanup();
	}
});

test("mv stays in the session's own scratch dir; a tree too large to check says so", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pdf-rules-mv-")));
	const other = mkdtempSync("/tmp/pi-keeper-mv-");
	try {
		const cwd = join(base, "proj");
		mkdirSync(join(cwd, "src"), { recursive: true });
		const own = realpathSync(createScratchDir(base));
		const ctx = { cwd, agentDir: AGENT_DIR, planFile: PLAN_FILE, remembered: [], scratchDir: own, sharedScratch: true };
		const at = (command: string): Action =>
			evaluate(MODES.default.permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, ctx).action;
		assert.equal(at(`mv ${own}/a ${own}/b`), "allow");
		assert.equal(at(`mv ${own}/a ${other}/b`), "ask");
		const big = join(own, "big", "src");
		mkdirSync(big, { recursive: true });
		for (let k = 0; k <= 2000; k++) writeFileSync(join(big, `f${k}`), "");
		assert.match(bashWhy(`cp -r src ${own}/big`, ctx, []).join("\n"), /too large or unreadable to check/);
	} finally {
		rmSync(base, { recursive: true, force: true });
		rmSync(other, { recursive: true, force: true });
	}
});
