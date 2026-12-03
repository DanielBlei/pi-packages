/**
 * The scratch dir and subagent artifact dirs.
 */

import { test } from "node:test";
import { mkdtempSync, statSync, mkdirSync, symlinkSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	createScratchDir,
	isInsideScratch,
	isOutsideCwd,
	isProtectedPath,
	isSecretFile,
	isSubagentArtifactPath,
	isSubagentOutputPath,
	isInsideSubagentArtifactDir,
} from "../../extensions/bash/paths.ts";
import type { PathContext } from "../../extensions/bash/scan.ts";
import { outsideCwdReadPaths, isOutsideCwdRead } from "../../extensions/bash/outside-reads.ts";
import { isSecretCommand } from "../../extensions/bash/secrets.ts";
import { isReadOnlyCommand, readOnlyBlockers } from "../../extensions/bash/verdict.ts";
import { deriveCommandPrefixes, isCoveredByPrefixes } from "../../extensions/bash/prefix-grants.ts";
import { outsideCwdBashWrites, isDangerousCommand, bashWritesInsideArtifactDirs } from "../../extensions/bash/write-judge.ts";
import { maskScratchHeredocs } from "../../extensions/bash/prefix.ts";
import assert from "node:assert/strict";
import { CWD, AGENT_DIR, CTX } from "../mocks/command-context.ts";

