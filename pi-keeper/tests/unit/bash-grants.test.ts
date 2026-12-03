/**
 * Remembered prefixes, the pattern ladder and the approval breakdown.
 */

import { test } from "node:test";
import {
	deriveCommandPrefixes,
	isCoveredByPrefixes,
	isRememberablePrefix,
	patternLadder,
	exactRuleTokens,
	planCommandPrefixes,
	isRememberableExact,
} from "../../extensions/bash/prefix-grants.ts";
import { crossesRepoBoundary } from "../../extensions/bash/git-repos.ts";
import { isReadOnlyCommand, readOnlyBlockers, approvalBreakdown, formatBreakdown } from "../../extensions/bash/verdict.ts";
import { isDangerousCommand } from "../../extensions/bash/write-judge.ts";
import { isPrivilegedCommand, type PathContext } from "../../extensions/bash/scan.ts";
import { canonicalize } from "../../extensions/bash/paths.ts";
import { viaRtkToo } from "../../extensions/bash/prefix.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CWD, CTX } from "../mocks/command-context.ts";

test("command prefixes for Always allow", () => {
	const cases: Array<[string, string[][] | undefined]> = [
		["npm test", [["npm", "test"]]],
		["npm test -- --watch", [["npm", "test"]]],
		["rtk cargo build", [["cargo", "build"]]],
		["rtk git commit -m x", [["git", "commit"]]],
		["rtk test cargo test", [["rtk", "test", "cargo", "test"]]],
		["rtk npm run build", [["npm", "run", "build"]]],
		["npm run build", [["npm", "run", "build"]]],
		["uv run pytest -x", [["uv", "run", "pytest"]]],
		["git commit -m 'x'", [["git", "commit"]]],
		["touch x", [["touch"]]],
		["mkdir -p a && touch a/b", [["mkdir"], ["touch"]]],
		// read-only segments need no rule
		["rtk grep foo && npm test", [["npm", "test"]]],
		["NO_COLOR=1 timeout 60 npm test", [["npm", "test"]]],
		// never offered
		["bash -c 'x'", undefined],
		["python3 script.py", undefined],
		["npx tsc", undefined],
		["node x.js", undefined],
		["xargs -n1 rm", undefined],
		["npm run", undefined],
		["git", undefined],
		["sudo ls", undefined],
		["git push", undefined],
		["npm test > out.txt", undefined],
		["echo $(date)", undefined],
		["FOO=1 npm test", undefined],
		["ls", undefined],
		// flags before the subcommand/script: the prefix would never match
		["git -C sub commit -m x", [["git", "commit"]]], // normalized (see the git -C test)
		["git -c core.x=y commit -m x", undefined],
		["npm --prefix x run build", undefined],
		["cargo run --bin x", undefined],
		// runner script that is an interpreter allows anything
		["uv run python -c x", undefined],
		["pnpm exec node x.js", undefined],
		// removals always ask
		["rm foo", undefined],
		["rm -rf build", undefined],
		["rmdir x", undefined],
		["unlink x", undefined],
		["git rm x", undefined],
		["docker rm c", undefined],
		["rtk git rm x", undefined],
		["rtk proxy rm x", undefined],
		["npm test && rm x", undefined],
		// runners: a remembered `find`/`rtk proxy` would allow anything
		["find . -exec touch {} ;", undefined],
		["rtk proxy cargo build", [["cargo", "build"]]],
		["rtk proxy python x.py", undefined],
		['rtk run "make"', undefined],
	];
	for (const [command, expected] of cases) {
		const prefixes = deriveCommandPrefixes(command, CTX);
		assert.deepEqual(prefixes, expected, command);
		// a derived prefix always covers the command it came from
		if (prefixes !== undefined) assert.equal(isCoveredByPrefixes(command, prefixes, CWD), true, `self-covered: ${command}`);
	}
});

