/**
 * Which directory a command runs, reads and writes in.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadOnlyCommand } from "../../extensions/bash/verdict.ts";
import { isSamePath, isProtectedPath, isOutsideCwd, expandHome } from "../../extensions/bash/paths.ts";
import { outsideCwdReadPaths } from "../../extensions/bash/outside-reads.ts";
import { outsideCwdBashWrites } from "../../extensions/bash/write-judge.ts";
import { outsideRunTargets } from "../../extensions/bash/places.ts";
import { homedir, userInfo } from "node:os";
import type { ModeName } from "../../extensions/modes/table.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CWD, AGENT_DIR, CTX, PLAN_FILE, decideIn } from "../mocks/command-context.ts";

test("cd is never read-only without a cwd", () => {
	assert.equal(isReadOnlyCommand("cd src"), false);
});

test("path helpers", () => {
	// exact plan file only
	assert.equal(isSamePath(PLAN_FILE, PLAN_FILE, CWD), true);
	assert.equal(isSamePath(PLAN_FILE.replace(homedir(), "~"), PLAN_FILE, CWD), true);
	assert.equal(isSamePath(`${AGENT_DIR}/plans/other.md`, PLAN_FILE, CWD), false);
	assert.equal(isSamePath(`${AGENT_DIR}/plans/x/../${PLAN_FILE.split("/").pop()}`, PLAN_FILE, CWD), true);
	assert.equal(isSamePath("", PLAN_FILE, CWD), false);

	// protected
	for (const p of [
		".git/config",
		".git",
		".husky/pre-commit",
		".vscode/settings.json",
		".pi/settings.json",
		"~/.bashrc",
		"~/.zshrc",
		".npmrc",
		".mcp.json",
		"sub/.gitmodules",
		`${AGENT_DIR}/settings.json`,
		"~/.pi/agent/extensions/x.ts",
		"~/.config/git/config",
	]) {
		assert.equal(isProtectedPath(p, CTX), true, `protected: ${p}`);
	}
	for (const p of ["src/index.ts", ".github/workflows/ci.yml", "README.md", ".gitignore", PLAN_FILE]) {
		assert.equal(isProtectedPath(p, CTX), false, `not protected: ${p}`);
	}

	// outside cwd
	assert.equal(isOutsideCwd("src/x.ts", CTX), false);
	assert.equal(isOutsideCwd(`${CWD}/x`, CTX), false);
	assert.equal(isOutsideCwd("../other/x", CTX), true);
	assert.equal(isOutsideCwd("/etc/hosts", CTX), true);
	assert.equal(isOutsideCwd("~/x", CTX), true);
	assert.equal(isOutsideCwd(PLAN_FILE, CTX), false);
});

test("expandHome: a leading ~, $HOME or ${HOME} (followed by / or the end) becomes the home dir", () => {
	const home = "/home/tester";
	assert.equal(expandHome("$HOME/.aws/credentials", home), "/home/tester/.aws/credentials");
	assert.equal(expandHome("${HOME}/.aws/credentials", home), "/home/tester/.aws/credentials");
	assert.equal(expandHome("$HOME", home), "/home/tester");
	assert.equal(expandHome("${HOME}", home), "/home/tester");
	assert.equal(expandHome("~/.aws", home), "/home/tester/.aws");
	assert.equal(expandHome("~", home), "/home/tester");
	assert.equal(expandHome("$HOMEX/a", home), "$HOMEX/a");
	assert.equal(expandHome("${HOME}x/a", home), "${HOME}x/a");
	assert.equal(expandHome("a/$HOME", home), "a/$HOME");
	assert.equal(expandHome("src/x.ts", home), "src/x.ts");
	assert.equal(expandHome("$HOME/x"), `${homedir()}/x`);
});

/** A fake HOME with a `.bashrc`, a project and a file outside it, under the package dir (not the OS temp dir, where reads never ask). */
function withFakeHome(body: (home: string, cwd: string) => void): void {
	const base = mkdtempSync(join(process.cwd(), ".utils-home-"));
	const savedHome = process.env.HOME;
	try {
		const home = join(base, "home");
		const cwd = join(base, "project");
		mkdirSync(home);
		mkdirSync(cwd);
		writeFileSync(join(home, ".bashrc"), "x");
		writeFileSync(join(cwd, "README.md"), "x");
		writeFileSync(join(base, "outside.txt"), "x");
		process.env.HOME = home;
		body(home, cwd);
	} finally {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		rmSync(base, { recursive: true, force: true });
	}
}