test("scratch dir: created 0700, containment by realpath, exempt from outside/protected", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-scratch-base-"));
	try {
		const scratch = createScratchDir(base);
		assert.match(scratch, /pi-keeper-[A-Za-z0-9]{6}$/);
		assert.equal(statSync(scratch).mode & 0o777, 0o700);
		assert.notEqual(createScratchDir(base), scratch); // a new session gets a new dir

		mkdirSync(join(scratch, "sub"));
		symlinkSync(base, join(scratch, "escape")); // points outside
		symlinkSync(join(scratch, "sub"), join(scratch, "inside"));
		assert.equal(isInsideScratch(scratch, scratch), true);
		assert.equal(isInsideScratch(join(scratch, "notes.md"), scratch), true);
		assert.equal(isInsideScratch(join(scratch, "new", "deep", "f"), scratch), true);
		assert.equal(isInsideScratch(join(scratch, "inside", "f"), scratch), true);
		assert.equal(isInsideScratch(join(scratch, "escape", "f"), scratch), false);
		assert.equal(isInsideScratch(join(scratch, "escape"), scratch), false);
		assert.equal(isInsideScratch(join(scratch, "..", "other.md"), scratch), false);
		assert.equal(isInsideScratch(join(base, "other.md"), scratch), false);
		assert.equal(isInsideScratch(`${scratch}-evil/x`, scratch), false);

		const ctx: PathContext = { cwd: CWD, scratchDir: scratch };
		assert.equal(isOutsideCwd(join(scratch, "a.md"), ctx), false);
		assert.equal(isOutsideCwd(join(base, "a.md"), ctx), true);
		assert.equal(isOutsideCwd(join(scratch, "escape", "a.md"), ctx), true);
		assert.equal(isProtectedPath(join(scratch, "ref", ".git", "config"), ctx), false);
		assert.equal(isProtectedPath(join(scratch, "escape", ".git", "config"), ctx), true);
		assert.equal(isProtectedPath(join(base, ".git", "config"), ctx), true);
		// reads of scratch files do not ask
		assert.deepEqual(outsideCwdReadPaths(`cat ${join(scratch, "sub")}`, ctx), []);
		assert.equal(isOutsideCwdRead(scratch, ctx), false);
		// base sits in the temp dir, which is never an outside read; a path outside it still is
		assert.equal(isOutsideCwdRead(base, ctx), false);
		assert.equal(isOutsideCwdRead("/etc/hosts", ctx), true);
		// secrets still apply there
		assert.equal(isSecretFile(join(scratch, ".env")), true);
		assert.equal(isSecretCommand(`cat ${join(scratch, ".env")}`, ctx), true);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("scratch dir: redirects to literal scratch paths and mkdir/touch there are read-only", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-scratch-bash-"));
	try {
		const scratch = realpathSync(createScratchDir(base));
		symlinkSync(base, join(scratch, "escape"));
		const ro = (command: string, withScratch = true) => isReadOnlyCommand(command, CWD, withScratch ? scratch : undefined);

		// redirects
		assert.equal(ro(`rg x > ${scratch}/o.txt`), true);
		assert.equal(ro(`rg x >> ${scratch}/o.txt`), true);
		assert.equal(ro(`rg x 2> ${scratch}/err.txt`), true);
		assert.equal(ro(`rg x > '${scratch}/o.txt'`), true);
		assert.equal(ro(`rg x > "${scratch}/o.txt" && ls`), true);
		assert.equal(ro(`rg x > ${scratch}/o.txt`, false), false); // no scratch dir known
		assert.equal(ro("rg x > /tmp/o.txt"), false);
		assert.equal(ro(`rg x > ${join(base, "o.txt")}`), false);
		assert.equal(ro(`rg x > ${scratch}/../o.txt`), false);
		assert.equal(ro(`rg x > ${scratch}/escape/o.txt`), false); // symlink out
		assert.equal(ro(`rg x > $SCRATCH/o.txt`), false); // variables are never expanded
		assert.equal(ro(`rg x > "${scratch}/$X"`), false);
		assert.equal(ro(`rg x > ${scratch}/*.txt`), false);
		assert.equal(ro(`rg x > ~/o.txt`), false);
		assert.equal(ro(`rg x > o.txt`), false); // relative
		assert.equal(ro(`rg x > ${scratch}/a\\ b`), false);
		assert.equal(ro(`rg x > ${scratch}/o.txt$(id)`), false);
		assert.equal(ro(`rg x > '${scratch}/o.txt'x`), false);
		assert.equal(ro(`rg x > ${scratch}/o.txt < /etc/hosts`), false);
		// other commands still follow their own rules; the redirect doesn't make them read-only
		assert.equal(ro(`npm test > ${scratch}/o.txt`), false);
		assert.equal(ro(`rg x > ${scratch}/o.txt; rm y`), false);

		// mkdir / touch
		assert.equal(ro(`mkdir -p ${scratch}/a`), true);
		assert.equal(ro(`mkdir ${scratch}/a ${scratch}/b/c`), true);
		assert.equal(ro(`touch ${scratch}/a.txt`), true);
		assert.equal(ro(`mkdir -p ${scratch}/a /tmp/b`), false);
		assert.equal(ro(`mkdir -p /tmp/b`), false);
		assert.equal(ro(`mkdir -p ${scratch}/a`, false), false);
		assert.equal(ro(`mkdir -m 777 ${scratch}/a`), false);
		assert.equal(ro(`mkdir -p ${scratch}/escape/x`), false);
		assert.equal(ro(`mkdir -p ${scratch}/*`), false);
		assert.equal(ro(`mkdir -p $X/a`), false);
		assert.equal(ro(`mkdir -p a`), false);
		assert.equal(ro(`mkdir`), false);
		assert.equal(ro(`touch -t 2020 ${scratch}/a`), false);
		assert.match(
			readOnlyBlockers(`mkdir -p ${scratch}/a /tmp/b`, CWD, 3, [], scratch).join(),
			/`mkdir` writes outside the working directory: `\/tmp\/b`/,
		);
		// mkdir elsewhere keeps asking and can still be remembered
		assert.deepEqual(deriveCommandPrefixes(`mkdir -p a && mkdir -p ${scratch}/x`, { cwd: CWD, scratchDir: scratch }), [["mkdir"]]);
		assert.deepEqual(deriveCommandPrefixes(`mkdir -p ${scratch}/x && npm test`, { cwd: CWD, scratchDir: scratch }), [["npm", "test"]]);
		assert.equal(isCoveredByPrefixes(`mkdir -p ${scratch}/x && npm test > ${scratch}/o`, [["npm", "test"]], CWD, [], scratch), true);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("write coverage: scratch dir targets are inside", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-scratch-write-"));
	try {
		const scratch = realpathSync(createScratchDir(base));
		symlinkSync(base, join(scratch, "escape"));
		const covers = (command: string, rule: string) => isCoveredByPrefixes(command, [[rule]], CWD, [], scratch);
		assert.equal(covers(`cp a ${scratch}/b`, "cp"), true);
		assert.equal(covers(`echo x | tee ${scratch}/o.txt`, "tee"), true);
		assert.equal(covers(`sed -i s/a/b/ ${scratch}/ref/f`, "sed"), true);
		assert.equal(covers(`git clone x ${scratch}/ref`, "git"), true); // not a file writer: unchanged
		assert.equal(covers(`cp a ${scratch}/escape/b`, "cp"), false);
		assert.equal(covers(`cp a ${base}/b`, "cp"), false);
		assert.equal(covers(`echo x | tee ${scratch}/.env`, "tee"), false);
		assert.equal(covers(`cp a ${scratch}/../b`, "cp"), false);
		assert.deepEqual(outsideCwdBashWrites(`cp a ${scratch}/b`, { cwd: CWD, scratchDir: scratch }), []);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Scratch heredocs
// ---------------------------------------------------------------------------

test("maskScratchHeredocs: a quoted (or inert unquoted) heredoc feeding a redirected cat", () => {
	const scratch = "/tmp/pdf-scratch";
	assert.equal(maskScratchHeredocs("cat > /tmp/pdf-scratch/x <<'EOF'\nbody $(x)\nEOF", scratch), "cat > /tmp/pdf-scratch/x ");
	assert.equal(maskScratchHeredocs("cat <<'EOF' > /tmp/pdf-scratch/x\nbody\nEOF\nls", scratch), "cat  > /tmp/pdf-scratch/x\nls");
	assert.equal(maskScratchHeredocs("cat <<-'EOF' >> f\n\tbody\n\tEOF", scratch), "cat  >> f");
	// an unquoted delimiter is accepted only when the body has no `$`, backtick or backslash
	assert.equal(maskScratchHeredocs("cat > /tmp/pdf-scratch/x <<EOF\nplain\nEOF", scratch), "cat > /tmp/pdf-scratch/x ");
	assert.equal(maskScratchHeredocs("cat >> /tmp/pdf-scratch/x <<EOF\nplain\nEOF", scratch), "cat >> /tmp/pdf-scratch/x ");
	for (const c of [
		"cat > f <<EOF\n$x\nEOF",
		"cat > f <<EOF\n`id`\nEOF",
		"cat > f <<EOF\na\\nb\nEOF",
		"cat > f <<-EOF\nx\nEOF",
		"sh > f <<EOF\nx\nEOF",
		"sh > f <<'EOF'\nx\nEOF",
		"cat <<'EOF'\nx\nEOF",
		"cat <<'EOF' | sh > f\nx\nEOF",
		"cat > f <<'EOF'\nx",
		"cat <<< 'x' > f",
	]) {
		assert.equal(maskScratchHeredocs(c, scratch), c, c);
	}
	assert.equal(maskScratchHeredocs("cat > f <<'EOF'\nx\nEOF", undefined), "cat > f <<'EOF'\nx\nEOF");
});

test("scratch dir: rm and cd inside it need no approval and are not dangerous; the dir itself and escapes are", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-scratch-rm-"));
	try {
		const scratch = createScratchDir(base);
		const ctx: PathContext = { ...CTX, scratchDir: scratch };
		mkdirSync(join(base, "outside"));
		symlinkSync(join(base, "outside"), join(scratch, "to-outside")); // a link leaving the scratch dir
		const free = [
			`rm -rf ${scratch}/x`,
			`rm -r ${scratch}/a ${scratch}/b/c`,
			`rm -f ${scratch}/notes.md`,
			`rmdir ${scratch}/empty`,
			`rm -rf ${scratch}/x && mkdir -p ${scratch}/x && cp a.sh ${scratch}/x/`,
			`cd ${scratch} && rm -rf y`,
			`cd ${scratch} && mkdir -p z && cd z && rm -rf ../y`,
		];
		for (const command of free) {
			assert.equal(isDangerousCommand(command, ctx), false, `not dangerous: ${command}`);
			assert.equal(isReadOnlyCommand(command, CWD, scratch), true, `free: ${command}`);
		}
		const stillGuarded = [
			`rm -rf ${scratch}`,
			`rm -rf ${scratch}/`,
			`rm -rf ${scratch}/..`,
			`rm -rf ${scratch}/../other`,
			`rm -rf ${scratch}/to-outside/x`,
			`rm -rf ${scratch}/to-outside/`,
			`rm -rf ${scratch}/$X`,
			`rm -rf ${scratch}/*`,
			`cd ${scratch} && rm -rf .`,
			`cd ${scratch} && rm -rf ..`,
		];
		for (const command of stillGuarded) {
			assert.equal(isDangerousCommand(command, ctx) || !isReadOnlyCommand(command, CWD, scratch), true, `guarded: ${command}`);
		}
		assert.equal(isDangerousCommand(`rm -rf /tmp/other-dir/x`, ctx), true, "outside the scratch dir");
		assert.equal(isReadOnlyCommand(`rm -rf /tmp/other-dir/x`, CWD, scratch), false);
		assert.equal(isReadOnlyCommand(`rm -rf ${scratch}/x`, CWD, undefined), false, "no scratch dir, no exemption");
		assert.equal(isReadOnlyCommand(`rm -rf build`, CWD, scratch), false, "the project is not scratch");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("subagent artifact paths: files under <agent dir>/sessions/<dir>/subagent-artifacts/outputs/<id>/", () => {
	const ok = `${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc/context.md`;
	assert.equal(isSubagentArtifactPath(ok, CTX), true);
	assert.equal(isSubagentArtifactPath(`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc/deep/er/notes.md`, CTX), true);
	assert.equal(isSubagentArtifactPath(ok.replace(AGENT_DIR, "~/.pi/agent"), CTX), true, "home-relative");
	for (const bad of [
		"",
		`${AGENT_DIR}/models.json`,
		`${AGENT_DIR}/sessions`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/other/abc/context.md`,
		`${AGENT_DIR}/sessions/--p--/session.jsonl`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc/../../../../models.json`,
		`${AGENT_DIR}-evil/sessions/--p--/subagent-artifacts/outputs/abc/context.md`,
		`${CWD}/subagent-artifacts/outputs/abc/context.md`,
	]) {
		assert.equal(isSubagentArtifactPath(bad, CTX), false, bad);
	}
	assert.equal(isSubagentArtifactPath(ok, { cwd: CWD }), false, "no agent dir known");
});

test("subagent output paths: a workflow launch names its report before pi-subagents creates the dir", () => {
	const dir = `${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc`;
	// the dir does not exist yet when the launch is checked: judged from the path text
	assert.equal(isSubagentOutputPath(`${dir}/context.md`, CTX), true);
	assert.equal(isSubagentOutputPath(`${dir}/deep/notes.md`, CTX), true);
	for (const bad of [
		"",
		dir,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/other/abc/context.md`,
		`${AGENT_DIR}/sessions/--p--/session.jsonl`,
		`${dir}/../../../../models.json`,
		`${AGENT_DIR}-evil/sessions/--p--/subagent-artifacts/outputs/abc/context.md`,
		"/tmp/report.md",
	]) {
		assert.equal(isSubagentOutputPath(bad, CTX), false, bad);
	}
	assert.equal(isSubagentOutputPath(`${dir}/context.md`, { cwd: CWD }), false, "no agent dir known");
	// a file that already exists is judged by realpath, so a link planted in the dir is not the report
	const root = mkdtempSync(join(tmpdir(), "pdf-output-"));
	try {
		const agentDir = join(root, "agent");
		const outputs = join(agentDir, "sessions", "--p--", "subagent-artifacts", "outputs", "abc");
		mkdirSync(outputs, { recursive: true });
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "target.md"), "x");
		symlinkSync(join(root, "elsewhere", "target.md"), join(outputs, "file-link.md"));
		const live: PathContext = { cwd: CWD, agentDir };
		assert.equal(isSubagentOutputPath(join(outputs, "context.md"), live), true, "a new file");
		assert.equal(isSubagentOutputPath(join(outputs, "file-link.md"), live), false, "a symlinked file");
		// a link in a directory above the file (the artifact dir points out): the file does not exist yet, but its ancestor decides
		const planted = join(agentDir, "sessions", "--q--");
		mkdirSync(join(root, "elsewhere", "outputs", "abc"), { recursive: true });
		mkdirSync(planted, { recursive: true });
		symlinkSync(join(root, "elsewhere"), join(planted, "subagent-artifacts"));
		assert.equal(
			isSubagentOutputPath(join(planted, "subagent-artifacts", "outputs", "abc", "context.md"), live),
			false,
			"a linked artifact dir",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("scratch rm: a mixed target list stays dangerous, and the dangerous cases are dangerous (not merely not read-only)", () => {
	const base = mkdtempSync(join(tmpdir(), "pdf-scratch-rm2-"));
	try {
		const scratch = createScratchDir(base);
		const ctx: PathContext = { ...CTX, scratchDir: scratch };
		mkdirSync(join(base, "outside"));
		symlinkSync(join(base, "outside"), join(scratch, "to-outside"));
		for (const command of [
			`rm -rf ${scratch}/x /etc`,
			`rm -rf /etc ${scratch}/x`,
			`rm -rf ${scratch}`,
			`rm -rf ${scratch}/..`,
			`rm -rf ${scratch}/../other`,
			`rm -rf ${scratch}/to-outside/x`,
			`cd ${scratch} && rm -rf ..`,
		]) {
			assert.equal(isDangerousCommand(command, ctx), true, `dangerous: ${command}`);
		}
		for (const command of [`rm -rf ${scratch}/x /etc`, `rm -rf /etc ${scratch}/x`]) {
			assert.equal(isReadOnlyCommand(command, CWD, scratch), false, `not free: ${command}`);
		}
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("subagent artifact dirs: the outputs/<id> dir itself and everything under it", () => {
	const dir = `${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc`;
	assert.equal(isInsideSubagentArtifactDir(dir, CTX), true, "the dir itself (mkdir -p)");
	assert.equal(isInsideSubagentArtifactDir(`${dir}/context.md`, CTX), true);
	assert.equal(isInsideSubagentArtifactDir(dir.replace(AGENT_DIR, "~/.pi/agent"), CTX), true, "home-relative");
	for (const bad of [
		"",
		`${AGENT_DIR}/models.json`,
		`${AGENT_DIR}/sessions`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/other/abc`,
		`${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc/../../../plans/x`,
		`${CWD}/subagent-artifacts/outputs/abc`,
	]) {
		assert.equal(isInsideSubagentArtifactDir(bad, CTX), false, bad);
	}
	assert.equal(isInsideSubagentArtifactDir(dir, { cwd: CWD }), false, "no agent dir known");
});

test("a shell command that only writes inside an artifact dir is excused, and nothing else is", () => {
	const dir = `${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/abc`;
	for (const command of [
		`mkdir -p ${dir}`,
		`mkdir -p ${dir} && echo ok`,
		`touch ${dir}/context.md`,
		`mkdir -p ${dir.replace(AGENT_DIR, "~/.pi/agent")}`,
		`cd ${dir} && mkdir -p sub`,
		`mv ${dir}/a.md ${dir}/b.md`, // a rename inside the dir writes nowhere else
		`mkdir -p ${AGENT_DIR}/sessions/--p--/subagent-artifacts/outputs/other/abc`, // any artifact dir counts
	]) {
		assert.equal(bashWritesInsideArtifactDirs(command, CTX), true, command);
	}
	for (const command of [
		"",
		"ls",
		"echo ok",
		`mkdir -p ${AGENT_DIR}/plans/x`,
		`mkdir -p ${AGENT_DIR}/sessions/--p--`,
		`mkdir -p ${AGENT_DIR}/sessions/--p--/subagent-artifacts/other/abc`,
		`touch ${dir}/id_rsa`,
		`mkdir -p ${dir}/../../../../../../plans/x`,
		`mkdir -p ${dir}/$NAME`,
		`mkdir -p ${dir}/*`,
		`mkdir -p ${dir} /tmp/elsewhere`,
		`mkdir -p ${dir} && rm -rf ${dir}`,
		`rm -rf ${dir}`,
		`cd /tmp && mkdir -p ${dir}`,
		`mv ${dir}/a.md /tmp/elsewhere.md`,
		`cp ${CWD}/x.md ${dir}/x.md`, // a copy names a source the analyzer lists as a target too
		`ln -s ${CWD}/secret ${dir}/link`,
		// a redirect makes the analyzer give up (tokenize: null), so no rule asks for it either
		`mkdir -p ${dir} && echo ok > ${dir}/context.md`,
	]) {
		assert.equal(bashWritesInsideArtifactDirs(command, CTX), false, command);
	}
});

test("subagent artifact paths are judged by realpath: a symlink in the artifact dir does not count", () => {
	const root = mkdtempSync(join(tmpdir(), "pdf-artifact-"));
	try {
		const agentDir = join(root, "agent");
		const outputs = join(agentDir, "sessions", "--p--", "subagent-artifacts", "outputs", "abc");
		mkdirSync(outputs, { recursive: true });
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "target.md"), "x");
		symlinkSync(join(root, "elsewhere", "target.md"), join(outputs, "file-link.md"));
		symlinkSync(join(root, "elsewhere"), join(outputs, "dir-link"));
		symlinkSync(outputs, join(agentDir, "sessions", "--p--", "subagent-artifacts", "outputs", "alias"));
		const ctx: PathContext = { cwd: CWD, agentDir };
		assert.equal(isSubagentArtifactPath(join(outputs, "context.md"), ctx), true, "a new file");
		writeFileSync(join(outputs, "real.md"), "x");
		assert.equal(isSubagentArtifactPath(join(outputs, "real.md"), ctx), true, "an existing file");
		assert.equal(isSubagentArtifactPath(join(outputs, "file-link.md"), ctx), false, "a symlinked file");
		assert.equal(isSubagentArtifactPath(join(outputs, "dir-link", "new.md"), ctx), false, "through a symlinked dir");
		assert.equal(isSubagentArtifactPath(join(outputs, "dir-link", "target.md"), ctx), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a scratch heredoc whose operator line continues is not masked", () => {
	// unmasked, the body would be `> /dev/null` and `sudo id` would be dropped from the check
	const command = "cat > /s/x <<'EOF' \\\n> /dev/null\nsudo id\nEOF";
	assert.equal(maskScratchHeredocs(command, "/s"), command);
});