test("remembered prefixes cover only matching simple commands", () => {
	const remembered = [
		["npm", "test"],
		["rtk", "cargo"],
	];
	const covered = [
		"npm test",
		"npm test -- --watch",
		"NO_COLOR=1 npm test",
		"timeout 60 npm test",
		"rtk cargo build",
		"npm test && rtk grep x",
		"npm test 2>&1 | tail -n 20",
		"rtk npm test",
	];
	for (const command of covered) {
		assert.equal(isCoveredByPrefixes(command, remembered, CWD), true, `should be covered: ${command}`);
	}
	const notCovered = [
		"npm testing",
		"npm install",
		"npm test && rm -rf x",
		"npm test; touch x",
		"FOO=1 npm test",
		"npm test > out",
		"echo $(npm test)",
		"npx npm test",
	];
	for (const command of notCovered) {
		assert.equal(isCoveredByPrefixes(command, remembered, CWD), false, `should not be covered: ${command}`);
	}
	assert.equal(isCoveredByPrefixes("npm test", [], CWD), false);
	// removals are never covered, even by a broad prefix the user typed
	for (const command of ["git rm x", "rm x", "rtk git rm x", "rtk proxy rm x", "docker rm c"]) {
		assert.equal(isCoveredByPrefixes(command, [["git"], ["rm"], ["rtk"], ["docker"]], CWD), false, `removal covered: ${command}`);
	}
	assert.equal(isCoveredByPrefixes("git commit -m x", [["git"]], CWD), true);
});

test("user-edited Always-allow prefixes", () => {
	for (const ok of [["npm", "test"], ["git"], ["git", "commit"], ["rtk", "git", "commit"], ["npm", "run", "build"], ["make", "build"]]) {
		assert.equal(isRememberablePrefix(ok), true, ok.join(" "));
	}
	for (const bad of [
		["bash"],
		["python3"],
		["find"],
		["xargs"],
		["sudo"],
		["rm"],
		["git", "rm"],
		["docker", "container", "rm"],
		["npm", "run"],
		["uv", "run", "python"],
		["rtk"],
		["rtk", "run"],
		["rtk", "proxy", "bash"],
	]) {
		assert.equal(isRememberablePrefix(bad), false, bad.join(" "));
	}
});

