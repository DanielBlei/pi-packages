/**
 * What a command writes, and what covers a write.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadOnlyCommand, readOnlyBlockers } from "../../extensions/bash/verdict.ts";
import { isCoveredByPrefixes, deriveCommandPrefixes, scopeSuffix, patternLadder } from "../../extensions/bash/prefix-grants.ts";
import { commandEffects } from "../../extensions/bash/segment.ts";
import { outsideCwdBashWrites, isDangerousCommand, newTempEntries } from "../../extensions/bash/write-judge.ts";
import type { PathContext } from "../../extensions/bash/scan.ts";
import { outsideDestructiveTargets } from "../../extensions/bash/places.ts";
import { outsideCwdReadPaths } from "../../extensions/bash/outside-reads.ts";
import { mkdtempSync, realpathSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import { CWD, AGENT_DIR, CTX, decideIn, MUST_REJECT } from "../mocks/command-context.ts";

test("rejects commands that can write, execute, or hang", () => {
	for (const command of MUST_REJECT) {
		assert.equal(isReadOnlyCommand(command, CWD), false, `should reject: ${JSON.stringify(command.slice(0, 80))}`);
	}
});

test("remembered prefixes do not cover write- or exec-capable flags", () => {
	const git = [["git", "log"]];
	assert.equal(isCoveredByPrefixes("git log --oneline", git, CWD), true);
	assert.equal(isCoveredByPrefixes("git log --output=/tmp/x", git, CWD), false);
	assert.equal(isCoveredByPrefixes("git log --output /tmp/x", git, CWD), false);
	assert.equal(isCoveredByPrefixes("rtk git log --output=/tmp/x", [["rtk", "git", "log"]], CWD), false);
	// --output / sort -o / tree -o are writes: covered only when the target stays in the project
	assert.equal(isCoveredByPrefixes("git log --output=/tmp/x", git, CWD), false);
	assert.equal(isCoveredByPrefixes("git log --output=out.txt", git, CWD), true);
	assert.equal(isCoveredByPrefixes("git log --output=.git/config", git, CWD), false);
	assert.equal(isCoveredByPrefixes("sort -o out in", [["sort"]], CWD), true);
	assert.equal(isCoveredByPrefixes("sort -o /tmp/out in", [["sort"]], CWD), false);
	assert.equal(isCoveredByPrefixes("sort --compress-program=sh in", [["sort"]], CWD), false);
	assert.equal(isCoveredByPrefixes("tree -o out", [["tree"]], CWD), true);
	assert.equal(isCoveredByPrefixes("tree -R", [["tree"]], CWD), false);
	assert.equal(isCoveredByPrefixes("find . -delete", [["find"]], CWD), false);
	assert.equal(isCoveredByPrefixes("find . -exec rm {} ;", [["find"]], CWD), false);
	assert.equal(isCoveredByPrefixes("rg --pre ./x foo", [["rg"]], CWD), false);
	assert.equal(isCoveredByPrefixes("git -c core.fsmonitor=x status", [["git"]], CWD), false);
	assert.equal(isCoveredByPrefixes("git status > out.txt", [["git", "status"]], CWD), false);
	// normal non-read-only commands stay coverable
	assert.equal(isCoveredByPrefixes("npm test", [["npm", "test"]], CWD), true);
	assert.equal(isCoveredByPrefixes("npm test --silent", [["npm", "test"]], CWD), true);
	assert.equal(isCoveredByPrefixes("git commit -m x", [["git", "commit"]], CWD), true);
	assert.equal(isCoveredByPrefixes("rtk git commit -m x", [["rtk", "git", "commit"]], CWD), true);
	assert.equal(
		isCoveredByPrefixes(
			"git add . && git commit -m x",
			[
				["git", "add"],
				["git", "commit"],
			],
			CWD,
		),
		true,
	);
	// the Why line no longer lists a covered segment, but still lists the write flag
	assert.deepEqual(readOnlyBlockers("git log --output=/tmp/x", CWD, 3, git), [
		"`git --output` writes outside the working directory: `/tmp/x`",
	]);
	assert.deepEqual(readOnlyBlockers("git log --output=x", CWD, 3, git), []);
	assert.deepEqual(readOnlyBlockers("git log --output=x", CWD), ["`git --output` writes `x`"]);
});

// ---------------------------------------------------------------------------
// Effects and project-scoped writes
// ---------------------------------------------------------------------------

test("effects: exec, write and plain blockers", () => {
	const cases: Array<[command: string, effect: "read-only" | "plain" | "write" | "exec"]> = [
		["ls", "read-only"],
		["sed -n 1p f", "read-only"],
		["npm test", "plain"],
		["git commit -m x", "plain"],
		["awk 1 f", "read-only"],
		["awk 'BEGIN{system(1)}' f", "exec"],
		// exec: runs a program or can't be known
		["sed '1e id' f", "exec"],
		["sed 's/a/b/e' f", "exec"],
		["sed -f s.sed f", "exec"],
		["sed 's/a' f", "exec"],
		["sed -i s/a/b/ *.md", "exec"],
		["git -c core.pager=x log", "exec"],
		["git --config-env=a=B log", "exec"],
		["git --exec-path=/x log", "exec"],
		["git -C /tmp log", "exec"],
		["git grep -O vim x", "exec"],
		["find . -exec rm {} ;", "exec"],
		["find . -delete", "exec"],
		["fd -x rm", "exec"],
		["rg --pre ./x foo", "exec"],
		["tar xf a --to-command=sh", "exec"],
		["rsync -e sh a b", "exec"],
		["hostname newname", "exec"],
		["sort --compress-program=sh f", "exec"],
		["uniq *", "exec"],
		["sort *", "exec"],
		["tail -f x", "exec"],
		// write: named files
		["sed -i s/a/b/ f", "write"],
		["sed -n 'w out' f", "write"],
		["sort -o out f", "write"],
		["sort --output=out f", "write"],
		["tree -o out", "write"],
		["uniq in out", "write"],
		["git log --output=out", "write"],
		["git diff --output out", "write"],
		["cp a b", "write"],
		["mv a b", "write"],
		["ln -s a b", "write"],
		["install -m 644 a b", "write"],
		["mkdir -p a", "write"],
		["touch a", "write"],
		["truncate -s 0 a", "write"],
		["cp $A $B", "write"],
	];
	for (const [command, effect] of cases) {
		assert.deepEqual(commandEffects(command, CWD), [effect], command);
	}
	assert.deepEqual(commandEffects("echo x | tee a", CWD), ["read-only", "write"]);
	assert.equal(commandEffects("echo $(x)", CWD), undefined);
});

test("write targets: how FILE_WRITERS flags are parsed", () => {
	const covered = (command: string, rule = (command.split("|").pop() ?? "").trim().split(" ")[0]) =>
		isCoveredByPrefixes(command, [[rule]], CWD);
	for (const command of [
		"cp a b",
		"cp -r src dst",
		"cp -a --preserve=all a b",
		"cp --suffix=x a b",
		"cp -S .bak a b",
		"cp -t dir a b",
		"cp --target-directory=dir a b",
		"cp -T a b",
		"cp -- -a b",
		"mv -f a b",
		"ln -sf a b",
		"install -m 644 a b",
		"install -Dm755 a b",
		"install -d -m 755 dir",
		"install -t dir a",
		"mkdir -p build/x",
		"mkdir -m 755 d",
		"touch -d 2020-01-01 f",
		"touch -r ref f",
		"truncate -s 0 f",
		"truncate --size=0 f",
		"echo x | tee out.txt",
		"echo x | tee -a out.txt",
		"echo x | tee -a a b",
		"sort -o out f",
		"sort -ro out f",
		"sort -oout f",
		"sort -k2 -o out f",
		"sort --output out f",
		"sort -t, -o out f",
		"tree -o out",
		"uniq in out",
		"uniq -f 1 in out",
	]) {
		assert.equal(covered(command), true, command);
	}
	for (const command of [
		// unknown flag: it might take a value
		"cp --bogus a b",
		"cp -Q a b",
		"cp --target-directory",
		"install -s a b",
		"install --strip-program=x a b",
		"mkdir --bogus a",
		"tee --bogus a",
		"truncate -x 0 f",
		"tree -ofile",
		"sort -o",
		// no operands
		"cp",
		"mkdir -p",
		"echo x | tee",
		"touch -d 2020",
		// a flag value must not hide a target
		"install -m 644 /etc/x",
		"cp -t /etc a",
		"cp -t/etc a",
		"cp --target-directory=/etc a",
		"mkdir -p a /tmp/b",
		// uniq with a value-taking option and two operands still names `out`
		"uniq -f 1 in /etc/out",
		"uniq -w5 in /etc/out",
	]) {
		assert.equal(covered(command), false, command);
	}
	// the Why names the failing target
	const why = (command: string) => readOnlyBlockers(command, CWD).join("; ");
	assert.equal(why("cp x /etc/x"), "`cp` writes outside the working directory: `/etc/x`");
	assert.equal(why("echo x | tee $OUT"), "`tee` target `$OUT` can't be checked");
	assert.equal(why("cp a .git/config"), "`cp` writes a protected path: `.git/config`");
	assert.equal(why("sed -i s/a/b/ .env"), "`sed -i` writes a secret file: `.env`");
	assert.equal(why("sed -i s/a/b/ README.md"), "`sed -i` edits `README.md`");
	assert.equal(why("cp a b"), "`cp` isn't on the read-only list");
	assert.equal(why("cp --bogus a b"), "`cp` isn't on the read-only list");
});

test("write coverage: rules cover writes only when every target stays in the project", () => {
	const cases: Array<[command: string, rule: string, covered: boolean]> = [
		["sed -i 's/a/b/' README.md", "sed", true],
		["cp a b", "cp", true],
		["mkdir -p build/x", "mkdir", true],
		["echo x | tee out.txt", "tee", true],
		["sort -o out f", "sort", true],
		["touch src/a.ts", "touch", true],
		["sed -i 's/a/b/' /etc/hosts", "sed", false],
		["sed -i 's/a/b/' .git/config", "sed", false], // protected
		["sed -i 's/a/b/' .env", "sed", false], // secret
		["sed -i 's/a/b/' .npmrc", "sed", false], // protected file
		["cp x ~/foo", "cp", false],
		["cp ~/foo x", "cp", false], // sources count too
		["cp /etc/shadow ./x", "cp", false],
		["mv ../x .", "mv", false],
		["mv a ../b", "mv", false],
		["cp a ~root/b", "cp", false],
		["echo x | tee $OUT", "tee", false],
		['echo x | tee "$OUT"', "tee", false],
		["echo x | tee out*", "tee", false],
		["echo x | tee {a,b}", "tee", false],
		['mkdir "$D"', "mkdir", false],
		["mkdir -p $D/x", "mkdir", false],
		["cp -t /tmp x", "cp", false],
		["cp a b/../../c", "cp", false],
		["cp a src/../b", "cp", false], // `..` is never judged
		["sed '1e id' f", "sed", false], // exec
		["sed 's/a/b/e' f", "sed", false],
		["tar --to-command=sh -xf a.tar", "tar", false],
		["cp a b && cp a /tmp/c", "cp", false],
		["cp a .env", "cp", false],
		["cp a .git/hooks/pre-commit", "cp", false],
		["echo x | tee .mcp.json", "tee", false],
		// a rule for another command never covers it
		["cp a b", "mv", false],
		// removals stay uncovered
		["rm a", "rm", false],
	];
	for (const [command, rule, covered] of cases) {
		assert.equal(isCoveredByPrefixes(command, [[rule]], CWD), covered, `${rule} / ${command}`);
		// exact rules judge the targets too
		const exact = command.split(" ");
		if (rule === exact[0] && !/['"$*{|&]/.test(command))
			assert.equal(isCoveredByPrefixes(command, [], CWD, [exact]), covered, `exact: ${command}`);
	}
});

test("write coverage follows cd and resolves symlinks", () => {
	const root = mkdtempSync(join(tmpdir(), "pdf-targets-"));
	const outside = join(realpathSync(root), "..", `${root.split("/").pop()}-outside`);
	try {
		const cwd = realpathSync(root);
		mkdirSync(join(cwd, "sub"));
		mkdirSync(outside);
		symlinkSync(outside, join(cwd, "link"));
		symlinkSync(join(cwd, ".git"), join(cwd, "gitlink"));
		mkdirSync(join(cwd, ".git"));
		writeFileSync(join(cwd, "ok.txt"), "");
		const covers = (command: string, rule: string) => isCoveredByPrefixes(command, [[rule], ["cd"]], cwd);
		assert.equal(covers("cp a ok.txt", "cp"), true);
		assert.equal(covers("cp a sub/new.txt", "cp"), true);
		// a symlink in the cwd pointing outside is outside
		assert.equal(covers("cp a link/x", "cp"), false);
		assert.equal(covers("cp a link", "cp"), false);
		assert.equal(covers("sed -i s/a/b/ link/x", "sed"), false);
		assert.equal(covers("echo x | tee link/y", "tee"), false);
		// and a symlink onto a protected dir is protected
		assert.equal(covers("cp a gitlink/config", "cp"), false);
		// cd changes where a relative target points
		assert.equal(covers("cd sub && cp a b", "cp"), true);
		assert.equal(covers(`cd ${outside} && cp a b`, "cp"), false);
		assert.equal(covers(`cd ${outside} && cp a ${cwd}/b`, "cp"), false);
		assert.equal(covers('cd "$X" && cp a b', "cp"), false);
		assert.equal(covers('cd "$X" && cp a /nowhere', "cp"), false);
		// auto's matcher sees the same literal outside targets, not unresolvable ones
		assert.deepEqual(outsideCwdBashWrites(`cp a ${outside}/b`, { cwd }), [`${outside}/b`]);
		assert.deepEqual(outsideCwdBashWrites("cp a link/b", { cwd }), ["link/b"]); // a symlink out is outside
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true }); // a sibling of root, not inside it
	}
});

test("write prefixes: offered only when this call's targets stay inside", () => {
	assert.deepEqual(deriveCommandPrefixes("sed -i 's/a/b/' README.md", CTX), [["sed"]]);
	assert.equal(scopeSuffix("sed -i 's/a/b/' README.md", CTX), " (inside the project only)");
	assert.equal(deriveCommandPrefixes("sed -i 's/a/b/' /etc/hosts", CTX), undefined);
	assert.equal(deriveCommandPrefixes("cp x ~/foo", CTX), undefined);
	assert.equal(deriveCommandPrefixes("cp /etc/shadow x", CTX), undefined);
	assert.deepEqual(deriveCommandPrefixes("cp a b", CTX), [["cp"]]);
	assert.deepEqual(deriveCommandPrefixes("mkdir -p build/x", CTX), [["mkdir"]]);
	assert.deepEqual(deriveCommandPrefixes("echo x | tee out.txt", CTX), [["tee"]]);
	assert.deepEqual(deriveCommandPrefixes("sort -o out f", CTX), [["sort"]]);
	assert.equal(deriveCommandPrefixes("echo x | tee $OUT", CTX), undefined);
	assert.equal(deriveCommandPrefixes("sed '1e id' f", CTX), undefined);
	assert.equal(deriveCommandPrefixes("tar xf a --to-command=sh", CTX), undefined);
	assert.equal(deriveCommandPrefixes("npm test && cp x /tmp/y", CTX), undefined);
	// every derived prefix covers the command it came from
	for (const command of ["cp a b", "mkdir -p build/x", "echo x | tee out.txt", "sort -o out f", "sed -i s/a/b/ README.md"]) {
		const prefixes = deriveCommandPrefixes(command, CTX);
		assert.ok(prefixes !== undefined && isCoveredByPrefixes(command, prefixes, CWD), command);
	}
	// ladder: labelled, and undefined when a target fails
	assert.deepEqual(
		patternLadder("cp a b", CTX)?.map((c) => c.label),
		["`cp a b` (exactly) (inside the project only)", "`cp *` (inside the project only)"],
	);
	assert.equal(patternLadder("cp x ~/foo", CTX), undefined);
	assert.equal(patternLadder("tee $OUT", CTX), undefined);
	// a plain command has no suffix
	assert.deepEqual(
		patternLadder("npm test", CTX)
			?.map((c) => c.label)
			.slice(0, 2),
		["`npm test` (exactly)", "`npm test *`"],
	);
});

test("outsideCwdBashWrites: literal outside targets only", () => {
	const outside = (command: string) => outsideCwdBashWrites(command, CTX);
	assert.deepEqual(outside("cp x ~/foo"), ["~/foo"]);
	assert.deepEqual(outside("sed -i 's/a/b/' /etc/hosts"), ["/etc/hosts"]);
	assert.deepEqual(outside("mv a ../b"), ["../b"]);
	assert.deepEqual(outside("echo x | tee /tmp/x"), ["/tmp/x"]);
	assert.deepEqual(outside("sort -o /tmp/out f"), ["/tmp/out"]);
	assert.deepEqual(outside("cp a b"), []);
	assert.deepEqual(outside("sed -i 's/a/b/' README.md"), []);
	assert.deepEqual(outside("tee $OUT"), []);
	assert.deepEqual(outside("cp a $HOME/x"), []);
	assert.deepEqual(outside("cp a *.txt"), []);
	assert.deepEqual(outside("echo x | tee /dev/null"), []);
	assert.deepEqual(outside("echo x > /tmp/f"), ["/tmp/f"]); // a literal redirect target outside the project is judged too
	assert.deepEqual(outside("sed '1e id' /etc/hosts"), []); // exec keeps auto's behaviour
	assert.deepEqual(outside("rm /tmp/x"), []);
	assert.deepEqual(outside("cp a $(echo b)"), []);
});

// ---------------------------------------------------------------------------
// Output writers (tar, curl, wget, zip, unzip, rsync)
// ---------------------------------------------------------------------------

test("output writers: effects follow the options that name a target", () => {
	const effect = (command: string) => commandEffects(command, CWD)?.[0];
	// nothing written: plain, a rule covers it anywhere
	for (const c of [
		"curl -sSL https://x",
		"curl -H 'A: b' -d x https://x",
		"tar -tf a.tgz",
		"unzip -l a.zip",
		"rsync -av src/",
		"rtk curl https://x",
	])
		assert.equal(effect(c), "plain", c);
	// writes: coverable only inside the project
	for (const c of [
		"tar -czf out.tgz src",
		"tar czf out.tgz src",
		"tar -xf a.tgz",
		"curl -o out.json https://x",
		"curl -O https://x/a",
		"wget https://x",
		"wget -O out https://x",
		"zip -r a.zip src",
		"unzip a.zip",
		"rsync -av src/ dest/",
		"rtk curl -o out https://x",
	]) {
		assert.equal(effect(c), "write", c);
	}
	// program flags stay exec
	for (const c of ["tar --to-command=x -xf a", "rsync -e ssh a b", "zip -T a.zip x"]) assert.equal(effect(c), "exec", c);
});

test("output writers: outside, remote and unknown targets are not covered, and auto asks for the literal ones", () => {
	const ctx: PathContext = { cwd: CWD };
	for (const c of [
		"tar czf ../out.tgz src",
		"tar -xf a.tgz -C /tmp/x",
		"curl -o ~/f https://x",
		"curl --output-dir /tmp -O https://x",
		"wget -P /tmp https://x",
		"wget -O ../f https://x",
		"zip ../a.zip src",
		"unzip -d ../o a.zip",
		"rsync -a src/ host:/p",
		"rsync -a src/ ../d",
	]) {
		assert.ok(outsideCwdBashWrites(c, ctx).length > 0, c);
		assert.equal(deriveCommandPrefixes(c, ctx), undefined, `${c} can't be remembered`);
		assert.equal(isCoveredByPrefixes(c, [[c.split(" ")[0]]], CWD), false, `${c} is not covered`);
	}
	for (const c of [
		"tar czf out.tgz src",
		"curl -o out https://x",
		"wget -O out https://x",
		"zip a.zip src",
		"unzip -d o a.zip",
		"rsync -a src/ dest/",
	]) {
		assert.deepEqual(outsideCwdBashWrites(c, ctx), [], c);
		assert.equal(isCoveredByPrefixes(c, [[c.split(" ")[0]]], CWD), true, `${c} is covered`);
		assert.match(scopeSuffix(c, ctx), /inside the project only/);
	}
	// unresolvable and unknown targets: not covered; auto leaves them to the accident guard
	for (const c of [
		"curl -o $OUT https://x",
		"tar -cf $OUT src",
		"wget -O $OUT https://x",
		"curl -K cfg https://x",
		"tar --remove-files -cf a.tar b",
		"tar -cf",
		"rsync --remove-source-files a b",
	]) {
		assert.equal(isCoveredByPrefixes(c, [[c.split(" ")[0]]], CWD), false, c);
		assert.deepEqual(outsideCwdBashWrites(c, ctx), [], c);
	}
	assert.equal(scopeSuffix("curl https://x", ctx), "");
});

// ---------------------------------------------------------------------------
// Auto mode: destructive commands outside the project
// ---------------------------------------------------------------------------

test("outsideDestructiveTargets: outside, protected and unresolvable targets, never the project", () => {
	const ctx: PathContext = { cwd: CWD };
	const hits = (c: string) => outsideDestructiveTargets(c, ctx).length > 0;
	for (const c of [
		"rm ~/x",
		"rm ../x",
		"rm /tmp/x/*",
		"rm $X",
		"rm -- ../x",
		"rmdir ../d",
		"unlink ~/f",
		"shred ../f",
		"rm .git/config",
		"find /tmp/x -delete",
		"find ../x -exec rm {} \\;",
		"truncate -s0 ../x",
		"truncate -s0 $F",
		"mv ../x .",
		"mv $S dest",
		"mv -n ~/a b",
		"git -C ../other checkout -- .",
		"git -C ../other restore f",
		"git -C /tmp/r clean -fd",
		"git -C ../o reset --hard",
		"git -C ../o stash drop",
		"cd /tmp && rm x",
		"cd ../o && git checkout x",
		"cd $D && rm x",
		"sh -c 'rm ../x'",
		"rtk git -C ../o checkout .",
	]) {
		assert.ok(hits(c), c);
	}
	for (const c of [
		"rm -rf src",
		"rm -rf build/cache",
		"rm *.o",
		"rm src/*.tmp",
		"rmdir src/empty",
		"find . -name '*.log' -delete",
		"truncate -s0 f",
		"mv a b",
		"mv a $D",
		"mv -t dest a b",
		"git checkout -- src",
		"git -C sub reset --hard",
		"git clean -fd",
		"git stash drop",
		"cd src && rm x",
		"git status",
		"rm",
		"ls ../x",
		"cp x ../y",
	]) {
		assert.ok(!hits(c), c);
	}
});

// ---------------------------------------------------------------------------
// git config that makes git run code
// ---------------------------------------------------------------------------

test("git config writes of code-running keys are dangerous; reads and other keys are not", () => {
	for (const c of [
		"git config core.hooksPath x",
		"git config core.hookspath .githooks",
		"git config core.fsmonitor x",
		"git config core.sshCommand 'ssh -o x'",
		"git config core.pager x",
		"git config core.editor x",
		"git config core.askPass x",
		"git config alias.st '!sh x'",
		"git config diff.external x",
		"git config diff.foo.textconv x",
		"git config filter.lfs.smudge x",
		"git config credential.helper x",
		"git config credential.https://h.helper x",
		"git config include.path ../x",
		"git config includeIf.gitdir:~/.path x",
		"git config uploadpack.packObjectsHook x",
		"git config receive.denyCurrentBranch x",
		"git config --add core.hooksPath x",
		"git config --replace-all core.hooksPath x",
		"git config set core.hooksPath x",
		"git config --local core.hooksPath x",
		"git config --worktree core.fsmonitor x",
		"git config --file .git/config core.hooksPath x",
		"rtk git config core.hooksPath x",
		"git -C . config core.hooksPath x",
		"git config $KEY v",
		"git config --global user.name x",
	]) {
		assert.equal(isDangerousCommand(c, CTX), true, c);
	}
	for (const c of [
		"git config user.name x",
		"git config core.autocrlf true",
		"git config --get core.hooksPath",
		"git config core.hooksPath",
		"git config --list",
		"git config get core.hooksPath",
		"git config --unset core.hooksPath",
		"git config --local user.email a@b",
		"git config diff.algorithm patience",
	]) {
		assert.equal(isDangerousCommand(c, CTX), false, c);
	}
	// dangerous commands are never offered for remembering
	assert.equal(deriveCommandPrefixes("git config core.hooksPath x", CTX), undefined);
});

test("a redirect to a literal path outside the project is an outside write in auto, like tee or cp", () => {
	assert.equal(decideIn(CWD, "auto", "echo hi > ~/notes.txt"), "ask");
	assert.equal(decideIn(CWD, "auto", "printf x >> /etc/hostname"), "ask");
	assert.equal(decideIn(CWD, "auto", "echo hi | tee ~/notes.txt"), "ask", "the tee form");
	// guards: inside the project, /dev/null, a fd duplication, an unresolvable target
	for (const command of ["echo hi > out.txt", "cmd 2>/dev/null", "cmd >&2", "echo hi > $OUT"]) {
		assert.equal(decideIn(CWD, "auto", command), "allow", command);
	}
	// a redirect into the scratch dir is not outside
	const base = mkdtempSync(join(process.cwd(), ".utils-scratch-"));
	try {
		const scratch = join(base, "scratch");
		mkdirSync(scratch);
		assert.deepEqual(outsideCwdBashWrites(`echo hi > ${scratch}/x.txt`, { cwd: CWD, scratchDir: scratch }), []);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("~+ and ~<current user> write targets are expanded: outside the project asks in auto, inside does not", () => {
	assert.equal(decideIn(CWD, "auto", "cp a ~+/../x"), "ask");
	assert.equal(decideIn(CWD, "auto", "touch ~+/../x"), "ask");
	assert.equal(decideIn(CWD, "auto", `cp a ~${userInfo().username}/x`), "ask");
	assert.equal(decideIn(CWD, "auto", "cp a ~/x"), "ask");
	assert.equal(decideIn(CWD, "auto", "cp a ~+/x"), "allow", "guard: inside the project");
});

test("a write outside the project is judged in auto when the line holds a substitution or a heredoc", () => {
	for (const command of [
		"cat <<EOF > /etc/x\nhello\nEOF",
		"cat > ~/x <<EOF\nhi\nEOF",
		"cat <<< hi > /etc/x",
		"echo $(date) > /etc/x",
		"echo $(date) | tee /etc/x",
		"cp a /etc/y; echo $(date)",
		"tee /etc/x <<< hi",
	]) {
		assert.equal(decideIn(CWD, "auto", command), "ask", command);
	}
	// guards: inside the project, the same shapes allow in auto
	assert.equal(decideIn(CWD, "auto", "echo $(date) > out.txt"), "allow");
	assert.equal(decideIn(CWD, "auto", "cat <<EOF > out.txt\nhi\nEOF"), "allow");
});

test("a literal input redirect is not a write: sort < /tmp/in.txt is allowed in auto (0.1.0: allow)", () => {
	assert.equal(decideIn(CWD, "auto", "sort < /tmp/in.txt"), "allow");
	assert.equal(decideIn(CWD, "auto", "sort < /tmp/in.txt > out.txt"), "allow");
});

test("a command a launcher runs is judged for its writes: env, ionice, busybox cp outside ask in auto like nice cp", () => {
	for (const command of ["nice cp a /etc/x", "env cp a /etc/x", "ionice cp a /etc/x", "busybox cp a /etc/x"]) {
		assert.equal(decideIn(CWD, "auto", command), "ask", command);
	}
	assert.equal(decideIn(CWD, "auto", "env cp a x"), "allow", "guard: inside the project");
});

// the second file operand of `xxd`, `less -o` and `iconv -o` are writes (ADR 0003)
const OUTPUT_FORMS: ReadonlyArray<(out: string) => string> = [
	...[
		"",
		"-r ",
		"-r -p ",
		"-r -s 16 ",
		"-l16 ",
		"-l 16 -s 0x10 -c 8 -g 1 ",
		"-s -0x10 ",
		"-len 16 -seek 4 ",
		"-cols 8 --len 4 ",
		"-o 4 -n name -i ",
		"-R never ",
		"-ps -- ",
	].map((flags) => (out: string) => `xxd ${flags}a.bin ${out}`),
	(out) => `xxd a.bin ${out} > /dev/null`,
	(out) => `xxd a.bin ${out} 2>&1 | head -1`,
	(out) => `less -o ${out} a.txt`,
	(out) => `less -O${out} a.txt`,
	(out) => `less -NXo${out} a.txt`,
	(out) => `less -x4 -o ${out}`,
	(out) => `less -x4o${out} a.txt`,
	(out) => `less --log-file=${out}`,
	(out) => `less --LOG-FILE ${out}`,
	(out) => `iconv -f utf-8 -t ascii -o ${out} a.txt`,
	(out) => `iconv -t ascii -co${out} a.txt`,
	(out) => `iconv a.txt --output=${out}`,
	(out) => `iconv --out ${out} a.txt`,
];

test("the output file of xxd, less and iconv is a write, like the same cp", () => {
	for (const form of OUTPUT_FORMS) {
		assert.deepEqual(outsideCwdBashWrites(form("/etc/example"), CTX), ["/etc/example"], form("/etc/example"));
		assert.equal(isDangerousCommand(form(".git/hooks/pre-commit"), CTX), true, form(".git/hooks/pre-commit"));
		assert.equal(isReadOnlyCommand(form("out.txt"), CWD), false, form("out.txt"));
	}
});

test("a flag value or the only operand of xxd, less and iconv is not an output file", () => {
	for (const command of [
		...[
			"xxd",
			"xxd -s 0x10 -l 32",
			"xxd -l16 -c8",
			"xxd -cols 8 -groupsize 1",
			"xxd -offset 4",
			"xxd -n name -i",
			"xxd -name name -i",
			"xxd -r -s 4",
			"xxd -seek 4 -r -p",
			"xxd -R never",
			"xxd -skip 2",
			"xxd -capitalize -i",
		].map((flags) => `${flags} /etc/example`),
		"xxd /etc/example -",
		"xxd -l 4 /etc/example | head",
		"less /etc/example",
		"less -N -p o /etc/example",
		"less -x4 -j.5 /etc/example",
		"less -- -o /etc/example",
		"iconv -f utf-8 -t ascii /etc/example",
		"iconv -t ascii -o - /etc/example",
	]) {
		assert.deepEqual(outsideCwdBashWrites(command, CTX), [], command);
		assert.equal(isDangerousCommand(command.replaceAll("/etc/example", ".git/config"), CTX), false, command);
	}
});

test("bash writes: a redirect is judged in the directory of its own command, where the shell opens it", () => {
	// `/etc` exists everywhere these run; nothing is executed
	const writes = (command: string) => outsideCwdBashWrites(command, CTX);
	assert.deepEqual(writes("grep x f > o; cd /etc && ls"), []);
	assert.deepEqual(writes("echo > o; cd /etc"), []);
	assert.deepEqual(writes("env -C /etc echo x > o"), []);
	assert.deepEqual(writes("cd /etc && ls; echo x"), []);
	for (const command of [
		"cd /etc && echo > o",
		"cd /etc; echo > o",
		"cd /etc && ls > o",
		"cd /etc && env -C /tmp true > o",
		"cd /etc && true || echo > o",
		"echo > a; cd /etc && echo > o",
		// not simple enough to pair: every directory of the line counts
		"for i in 1 2; do echo > o; cd /etc; done",
		"cd /etc; { cd /home/user/project; } > o",
		"cd /etc; if true; then cd /home/user/project; fi > o",
		"f() { echo > o; }; cd /etc; f",
		"pushd /etc; ls; pushd /tmp; popd; echo > o",
		'cd /etc; ls; cd "$X"; echo > o',
		'cd "$(echo /etc)" && echo > o',
	]) {
		assert.ok(writes(command).includes("o"), command);
	}
});

test("bash writes: the target of an input redirect is not a write", () => {
	const writes = (command: string) => outsideCwdBashWrites(command, CTX);
	for (const command of [
		"tee out < /etc/hostname",
		"tee out </etc/hostname",
		"tee out 0< /etc/hostname",
		'tee out < "/etc/hostname"',
		"tee out < /etc/hostname | cat",
		"echo $(tee out < /etc/hostname)",
	]) {
		assert.deepEqual(writes(command), [], command);
		assert.ok(outsideCwdReadPaths(command, CTX).includes("/etc/hostname"), command);
	}
	// read-write, quoted, here-string and real operands still count
	for (const command of [
		"tee out <> /etc/hostname",
		"tee '<' /etc/hostname",
		"tee \\< /etc/hostname",
		"tee /etc/hostname < out",
		"tee < out /etc/hostname",
		"cat <<< x | tee /etc/hostname",
		"# don't\ntee '<' /etc/hostname",
		"tee out < in /etc/hostname",
	]) {
		assert.ok(writes(command).includes("/etc/hostname"), command);
	}
});

test("newTempEntries: a relative redirect is recorded where it opens, after a `cd`", () => {
	const name = `pk-case-redirect-${process.pid}`;
	const ctx: PathContext = { cwd: CWD, tempEntries: [] };
	for (const command of [
		`ls && cd ${tmpdir()} && echo a > ${name}`,
		`echo a; cd ${tmpdir()}; echo b > ${name}`,
		`ls > o && cd ${tmpdir()} && echo a >> ${name} 2>&1`,
	]) {
		assert.deepEqual(newTempEntries(command, undefined, ctx), [name], command);
	}
	// opened in the project, before the `cd`
	assert.deepEqual(newTempEntries(`echo a > ${name} && cd ${tmpdir()}`, undefined, ctx), []);
});

test("newTempEntries: a `mktemp` template names no entry", () => {
	const ctx: PathContext = { cwd: CWD, tempEntries: [] };
	for (const command of [`mktemp ${tmpdir()}/pk-case.XXXXXX`, `mktemp -d -p ${tmpdir()}`, `mktemp -p ${tmpdir()} pk-case.XXXX`]) {
		assert.deepEqual(newTempEntries(command, undefined, ctx), [], command);
	}
});

test("a remembered `mktemp` still covers a fresh entry directly in temp", () => {
	const judged = (command: string) =>
		evaluate(
			MODES.default.permissions,
			GLOBAL_RULES,
			{ toolName: "bash", input: { command } },
			{ cwd: CWD, agentDir: AGENT_DIR, remembered: [["mktemp"]] },
		).action;
	for (const command of [
		"mktemp -d -p /tmp",
		"mktemp -p /tmp pk.XXXX",
		"mktemp --tmpdir=/tmp",
		`mktemp -p ${tmpdir()}`,
		"mktemp /tmp/pk.XXXXXX",
		'mktemp -p "$TMPDIR"',
	])
		assert.equal(judged(command), "allow", command);
	for (const command of ["mktemp -p /etc", "mktemp -p /tmp ../etc/x.XXXX", "mktemp /etc/XXXXXX"])
		assert.equal(judged(command), "ask", command);
});
