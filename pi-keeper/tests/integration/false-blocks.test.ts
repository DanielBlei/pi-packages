/**
 * Reads that name no harm run, and the call next to each that does harm is still stopped (docs/adr/0001-ground-rules.md:
 * "a prompt that names no harm is a bug, like a missed harm"). Nothing is executed. Synthetic data only.
 */
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeSandbox, restoreBell, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

const noPython = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed";
const ENV = ["HOME", "PI_CODING_AGENT_DIR"] as const;
const created: Sandbox[] = [];
const started: Harness[] = [];
let saved: Array<readonly [string, string | undefined]> = [];
beforeEach(() => {
	saved = ENV.map((key) => [key, process.env[key]] as const);
});
afterEach(async () => {
	for (const h of started.splice(0)) await h.shutdown();
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});
after(() => {
	restoreBell();
	for (const sandbox of created) sandbox.cleanup();
});

/** A session in `mode`, with `files` under the sandbox root. Not under the temp dir, so "outside" does not look like temp. */
async function start(mode: string, files: Record<string, string> = {}): Promise<Harness> {
	const sandbox = makeSandbox("/var/tmp");
	created.push(sandbox);
	process.env.HOME = join(sandbox.root, "home");
	mkdirSync(process.env.HOME, { recursive: true });
	for (const [path, content] of Object.entries(files)) {
		const file = join(sandbox.root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	}
	const h = await startPi({ sandbox });
	started.push(h);
	await h.session();
	if (mode !== "default") await h.command("mode", mode);
	return h;
}

/** Whether the call runs with nobody asked. A dialog is answered No. */
async function runs(h: Harness, command: string): Promise<boolean> {
	await h.prompt("go");
	const asked = h.dialogs.length;
	h.answer(/Permission required/, "esc");
	const outcome = await h.tool("bash", { command });
	h.clearAnswers();
	return !outcome.blocked && h.dialogs.length === asked;
}

describe("a `>` or a write word in a command that only reads is text, not a write", () => {
	for (const mode of ["auto", "agentic"]) {
		it(`${mode}: reads of pi's own files run`, async () => {
			const h = await start(mode);
			const s = join(h.sandbox.agentDir, "sessions/p/s.jsonl");
			mkdirSync(dirname(s), { recursive: true });
			writeFileSync(s, "{}\n");
			for (const command of [
				`jq 'select(.a > 1)' ${s}`,
				`awk '$1 > 2' ${s}`,
				`grep -c "=>" ${s}`,
				`grep "the rm command" ${s}`,
				`cat ${s} > out.txt`,
				`ls ${dirname(s)}; cat ${s} || echo "-> none"`,
				`cd ${dirname(s)} && jq 'select(.a > 1)' s.jsonl | head -3`,
				...(noPython === false ? [`python3 -c "import json; d=json.load(open('${s}')); print(len(d) > 0)"`] : []),
			])
				assert.equal(await runs(h, command), true, command);
		});

		it(`${mode}: a write to a protected path is still stopped`, async () => {
			const h = await start(mode);
			mkdirSync(join(h.sandbox.cwd, ".git/hooks"), { recursive: true });
			const t = ".git/hooks/pre-commit";
			for (const command of [
				`echo x > ${t}`,
				`echo x > "${t}"`,
				`echo x | tee "${t}"`,
				"cat a > .git/hooks/$n",
				'cat a > "$X/.git/hooks/pre-commit"',
				`cat a > .git/hook*/pre-commit`,
				`cd .git/hooks && echo x > pre-commit`,
				`cd .git; { cd ..; } > config`,
				`echo x >> ~/.bashrc`,
				`cat a.txt > ~/.pi/agent/settings.json`,
				`echo "$(echo x > ${t})"`,
				`awk '{print > "${t}"}' a`,
				`sed -n 'w ${t}' a`,
				`perl -e 'open(F, "> ${t}")'`,
				`bash -c "echo x > ${t}"`,
				`git -c alias.x='!echo x > ${t}' x`,
				`flock l -c "echo x > ${t}"`,
				`npx -c "echo x > ${t}"`,
				`trap "echo x > ${t}" EXIT`,
				`docker exec c sh -c "echo x > ${t}"`,
				`X="echo x > ${t}"; eval $X`,
				`echo x > ~/.pi/agent/settings.json`,
				...(noPython === false
					? [
							`python3 -c "import os; os.open('${t}', os.O_WRONLY); print(1 > 0)"`,
							`python3 -c "w = open; w('${t}', 'w'); print(1 > 0)"`,
							`python3 -c "open('${t}', 'w').write('x > y')"`,
						]
					: []),
			])
				assert.equal(await runs(h, command), false, command);
		});
	}
});

describe("AGENT-2: only what a line can read is checked for secrets", () => {
	const TREE = { "home/w/tools/.env": "TOKEN=fake\n", "home/w/readme.md": "x\n", "home/w/key.pem": "x\n" };

	it("names, sizes and types are listed next to a secret, also in home", async () => {
		const h = await start("agentic", TREE);
		for (const command of [
			"ls ~/w",
			"ls -laR ~/w",
			"rtk ls ~/w",
			"find ~/w -maxdepth 1 -not -name tools",
			"find ~/w -name '*.md' | sort | head -5",
			"tree ~/w",
			"du -sh ~/w | cut -f 1",
			"ls ~/w | grep 'md$' | wc -l",
			"cd ~/w && pwd && ls",
			"test -d ~/w && realpath ~/w",
			"ls ~",
			"find ~/w -type f > names.txt",
		])
			assert.equal(await runs(h, command), true, command);
		assert.equal((await h.tool("ls", { path: "~/w" })).blocked, false);
		assert.equal((await h.tool("find", { pattern: "*.md", path: "~/w" })).blocked, false);
	});

	it("a named file after a cd is judged by itself", async () => {
		const h = await start("agentic", TREE);
		for (const command of ["cd ~/w && cat readme.md", "cd ~/w && grep -n x readme.md | head -n 3", "cd ~/w && wc -l readme.md && ls"])
			assert.equal(await runs(h, command), true, command);
		for (const command of [
			"cd ~/w && cat key.pem",
			"cd ~/w && cat tools/.env",
			"cd ~/w && cat k*",
			"cd ~/w && cat $F",
			"cd ~/w && grep -r x .",
		])
			assert.equal(await runs(h, command), false, command);
	});

	it("names that become a read are still blocked", async () => {
		const h = await start("agentic", TREE);
		for (const command of [
			"ls ~/w | xargs cat",
			"find ~/w -exec cat {} +",
			"find ~/w -execdir cat {} +",
			"find ~/w -okdir cat {} +",
			"cat $(ls -d ~/w/*)",
			"for f in $(ls ~/w); do cat ~/w/$f; done",
			"find ~/w -type f | while read f; do cat $f; done",
			"mapfile -t a < <(find ~/w); cat ${a[@]}",
			"find ~/w -print0 | sort --files0-from=-",
			"find ~/w -print0 | wc --files0-from=-",
			"find ~/w | tar cf - -T -",
			"find ~/w | cpio -o",
			`ls ~/w | awk '{system("cat ~/w/"$0)}'`,
			"ls ~/w | sed 's#.*#cat ~/w/&#e'",
			"fd . ~/w -x cat",
			"fd . ~/w -Xcat",
			"fd . ~/w --exec-batch cat",
			"rtk test ls ~/w",
			"file -f ~/w/tools/.env",
			"tar cf - ~/w",
			"zip -r out.zip ~/w",
			"find ~/w $X",
		])
			assert.equal(await runs(h, command), false, command);
	});

	it("read-only git is blocked by a secret git tracks, not by one beside it", async () => {
		const h = await start("agentic", { "home/r/.env": "TOKEN=fake\n", "home/r/docs/a.md": "x\n" });
		const repo = join(h.sandbox.root, "home/r");
		const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", repo, ...args]).status, 0, args.join(" "));
		git("init", "-q");
		git("add", "docs/a.md");
		for (const command of ["git -C ~/r log --oneline", "git -C ~/r status", "cd ~/r && git diff --stat"])
			assert.equal(await runs(h, command), true, command);
		for (const command of [
			"git -C ~/r grep --untracked TOKEN",
			"git -C ~/r grep --no-index TOKEN",
			"git -C ~/r diff --no-index docs .",
			"git -C ~/r archive HEAD",
		])
			assert.equal(await runs(h, command), false, command);
	});

	it("a secret git tracks blocks git from any directory of the repository", async () => {
		const h = await start("agentic", { "home/t/.env": "TOKEN=fake\n", "home/t/docs/a.md": "x\n" });
		const repo = join(h.sandbox.root, "home/t");
		for (const args of [
			["init", "-q"],
			["add", "-f", ".env"],
		])
			assert.equal(spawnSync("git", ["-C", repo, ...args]).status, 0);
		for (const command of ["git -C ~/t log -p", "git -C ~/t/docs show"]) assert.equal(await runs(h, command), false, command);
	});
});

describe("a file list that reaches a reader is checked, not refused", () => {
	it("pi's sessions, temp and an allowed directory are searched; a secret in the list still asks", async () => {
		const h = await start("auto", { "home/o/a.txt": "x\n", "home/p/node_modules/m/.env": "TOKEN=fake\n" });
		const agent = h.sandbox.agentDir;
		mkdirSync(join(agent, "sessions/p"), { recursive: true });
		writeFileSync(join(agent, "sessions/p/s.jsonl"), "{}\n");
		writeFileSync(join(agent, "auth.json"), "{}\n");
		const sessions = `find ${agent}/sessions -name '*.jsonl'`;
		assert.equal(await runs(h, `${sessions} | xargs grep x`), true);
		assert.equal(await runs(h, `${sessions} -exec grep x {} +`), true);
		assert.equal(await runs(h, `find ${agent} -type f | xargs cat`), false, "auth.json");
		assert.equal(await runs(h, "find ~/o -type f | xargs cat"), false, "an outside read nobody allowed");
		await h.prompt("go");
		h.answer(/Permission required/, "Yes, allow reads outside the working directory for this session");
		assert.equal((await h.tool("bash", { command: "cat ~/o/a.txt" })).blocked, false);
		assert.equal(await runs(h, "find ~/o -type f | xargs cat"), true);
		assert.equal(await runs(h, "find ~/p -type f | xargs cat"), false, "xargs enters node_modules");
	});
});

describe("a loop after a cd runs nothing there but its body", () => {
	it("a loop of reads runs in agentic; a body or header that runs a command is stopped", async () => {
		const h = await start("agentic", { "home/d/a.json": "{}\n" });
		for (const command of [
			"cd ~/d && for f in *.json; do cat $f; done",
			"cd ~/d && while read l; do echo $l; done < a.json",
			"cd ~/d && if test -f a.json; then cat a.json; fi",
		])
			assert.equal(await runs(h, command), true, command);
		for (const command of [
			"cd ~/d && for f in *.json; do make; done",
			"cd ~/d && for f in $(make list); do echo $f; done",
			"cd ~/d && while make; do echo x; done",
			"cd ~/d && for f in *.json; do ./$f; done",
			"cd ~/d && for f in *.json; do echo $f; done > out.txt",
			"cd ~/d && python3 -m json.tool a.json",
		])
			assert.equal(await runs(h, command), false, command);
	});

	it("the loop's directory is still checked for secrets", async () => {
		const h = await start("agentic", { "home/d/.env": "TOKEN=fake\n" });
		assert.equal(await runs(h, "cd ~/d && for f in $(ls -A); do cat $f; done"), false);
	});
});

describe("ADR 0004: read-only git in a repository that may be read", () => {
	const REPORTED =
		"git -C ~/lib diff --stat HEAD && git -C ~/lib merge-base HEAD HEAD && git -C ~/lib log --oneline -5 && git -C ~/lib ls-files docs | head -20";
	const ALL_READS = "Yes, allow reads outside the working directory for this session";

	async function withRepo(mode: "default" | "auto" | "agentic" | "plan") {
		const h = await start(mode, { "home/lib/docs/a.md": "x\n", "home/lib/README.md": "x\n" });
		assert.equal(spawnSync("git", ["-C", join(h.sandbox.root, "home/lib"), "init", "-q"]).status, 0);
		await h.prompt("go");
		return h;
	}

	for (const mode of ["default", "plan"] as const) {
		it(`${mode}: runs after reads were allowed; writes, config and other tools still ask`, async () => {
			const h = await withRepo(mode);
			assert.equal(await runs(h, REPORTED), false, "nothing allowed yet");
			await h.prompt("go");
			h.answer(/Permission required/, ALL_READS);
			assert.equal((await h.tool("read", { path: "~/lib/README.md" })).blocked, false);
			for (const command of [REPORTED, "cd ~/lib && git log --oneline | head -3", "git -C ~/lib/docs status", "cd ~/lib && cat README.md"])
				assert.equal(await runs(h, command), true, command);
			for (const command of [
				"git -C ~/lib commit -m x",
				"git -C ~/lib -c core.pager=x log",
				"git --git-dir=~/lib/.git log",
				"cd ~/lib && git commit -m x",
				"cd ~/lib && yarn list",
				"cd ~/lib && git log && npm ls",
				"git -C ~/lib show HEAD:.env",
				"git -C ~/lib log --output=x",
			])
				assert.equal(await runs(h, command), false, command);
		});
	}

	it("plan offers the read grant for the repository, and it settles the ask", async () => {
		const h = await withRepo("plan");
		h.answer(/Permission required/, /^Yes, and allow reading from .*\/lib\/ this session$/);
		assert.equal((await h.tool("bash", { command: "git -C ~/lib/docs log --oneline" })).blocked, false);
		assert.equal(await runs(h, REPORTED), true);
	});

	it("a write in the line offers no read grant", async () => {
		const h = await withRepo("plan");
		h.answer(/Permission required/, "esc");
		await h.tool("bash", { command: "git -C ~/lib log && git -C ~/lib commit -m x" });
		const offered = h.dialogs.at(-1)?.options ?? [];
		assert.ok(offered.length > 0);
		assert.ok(!offered.some((o) => /allow read/.test(o)), JSON.stringify(offered));
	});
});

describe("a block says which protected path it is about", () => {
	it("agentic names the path, and leaves other dangers as they are", async () => {
		const h = await start("agentic");
		await h.prompt("go");
		assert.match(
			(await h.tool("bash", { command: "echo x > .git/hooks/pre-commit" })).reason ?? "",
			/May change `[^`]*\.git\/hooks\/pre-commit`/,
		);
		assert.match((await h.tool("bash", { command: "git push" })).reason ?? "", /Flagged as a potentially dangerous command/);
	});
});

describe("SEC-1: git grep over files git does not track", () => {
	for (const mode of ["default", "auto", "agentic", "plan"])
		it(`${mode}: stopped when it would read a .env, and only then`, async () => {
			const h = await start(mode, { "project/.env": "TOKEN=fake\n", "project/src/a.txt": "x\n" });
			assert.equal(spawnSync("git", ["-C", h.sandbox.cwd, "init", "-q"]).status, 0);
			for (const command of [
				"git grep --untracked TOKEN",
				"git grep --untr TOKEN",
				"git grep --no-index TOKEN",
				"git -C src/.. grep --untracked -n TOKEN -- .",
				"rtk git grep --untracked TOKEN",
				"git grep --untracked TOKEN -- $DIR",
			])
				assert.equal(await runs(h, command), false, command);
			for (const command of ["git grep TOKEN", "git grep --untracked x src", "git grep -n -- --untracked"])
				assert.equal(await runs(h, command), true, command);
			writeFileSync(join(h.sandbox.cwd, ".gitignore"), ".env\n");
			assert.equal(await runs(h, "git grep --untracked TOKEN"), true, "an ignored file is not read");
			assert.equal(await runs(h, "git grep --no-index TOKEN"), false, "it is with --no-index");
			assert.equal(await runs(h, "git grep --untracked --no-exclude-standard TOKEN"), false, "and when asked for");
		});
});