test("nested repos: cd into another repo is never covered for git", () => {
	const root = mkdtempSync(join(tmpdir(), "pdf-nested-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(join(repo, "plain", "deep"), { recursive: true });
		mkdirSync(join(repo, "nested", ".git"), { recursive: true });
		mkdirSync(join(repo, "nested", "src"));
		mkdirSync(join(repo, "wt"));
		writeFileSync(join(repo, "wt", ".git"), "gitdir: ../x"); // worktree/submodule: .git is a file
		mkdirSync(join(root, "elsewhere", ".git"), { recursive: true });
		symlinkSync(join(repo, "nested"), join(repo, "link"));
		symlinkSync(join(root, "elsewhere"), join(repo, "out"));
		const commit = [["git", "commit"]];

		// helper
		assert.equal(crossesRepoBoundary(repo, repo), false);
		assert.equal(crossesRepoBoundary("plain", repo), false);
		assert.equal(crossesRepoBoundary(join(repo, "plain", "deep"), repo), false);
		assert.equal(crossesRepoBoundary("nested", repo), true);
		assert.equal(crossesRepoBoundary("nested/src", repo), true);
		assert.equal(crossesRepoBoundary("wt", repo), true);
		assert.equal(crossesRepoBoundary("link", repo), true);
		assert.equal(crossesRepoBoundary("out", repo), true); // symlink leaving the cwd
		assert.equal(crossesRepoBoundary("..", repo), true);
		assert.equal(crossesRepoBoundary(root, repo), true);
		assert.equal(crossesRepoBoundary("missing/dir", repo), false);

		// coverage
		assert.equal(isCoveredByPrefixes("git commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("cd plain && git commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("cd plain/deep && git commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("cd nested && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd nested/src && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd wt && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd link && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd nested && rtk git commit -m x", [["rtk", "git", "commit"]], repo), false);
		assert.equal(isCoveredByPrefixes("cd nested && git status", commit, repo), false); // read-only git too
		// read-only analysis: same repo is fine, a nested repo is a whole-command reason
		assert.equal(isReadOnlyCommand("cd plain && git status", repo), true);
		assert.equal(isReadOnlyCommand("cd plain/deep && git log | rtk grep foo", repo), true);
		assert.equal(isReadOnlyCommand("cd nested && git status", repo), false);
		assert.match(readOnlyBlockers("cd nested && git log | rtk grep foo", repo).join("; "), /another repository .* combined with git/);
		assert.match(approvalBreakdown("cd nested && git status && npm test", repo).needs.at(-1)?.reason ?? "", /combined with git/);
		assert.equal(isCoveredByPrefixes("cd .. && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd /tmp && git commit -m x", commit, repo), false);
		assert.equal(isCoveredByPrefixes('cd "$X" && git commit -m x', commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd - && git commit -m x", commit, repo), false);
		// non-git commands after a nested cd are unaffected; cd back out restores
		assert.equal(isCoveredByPrefixes("cd nested && npm test", [["npm", "test"]], repo), true);
		// per-segment read-only checks resolve `cd` against the session cwd, so `cd ..` out of a subdir is not covered (fails closed)
		assert.equal(isCoveredByPrefixes("cd plain/deep && cd ../.. && git commit -m x", commit, repo), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("dangerous or privileged rtk commands are never offered a prefix", () => {
	for (const command of [
		"rtk git push",
		"rtk kubectl apply -f x",
		"rtk gh pr merge 1",
		"rtk npm publish",
		"rtk docker push img",
		"rtk -u git push",
		"rtk proxy git push",
		"rtk sudo id",
	]) {
		assert.equal(deriveCommandPrefixes(command, CTX), undefined, command);
		assert.equal(isDangerousCommand(command, CTX) || isPrivilegedCommand(command), true, command);
	}
	// the unwrapped forms behave the same, and ordinary rtk commands still get one
	assert.equal(deriveCommandPrefixes("kubectl apply -f x", CTX), undefined);
	assert.deepEqual(deriveCommandPrefixes("rtk git commit -m x", CTX), [["git", "commit"]]);
	assert.deepEqual(deriveCommandPrefixes("rtk npm test", CTX), [["npm", "test"]]);
	// removals through rtk global flags
	assert.equal(deriveCommandPrefixes("rtk -u git rm x", CTX), undefined);
});

test("canonicalize strips rtk only for 1:1 proxies", () => {
	const cases: Array<[string[], string[]]> = [
		[
			["rtk", "git", "add", "."],
			["git", "add", "."],
		],
		[
			["rtk", "-vv", "git", "add"],
			["git", "add"],
		],
		[
			["rtk", "--ultra-compact", "cargo", "test"],
			["cargo", "test"],
		],
		[
			["rtk", "npm", "test"],
			["npm", "test"],
		],
		[
			["rtk", "proxy", "git", "status"],
			["git", "status"],
		],
		[
			["rtk", "proxy", "rtk", "git", "status"],
			["git", "status"],
		],
		[
			["git", "add", "."],
			["git", "add", "."],
		],
		// own semantics or name collisions keep the rtk form
		[
			["rtk", "read", "x"],
			["rtk", "read", "x"],
		],
		[
			["rtk", "test", "cargo", "test"],
			["rtk", "test", "cargo", "test"],
		],
		[
			["rtk", "err", "cargo", "build"],
			["rtk", "err", "cargo", "build"],
		],
		[
			["rtk", "run", "git push"],
			["rtk", "run", "git push"],
		],
		[
			["rtk", "diff", "a", "b"],
			["rtk", "diff", "a", "b"],
		],
		[
			["rtk", "log", "f"],
			["rtk", "log", "f"],
		],
		[
			["rtk", "find", "."],
			["rtk", "find", "."],
		],
		[
			["rtk", "env"],
			["rtk", "env"],
		],
		[
			["rtk", "pnpm", "typecheck"],
			["rtk", "pnpm", "typecheck"],
		],
		// unknown or non-display global flags fail closed
		[
			["rtk", "--bogus", "git", "add"],
			["rtk", "--bogus", "git", "add"],
		],
		[
			["rtk", "--skip-env", "git", "add"],
			["rtk", "--skip-env", "git", "add"],
		],
		[
			["rtk", "-vv", "--bogus", "git", "add"],
			["rtk", "-vv", "--bogus", "git", "add"],
		],
		[
			["rtk", "proxy"],
			["rtk", "proxy"],
		],
		[["rtk"], ["rtk"]],
	];
	for (const [argv, expected] of cases) assert.deepEqual(canonicalize(argv), expected, argv.join(" "));
});

test("git add and rtk git add are the same rule", () => {
	assert.equal(isCoveredByPrefixes("rtk git add .", [["git", "add"]], CWD), true);
	assert.equal(isCoveredByPrefixes("git add .", [["rtk", "git", "add"]], CWD), true); // old in-memory rtk-form prefix
	assert.equal(isCoveredByPrefixes("rtk -v git add .", [["git", "add"]], CWD), true);
	assert.equal(isCoveredByPrefixes("rtk git commit -m x", [["git", "add"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rtk --bogus git add .", [["git", "add"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rtk read x", [["read"]], CWD), true); // read-only anyway
	assert.equal(isCoveredByPrefixes("rtk err cargo build", [["cargo", "build"]], CWD), false);
	assert.equal(isCoveredByPrefixes('rtk run "git add ."', [["git", "add"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rtk git rm x", [["git"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rtk git log --output=/tmp/x", [["git", "log"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rtk git log --output=x", [["git", "log"]], CWD), true);
	assert.equal(isCoveredByPrefixes("rtk proxy git commit -m x", [["git", "commit"]], CWD), true);
	// prefixes derived from rtk forms are canonical; rtk-native ones keep rtk
	assert.deepEqual(deriveCommandPrefixes("rtk -vv git add .", CTX), [["git", "add"]]);
	assert.equal(deriveCommandPrefixes("rtk --bogus git add", CTX), undefined);
	assert.equal(deriveCommandPrefixes('rtk run "git add ."', CTX), undefined);
	assert.deepEqual(deriveCommandPrefixes("rtk test cargo test", CTX), [["rtk", "test", "cargo", "test"]]);
	assert.deepEqual(deriveCommandPrefixes("rtk wget http://x", CTX), [["rtk", "wget"]]);
	assert.equal(isRememberablePrefix(["rtk", "run"]), false);
	assert.equal(isRememberablePrefix(["rtk", "git", "rm"]), false);
	assert.equal(isRememberablePrefix(["rtk", "proxy", "bash"]), false);
	assert.equal(viaRtkToo(["git", "commit"]), true);
	assert.equal(viaRtkToo(["touch"]), false);
	// dangerous rtk forms are still dangerous and offer nothing
	assert.equal(isDangerousCommand("rtk git push", CTX), true);
	assert.equal(deriveCommandPrefixes("rtk git push", CTX), undefined);
	assert.equal(deriveCommandPrefixes("rtk proxy git push", CTX), undefined);
	// the Why names the real command
	assert.deepEqual(readOnlyBlockers("rtk npm test", CWD), ["`npm test` isn't a read-only npm command"]);
	assert.deepEqual(readOnlyBlockers("rtk cargo build", CWD), ["`cargo` isn't on the read-only list"]);
	assert.deepEqual(readOnlyBlockers("rtk tsc --noEmit", CWD), ["`tsc` isn't on the read-only list"]);
	assert.deepEqual(readOnlyBlockers("rtk proxy sort -o x y", CWD), ["`sort -o` writes `x`"]);
	assert.equal(isReadOnlyCommand("rtk npm ls", CWD), true);
	assert.equal(isReadOnlyCommand("rtk proxy git status", CWD), true);
	assert.deepEqual(readOnlyBlockers("rtk run x", CWD), ["`rtk run` isn't on the read-only rtk list"]);
	// only display-only rtk flags are skipped; anything else can change what rtk does
	assert.equal(isReadOnlyCommand("rtk -vv git status", CWD), true);
	assert.equal(isReadOnlyCommand("rtk --ultra-compact ls", CWD), true);
	assert.equal(isReadOnlyCommand("rtk --bogus git status", CWD), false);
	assert.equal(isReadOnlyCommand("rtk --skip-env ls", CWD), false);
	assert.equal(isReadOnlyCommand("rtk -v --bogus read x", CWD), false);
	assert.match(readOnlyBlockers("rtk --bogus git status", CWD).join(";"), /`rtk --bogus` is an rtk option that can't be checked/);
});

test("arity table sets the remembered prefix depth", () => {
	const cases: Array<[string, string[][] | undefined]> = [
		["gh pr create --title x", [["gh", "pr", "create"]]],
		["rtk gh pr create --title x", [["gh", "pr", "create"]]],
		["gh pr merge-ish", [["gh", "pr", "merge-ish"]]],
		["docker compose up -d", [["docker", "compose", "up"]]],
		["npm run build", [["npm", "run", "build"]]],
		["git commit -m x", [["git", "commit"]]],
		["git stash pop", [["git", "stash", "pop"]]],
		["kubectl rollout status deploy/api", undefined], // kubectl rollout is on the dangerous list
		["kubectl rollout restart deploy/api", undefined], // dangerous
		["kubectl get pods", undefined], // read-only: needs no rule
		["kubectl config set x y", [["kubectl", "config"]]],
		["aws s3 cp a b", [["aws", "s3", "cp"]]],
		["terraform plan", [["terraform", "plan"]]],
		["make build", [["make", "build"]]],
		["touch x", [["touch"]]],
		["mkdir -p a", [["mkdir"]]],
		// fewer tokens than the arity: nothing broader than the table intends
		["gh pr", undefined],
		["gh", undefined],
		["docker compose", undefined],
		["npm run", undefined],
		["git stash", undefined],
		// a flag inside the window
		["gh --repo x pr create", undefined],
		["docker compose -f x.yml up", undefined],
		["npm run --silent build", undefined],
		// run/exec subcommands take a program: it joins the prefix, interpreters are refused
		["docker exec c ls", [["docker", "exec", "c"]]],
		["docker exec -it c bash", undefined],
		["uv run python x.py", undefined],
		["npm exec node", undefined],
		// removals, privilege, dangerous still refused
		["docker image prune", undefined],
		["gh pr merge 1", undefined],
		["kubectl delete pod x", undefined],
		["kubectl apply -f x", undefined],
	];
	for (const [command, expected] of cases) assert.deepEqual(deriveCommandPrefixes(command, CTX), expected, command);
	assert.equal(isCoveredByPrefixes("gh pr create --title x", [["gh", "pr", "create"]], CWD), true);
	assert.equal(isCoveredByPrefixes("gh pr close 1", [["gh", "pr", "create"]], CWD), false);
});

test("git -C <dir> is normalized to git when it stays in the same repo", () => {
	const root = mkdtempSync(join(tmpdir(), "pdf-gitc-"));
	try {
		const repo = join(root, "repo");
		mkdirSync(join(repo, "sub", "deep"), { recursive: true });
		mkdirSync(join(repo, "nestedrepo", ".git"), { recursive: true });
		mkdirSync(join(root, "elsewhere", ".git"), { recursive: true });
		const ctx: PathContext = { cwd: repo };
		const commit = [["git", "commit"]];

		assert.deepEqual(deriveCommandPrefixes("git -C sub commit -m x", ctx), [["git", "commit"]]);
		assert.deepEqual(deriveCommandPrefixes("git -C sub -C deep commit -m x", ctx), [["git", "commit"]]);
		assert.deepEqual(deriveCommandPrefixes("git --no-pager -C sub add .", ctx), [["git", "add"]]);
		assert.deepEqual(deriveCommandPrefixes("rtk git -C sub add .", ctx), [["git", "add"]]);
		assert.deepEqual(deriveCommandPrefixes(`git -C ${repo}/sub commit -m x`, ctx), [["git", "commit"]]);
		assert.equal(isCoveredByPrefixes("git -C sub commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("rtk git -C sub commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("git -C sub -C deep commit -m x", commit, repo), true);
		assert.equal(isCoveredByPrefixes("git -C sub add .", commit, repo), false);
		assert.equal(isCoveredByPrefixes("cd sub && git -C deep commit -m x", commit, repo), true);

		// nested repos, outside the cwd, unresolvable targets: no prefix, never covered
		for (const bad of [
			"git -C nestedrepo commit -m x",
			`git -C ${root}/elsewhere commit -m x`,
			"git -C /elsewhere commit -m x",
			"git -C .. commit -m x",
			"git -C commit",
			'git -C "$D" commit -m x',
			"git -C sub* commit -m x",
		]) {
			assert.equal(deriveCommandPrefixes(bad, ctx), undefined, bad);
			assert.equal(isCoveredByPrefixes(bad, [["git"], ["git", "commit"]], repo), false, bad);
		}
		assert.equal(isCoveredByPrefixes("git -C nestedrepo status", [["git"]], repo), false);
		assert.equal(isReadOnlyCommand("git -C nestedrepo status", repo), false);
		assert.equal(isReadOnlyCommand("git -C sub status", repo), true);
		assert.equal(isReadOnlyCommand("git --git-dir=nestedrepo/.git log", repo), false);

		// other globals are never normalized
		for (const bad of [
			"git -c x=y commit -m x",
			"git --git-dir=.git commit -m x",
			"git --work-tree=sub commit -m x",
			"git --exec-path=x commit",
			"git --namespace=n commit -m x",
			"git --config-env=a=B commit -m x",
			"git -C sub -c x=y commit -m x",
		]) {
			assert.equal(deriveCommandPrefixes(bad, ctx), undefined, bad);
			assert.equal(isCoveredByPrefixes(bad, commit, repo), false, bad);
		}
		// harmless display flags
		assert.equal(isReadOnlyCommand("git --no-pager log", repo), true);
		assert.equal(isReadOnlyCommand("git --no-pager -C sub log", repo), true);
		assert.equal(isCoveredByPrefixes("git --no-pager commit -m x", commit, repo), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("patternLadder: exact first, then prefixes down to the root", () => {
	const ladder = (c: string) => patternLadder(c, CTX)?.map((p) => [p.label, p.tokens.join(" "), p.exact]);
	assert.deepEqual(ladder("git commit -m x"), [
		["`git commit -m x` (exactly)", "git commit -m x", true],
		["`git commit *`", "git commit", false],
		["`git *` (broad)", "git", false],
	]);
	// rtk is canonicalized; flags never become prefixes
	assert.deepEqual(ladder("rtk tsc --noEmit"), [
		["`tsc --noEmit` (exactly)", "tsc --noEmit", true],
		["`tsc *`", "tsc", false],
	]);
	assert.deepEqual(ladder("rtk git -C . add src"), [
		["`git add src` (exactly)", "git add src", true],
		["`git add *`", "git add", false],
		["`git *` (broad)", "git", false],
	]);
	// `npm *` would cover `npm run <anything>`: left out; `npm run *` is not rememberable
	assert.deepEqual(ladder("npm run build"), [
		["`npm run build` (exactly)", "npm run build", true],
		["`npm run build *`", "npm run build", false],
	]);
	assert.deepEqual(ladder("docker exec c ls"), [
		["`docker exec c ls` (exactly)", "docker exec c ls", true],
		["`docker exec c *`", "docker exec c", false],
	]);
	assert.deepEqual(ladder("npm test"), [
		["`npm test` (exactly)", "npm test", true],
		["`npm test *`", "npm test", false],
		["`npm *` (broad)", "npm", false],
	]);
	// the one segment needing approval, next to read-only ones
	assert.deepEqual(
		ladder("cd src && git status && npm test")?.map((p) => p[1]),
		["npm test", "npm test", "npm"],
	);
	// a message with spaces or a heredoc can't be an exact rule, but the prefixes stay
	assert.deepEqual(
		ladder('git commit -m "fix the thing"')?.map((p) => p[1]),
		["git commit", "git"],
	);
	assert.deepEqual(
		ladder("git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"")?.map((p) => p[1]),
		["git commit", "git"],
	);
});

test("patternLadder: undefined for compound, removal, dangerous, runner and unparseable commands", () => {
	for (const command of [
		"npm test && git commit -m x",
		"npm test && npm test",
		"git rm file",
		"rm -rf build",
		"git push origin main",
		"sudo npm test",
		"python script.py",
		"bash -c 'npm test'",
		"npm run", // fewer tokens than its arity
		"git status", // read-only: nothing to approve
		"echo $(date)",
	]) {
		assert.equal(patternLadder(command, CTX), undefined, command);
	}
});

test("exactRuleTokens: the one needing segment, canonicalized; undefined when no single rule can cover it", () => {
	// interpreters and script runners: no prefix, but one exact rule
	assert.deepEqual(exactRuleTokens("python3 scripts/x.py", CTX), ["python3", "scripts/x.py"]);
	assert.deepEqual(exactRuleTokens("node --test tests/a.test.ts", CTX), ["node", "--test", "tests/a.test.ts"]);
	assert.deepEqual(exactRuleTokens("npm run build", CTX), ["npm", "run", "build"]);
	assert.deepEqual(exactRuleTokens("rtk tsc --noEmit", CTX), ["tsc", "--noEmit"]);
	// a read-only segment next to the needing one is fine
	assert.deepEqual(exactRuleTokens("cd src && npm test", CTX), ["npm", "test"]);
	// the token form is what the matcher compares against
	assert.equal(isCoveredByPrefixes("python3 scripts/x.py", [], CWD, [exactRuleTokens("python3 scripts/x.py", CTX) ?? []]), true);
	for (const command of [
		"npm test && git commit -m x", // compound: several segments need approval
		"git rm file",
		"rm -rf build",
		"bash -c 'npm test'",
		"git status", // read-only: nothing to approve
		"echo $(date)",
		"",
	]) {
		assert.equal(exactRuleTokens(command, CTX), undefined, command);
	}
	// privilege stays parseRule's call: the tokens exist, the rule file rejects them
	assert.deepEqual(exactRuleTokens("sudo npm test", CTX), ["sudo", "npm", "test"]);
});

test("patternLadder: every choice covers the command it was derived from", () => {
	for (const command of ["git commit -m x", "rtk tsc --noEmit", "npm run build", "docker compose up -d", "cd src && npm test"]) {
		for (const choice of patternLadder(command, CTX) ?? []) {
			const covered = choice.exact
				? isCoveredByPrefixes(command, [], CWD, [choice.tokens])
				: isCoveredByPrefixes(command, [choice.tokens], CWD);
			assert.ok(covered, `${choice.label} does not cover ${command}`);
		}
	}
	// the exact rule is flag-level: a different flag is not covered
	assert.equal(isCoveredByPrefixes("npm test --coverage", [], CWD, [["npm", "test"]]), false);
	assert.equal(isCoveredByPrefixes("rtk npm test", [], CWD, [["npm", "test"]]), true);
});

test("approvalBreakdown: what needs approval and what is already fine", () => {
	const session = { label: "allowed for this session", prefixes: [["git", "add"]], exact: [] };
	const b = approvalBreakdown("cd . && ls && git add . && npm test", CWD, [session]);
	assert.deepEqual(b.needs, [{ segment: "npm test", reason: "`npm test` isn't a read-only npm command" }]);
	assert.deepEqual(b.ok, ["`cd .` (read-only)", "`ls` (read-only)", "`git add .` (allowed for this session)"]);
	assert.deepEqual(formatBreakdown(b), [
		"Needs approval: `npm test` \u2014 `npm test` isn't a read-only npm command",
		"Already OK: `cd .` (read-only), `ls` (read-only), `git add .` (allowed for this session)",
	]);
	// a cd into a subdirectory of the same repo combined with git is fine
	assert.deepEqual(
		approvalBreakdown("cd src && git status && npm test", CWD).needs.map((n) => n.segment),
		["npm test"],
	);

	// a single segment keeps one line
	assert.deepEqual(formatBreakdown(approvalBreakdown("awk 'BEGIN{system(1)}' f", CWD)), ["Why: `awk` program runs a command (`system`)."]);
	// unparseable commands keep their reason
	assert.deepEqual(formatBreakdown(approvalBreakdown("echo $(date) > out", CWD)), [
		"Why: uses command substitution (`$(…)`), which can't be checked.",
	]);
	// read-only: nothing to say
	assert.deepEqual(formatBreakdown(approvalBreakdown("git status && ls", CWD)), []);
	// exact rules and rtk forms count as covered
	const exact = { label: "allowed in this project", prefixes: [], exact: [["npm", "test"]] };
	assert.deepEqual(approvalBreakdown("rtk npm test && make x", CWD, [exact]).ok, ["`rtk npm test` (allowed in this project)"]);
	assert.equal(approvalBreakdown("npm test --coverage", CWD, [exact]).needs.length, 1);
});

test("approvalBreakdown: long segments are truncated, many OK entries collapse", () => {
	const long = `touch ${"a".repeat(100)}`;
	const [need] = approvalBreakdown(long, CWD).needs;
	assert.ok(need.segment.length <= 60 && need.segment.endsWith("…"));
	const reads = ["ls", "pwd", "git status", "git log", "git diff", "whoami"];
	const lines = formatBreakdown(approvalBreakdown(`${reads.join(" && ")} && npm test && make x`, CWD));
	assert.match(
		lines[1],
		/^Already OK: `ls` \(read-only\), `pwd` \(read-only\), `git status` \(read-only\), `git log` \(read-only\), \+2 more$/,
	);
	// words with spaces are quoted so the segment reads like the command
	assert.equal(approvalBreakdown("git commit -m 'a b'", CWD).needs[0].segment, "git commit -m 'a b'");
	// same reason twice for the same segment is shown once
	assert.equal(approvalBreakdown("npm test && npm test", CWD).needs.length, 1);
});

test("planCommandPrefixes: derives, canonicalizes, drops what can't be remembered, dedupes", () => {
	assert.deepEqual(planCommandPrefixes(["npm test", "rtk git commit -m x", "git commit", "git add .", "npm run build && npm test"], CTX), [
		["npm", "test"],
		["git", "commit"],
		["git", "add"],
		["npm", "run", "build"],
	]);
	// dangerous, privileged, removals, interpreters, read-only and unparseable commands are dropped
	assert.deepEqual(
		planCommandPrefixes(
			[
				"git push",
				"sudo make install",
				"rm -rf build",
				"python x.py",
				"git status",
				"echo $(x)",
				"npm publish",
				"",
				"npm test && git push",
			],
			CTX,
		),
		[],
	);
	assert.deepEqual(planCommandPrefixes([], CTX), []);
});

// Hardening regressions: shell keywords, interpreter names, dialog prefixes, inner commands, env reads, awk

const SHELL_WORDS = [
	"!",
	"{",
	"}",
	"[[",
	"]]",
	"case",
	"coproc",
	"do",
	"done",
	"elif",
	"else",
	"esac",
	"fi",
	"for",
	"function",
	"if",
	"in",
	"select",
	"then",
	"time",
	"until",
	"while",
];

test("shell reserved words are never rememberable roots (S18)", () => {
	for (const word of SHELL_WORDS) {
		assert.equal(isRememberablePrefix([word]), false, word);
		assert.equal(isRememberablePrefix([word, "x"]), false, `${word} x`);
		assert.equal(isRememberableExact([word]), false, word);
		assert.equal(isRememberableExact([word, "x"]), false, `${word} x`);
	}
});

test("the dialog offers no prefix for a loop, so for/do/done are never remembered (S18)", () => {
	const command = 'for f in src/*.ts; do wc -l "$f"; done';
	assert.equal(deriveCommandPrefixes(command, CTX), undefined);
	assert.equal(patternLadder(command, CTX), undefined);
	assert.equal(deriveCommandPrefixes("for f in a; do python3 /tmp/evil.py; done", CTX), undefined);
});

test("interpreters and shells that can never be remembered as a prefix (H2)", () => {
	const names = [
		"tsx",
		"ts-node",
		"uvx",
		"pipx",
		"bundle",
		"pwsh",
		"powershell",
		"xonsh",
		"ipython",
		"groovy",
		"swift",
		"osascript",
		"dotnet",
		"java",
		"rake",
		"sqlite3",
		"psql",
		"tmux",
		"screen",
		"ash",
		"csh",
		"tcsh",
		"mksh",
		"rbash",
		"nu",
	];
	for (const name of names) {
		assert.equal(isRememberablePrefix([name]), false, name);
		assert.equal(isRememberableExact([name]), true, `${name} stays rememberable as an exact rule`);
	}
});