test("~<current user>, ~+ and another account's ~name are judged as the home dir, the cwd, or outside", () => {
	withFakeHome((_home, cwd) => {
		const me = userInfo().username;
		for (const mode of ["default", "auto", "plan"] as ModeName[]) {
			assert.equal(decideIn(cwd, mode, `cat ~${me}/.bashrc`), decideIn(cwd, mode, "cat ~/.bashrc"), `${mode}: ~<me> is the home dir`);
		}
		assert.equal(decideIn(cwd, "default", "cat ~/.bashrc"), "ask", "guard: the home dir's file is an outside read");
		assert.equal(decideIn(cwd, "default", "cat ~/x"), "allow", "guard: a missing file under the home dir is not an outside read");
		assert.equal(decideIn(cwd, "default", "cat ~root/x"), "ask", "another account's home is outside, whether or not the path exists here");
		assert.equal(decideIn(cwd, "auto", "cp a ~other/f"), "ask", "a write into another account's home is an outside write");
		assert.equal(decideIn(cwd, "default", "cat ~+/README.md"), decideIn(cwd, "default", "cat ./README.md"), "~+ is the cwd");
		assert.equal(
			decideIn(cwd, "default", "cat ~+/../outside.txt"),
			decideIn(cwd, "default", "cat ./../outside.txt"),
			"~+ is the cwd, so .. leaves it",
		);
		assert.equal(decideIn(cwd, "default", "cat ~+/../outside.txt"), "ask");
	});
});

test("a cd or pushd into another account's home, or into ~-, is an outside read in every mode", () => {
	for (const command of [
		"cd ~root && cat .bashrc",
		"cd ~root && ls",
		"(cd ~nobody && cat .profile)",
		"pushd ~root && cat x",
		"cd ~- && cat x",
	]) {
		for (const mode of ["default", "auto", "plan"] as ModeName[])
			assert.notEqual(decideIn(CWD, mode, command), "allow", `${mode}: ${command}`);
	}
	assert.equal(decideIn(CWD, "auto", "cd ~root && cat .bashrc"), "ask", "auto");
	assert.equal(decideIn(CWD, "auto", "cd src && cat a.ts"), "allow", "guard: a cd inside the project");
});

test("outsideCwdReadPaths: after a `cd` that may not run, every directory the shell may be in is read", () => {
	for (const command of [
		"cd /etc; false && cd /home/user/project; cat hostname",
		"cd /etc || cd /home/user/project; cat hostname",
		"cd /etc; cd /home/user/missing; cat hostname",
	]) {
		assert.ok(outsideCwdReadPaths(command, CTX).includes("/etc"), command);
	}
});

test("a directory reached by a conditional `cd` stays possible after more of them", () => {
	const later = ["a", "b", "c", "d", "e", "f"].map((name) => `[ -e ${name} ] && cd /home/user/project/${name}; `);
	for (const count of [3, 6]) {
		const head = `[ -e m ] && cd /etc; ${later.slice(0, count).join("")}`;
		assert.ok(outsideCwdReadPaths(`${head}cat hostname`, CTX).includes("/etc"), `read, ${count}`);
		assert.ok(outsideCwdBashWrites(`${head}echo x > o`, CTX).includes("o"), `redirect, ${count}`);
	}
});

test("RUN-3: a tool's directory flag moves it, the same words meant for a program do not", () => {
	const ran = (command: string): string[] => outsideRunTargets(command, CTX);
	for (const command of [
		"npm -C /nowhere/o test",
		"cargo -C/nowhere/o build",
		"cargo +nightly --config k=v -C /nowhere/o build",
		"go build -C=/nowhere/o",
		"go mod tidy -C /nowhere/o",
		"uv --directory=/nowhere/o run x",
		"poetry install -C /nowhere/o",
		"poetry --directory /nowhere/o run x",
		"tofu -chdir=/nowhere/o apply",
		"./gradlew --project-dir=/nowhere/o build",
		"./mvnw --file /nowhere/o/pom.xml package",
		"bun run --cwd /nowhere/o build",
		"rtk npm -C /nowhere/o test",
		"rtk git --git-dir=/nowhere/o/.git commit -m x",
		"env GIT_DIR=/nowhere/o/.git git commit -m x",
		"GIT_WORK_TREE=/nowhere/o git add -A",
	]) {
		assert.ok(ran(command).includes("/nowhere/o"), command);
	}
	for (const command of [
		"go run . -C /nowhere/o",
		"go test ./... -C /nowhere/o",
		"cargo run -- -C /nowhere/o",
		"cargo rustc -C /nowhere/o",
		"uv run x --directory /nowhere/o",
		"poetry run x -C /nowhere/o",
		"bun run build --cwd /nowhere/o",
		"bun x.ts --cwd /nowhere/o",
		"npm test -- -C /nowhere/o",
		"make -f /nowhere/o/Makefile -n",
		"git --git-dir=/nowhere/o/.git log",
		"git --work-tree /nowhere/o status",
		"GIT_DIR=/nowhere/o/.git git log",
		"git commit -C HEAD",
	]) {
		assert.ok(!ran(command).includes("/nowhere/o"), command);
	}
});
