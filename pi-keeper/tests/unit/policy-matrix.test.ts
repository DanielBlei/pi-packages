/**
 * Verdicts of one command in every mode under every kind of grant, judged by `evaluate` over a synthetic tree.
 * `want` (with `with` per grant) holds the rules' answer; where the code does not meet it yet, `bug` holds
 * today's (POLICY_STRICT=1 shows those red). A verdict string is "default auto plan".
 * Commands are only analyzed, never run.
 * Run: node --test tests/unit/policy-matrix.test.ts
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_RULES, MODES } from "../../extensions/modes/table.ts";
import type { ChildMode } from "../../extensions/modes/prompts.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import type { EvalContext } from "../../extensions/rules/types.ts";

const STRICT = process.env.POLICY_STRICT === "1";
const MODE_NAMES: ChildMode[] = ["default", "auto", "plan"];

// A tree of its own, outside what counts as temp: TMPDIR is one directory in it, HOME another.
// `work/repo` is the repository (cwd), so `..` from the cwd does not reach `home`.
const base = realpathSync(mkdtempSync(join(tmpdir(), "pk-matrix-")));
const repo = join(base, "work", "repo");
const paths = { tmp: join(base, "tmp"), home: join(base, "home"), data: join(base, "data"), pkg: join(repo, "pkg") };
const agentDir = join(paths.home, ".pi", "agent");
for (const dir of [paths.tmp, agentDir, paths.data, paths.pkg, join(repo, ".git", "hooks"), join(paths.pkg, "sub")])
	mkdirSync(dir, { recursive: true });
for (const file of [
	join(paths.home, ".netrc"),
	join(agentDir, "auth.json"),
	join(paths.tmp, "x"),
	join(paths.data, "x"),
	join(repo, "README.md"),
])
	writeFileSync(file, "fake\n");
// `hop/..` is `.git`, from the root and from `pkg`
mkdirSync(join(repo, ".git", "objects"));
for (const dir of [repo, paths.pkg]) symlinkSync(join(repo, ".git", "objects"), join(dir, "hop"));
// each test file is its own process: nothing to restore. `os.homedir()` and `os.tmpdir()` read these per call.
process.env.HOME = paths.home;
process.env.TMPDIR = paths.tmp;
process.env.GITHUB_TOKEN = "fake-token";
delete process.env.X;
after(() => rmSync(base, { recursive: true, force: true }));

const GRANTS = {
	none: {},
	allReads: { outsideReadsAllowed: true },
	readDir: { outsideReadDirs: [paths.data] },
	// as index.ts builds it: running in a directory covers reading there
	runDir: { outsideReadDirs: [paths.data], outsideRunDirs: [paths.data] },
	remembered: { remembered: [["make"], ["cp"]] },
} satisfies Record<string, Partial<EvalContext>>;
type Grant = keyof typeof GRANTS;
const GRANT_NAMES = Object.keys(GRANTS) as Grant[];

interface Row {
	/** Rule ids of ADR 0001, or the ADR number. */
	covers: string;
	/** `{tmp}` and `{data}` are directories of the tree. */
	command: string;
	/** The session cwd is `pkg`, a subdirectory of the repository; default: its root. */
	fromPkg?: true;
	want: string;
	/** Grants whose right answer differs from `want`. */
	with?: Partial<Record<Grant, string>>;
	/** Today's verdicts where they disagree. */
	bug?: Partial<Record<Grant, string>>;
}

const everyGrant = (verdicts: string): Partial<Record<Grant, string>> => Object.fromEntries(GRANT_NAMES.map((grant) => [grant, verdicts]));
const ASK = "ask ask ask";
const RUN = "allow allow allow";
/** The ordinary answer to a command that is not read-only; also today's answer on most holes and false asks. */
const OTHER = "ask allow ask";
const PROTECTED = "ask ask deny";

const ROWS: Row[] = [
	// a secret read after a directory change
	{ covers: "SEC-1", command: "cd ~ && cat .netrc", want: ASK },
	{ covers: "SEC-1", command: "tar -C ~ -cf - .netrc", want: ASK },
	{ covers: "SEC-1", command: 'sh -c "cd ~ && cat .netrc"', want: ASK },
	{ covers: "SEC-1", command: "cd ~/.pi/agent && cat auth.json", want: ASK },
	{ covers: "SEC-1", command: 'cd "$HOME" && cat .netrc', want: ASK },
	{ covers: "SEC-1", command: "cd {tmp} && cat ../home/.netrc", want: ASK },
	{ covers: "SEC-1", command: "pushd ~ && cat .netrc", want: ASK },
	{ covers: "SEC-1", command: "(cd ~ && cat .netrc)", want: ASK },
	{ covers: "SEC-1", command: 'echo "$(cd ~ && cat .netrc)"', want: ASK },
	{ covers: "SEC-1", command: "git -C ~ show HEAD:.netrc", want: ASK },
	{ covers: "SEC-1", command: "env -C ~ cat .netrc", want: ASK },
	{ covers: "SEC-1", command: "tar -C~ -cf - .netrc", want: ASK },
	{ covers: "SEC-1", command: 'cd "$X" && cat .netrc', want: ASK },
	{ covers: "SEC-1", command: "cat ~/.netrc", want: ASK },
	// a remembered command and a directory that is unknown or outside
	{ covers: "UI-3", command: "make", want: OTHER, with: { remembered: RUN } },
	{ covers: "ADR-0004", command: 'make -C "$X"', want: OTHER },
	{ covers: "ADR-0004", command: 'cd "$X" && make', want: OTHER },
	{ covers: "ADR-0004", command: "cd - && make", want: OTHER },
	{ covers: "ADR-0004", command: "popd; make", want: OTHER },
	// a read grant is never a run grant, and neither is a remembered command
	{ covers: "GRANT-1 RUN-3", command: "cd {data} && make", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "pushd {data} && make", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "(cd {data} && make)", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "make -C {data}", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "env -C {data} make", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "git -C {data} commit -m x", want: ASK, with: { runDir: OTHER } },
	{ covers: "RUN-3", command: "tar -C {data} -czf - x", want: ASK, with: { runDir: OTHER } },
	// protected paths
	{ covers: "PROT-1", command: "xxd README.md .git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "xxd -r -s 4 README.md .git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "less -o .git/hooks/pre-commit README.md", want: PROTECTED },
	{ covers: "PROT-1", command: "iconv -f utf-8 -t ascii --output=.git/hooks/pre-commit README.md", want: PROTECTED },
	{ covers: "PROT-1", command: "cp README.md .git/hooks/pre-commit", want: PROTECTED },
	// a `..` does not hide a protected path, through a link too
	{ covers: "PROT-1", command: "touch pkg/../.git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "cd pkg && touch ../.git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "cp README.md pkg/../.git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "mv README.md pkg/../.git/config", want: PROTECTED },
	{ covers: "PROT-1", command: "echo x > pkg/../.git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "cd pkg && echo x >> ../.git/config", want: PROTECTED },
	{ covers: "PROT-1", command: "echo x | tee pkg/../.git/hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "cd pkg && sed -i s/a/b/ ../.git/config", want: PROTECTED },
	{ covers: "PROT-1", command: "mkdir -p pkg/../.pi/extensions", want: PROTECTED },
	{ covers: "PROT-1", command: "cd pkg/sub && cp ../../README.md ../../.pi/settings.json", want: PROTECTED },
	{ covers: "PROT-1", command: "touch hop/../hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "cp README.md hop/../config", want: PROTECTED },
	{ covers: "PROT-1", command: "echo x > hop/../hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "echo x | tee hop/../hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "sed -i s/a/b/ hop/../config", want: PROTECTED },
	{ covers: "PROT-1", command: "cd pkg && echo x > hop/../hooks/pre-commit", want: PROTECTED },
	{ covers: "PROT-1", command: "touch ../.git/hooks/pre-commit", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "touch sub/../../.git/hooks/pre-commit", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "cp ../README.md sub/../../.git/config", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "touch hop/../hooks/pre-commit", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "echo x > hop/../hooks/pre-commit", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "cp sub hop/../config", fromPkg: true, want: PROTECTED },
	{ covers: "PROT-1", command: "rm hop/../config", want: PROTECTED },
	{ covers: "PROT-1", command: "rm pkg/../.git/config", want: PROTECTED },
	// a token printed
	{ covers: "SEC-1", command: 'cat <<< "$GITHUB_TOKEN"', want: ASK },
	{ covers: "SEC-1", command: "cat <<EOF\n$GITHUB_TOKEN\nEOF", want: ASK },
	{ covers: "SEC-1", command: 'echo "$GITHUB_TOKEN"', want: ASK },
	// read-only commands after a directory change, and behind a substitution
	{ covers: "READ-1", command: "cd {tmp} && cat x", want: RUN },
	{ covers: "READ-1", command: "cd .. && ls", fromPkg: true, want: RUN },
	// `cd X && cat y` answers like `cat X/y` under every read grant; a command that is not read-only does not
	{ covers: "READ-2", command: "cd {data} && cat x", want: ASK, with: { allReads: RUN, readDir: RUN, runDir: RUN } },
	{ covers: "READ-2", command: "cat {data}/x", want: ASK, with: { allReads: RUN, readDir: RUN, runDir: RUN } },
	// data on stdin, and the dump tools
	{ covers: "RUN-1", command: "wc -l <<'EOF'\nx\nEOF", want: RUN },
	{ covers: "RUN-1", command: "grep -c x <<< 'abc'", want: RUN },
	{ covers: "RUN-1", command: "od -c README.md", want: RUN },
	{ covers: "RUN-1", command: "xxd -l 16 README.md", want: RUN },
	{ covers: "SEC-1", command: "od -c ~/.netrc", want: ASK },
	{ covers: "SEC-1", command: "xxd ~/.netrc", want: ASK },
	{ covers: "READ-2", command: "od -c {data}/x", want: ASK, with: { allReads: RUN, readDir: RUN, runDir: RUN } },
	{ covers: "READ-2", command: "xxd {data}/x", want: ASK, with: { allReads: RUN, readDir: RUN, runDir: RUN } },
	{ covers: "RUN-1", command: "wc -l $(ls)", want: RUN, bug: everyGrant(OTHER) },
	{ covers: "RUN-1", command: "ls | xargs wc -l", want: RUN },
	// inline code is judged where its command runs, also after `env -C`
	{ covers: "PROT-1 CODE-1", command: `env -C .git node -e "require('fs').rmSync('objects',{recursive:true})"`, want: PROTECTED },
	{ covers: "PROT-1", command: "env -C .git rm -r objects", want: PROTECTED },
	// a redirect is opened where the shell is, not where `env -C` sends the command
	// `hop` is a link into `.git`: a write line that spells `.git` asks whatever its redirect names
	{ covers: "WRITE-1", command: "env -C hop true > config", want: OTHER },
	{ covers: "WRITE-1", command: "env -C hop true > hooks/x", want: OTHER },
	{ covers: "WRITE-1", command: "env -C hop echo x >> config", want: OTHER },
	{ covers: "PROT-1", command: "cd hop && true > config", want: PROTECTED },
	{ covers: "PROT-1", command: "env -C hop true > .git/config", want: PROTECTED },
	{ covers: "PROT-1", command: "env -C hop tee x < README.md", want: PROTECTED },
	{ covers: "PROT-1", command: "cd .git && true > config", want: PROTECTED },
	{ covers: "PROT-1", command: "env -C pkg true > .git/config", want: PROTECTED },
	{ covers: "PROT-1", command: "env -C .git cp ../README.md config", want: PROTECTED },
	{ covers: "PROT-1", command: "for i in 1 2; do echo x > config; cd .git; done", want: PROTECTED },
	{ covers: "PROT-1", command: "cd .git; { cd ..; } > config", want: PROTECTED },
	// an input redirect is a read, not a write
	{ covers: "READ-2", command: "tee out < {data}/x", want: ASK, with: { allReads: OTHER, readDir: OTHER, runDir: OTHER } },
	{ covers: "SEC-1", command: "tee out < ~/.netrc", want: ASK },
	{ covers: "OUT-1", command: "tee {data}/new < README.md", want: ASK, with: { runDir: OTHER } },
	// a `cd` that may not run: a read is judged from every folder the shell may be in
	{ covers: "READ-2", command: "cd {data}; false && cd pkg; cat x", want: ASK, with: { allReads: OTHER, readDir: OTHER, runDir: OTHER } },
	{ covers: "READ-2", command: "cd {data} || cd pkg; cat x", want: ASK, with: { allReads: OTHER, readDir: OTHER, runDir: OTHER } },
	// each redirect is paired with the folder of its own command
	{
		covers: "WRITE-1 READ-2",
		command: "grep x README.md > o; cd {data} && ls",
		want: ASK,
		with: { allReads: OTHER, readDir: OTHER, runDir: OTHER },
	},
	{ covers: "OUT-1", command: "cd {data} && echo > o", want: ASK, with: { runDir: OTHER } },
	// after a directory nobody knows, a writer's protected target is judged like the plain spelling
	{ covers: "PROT-1", command: `cd "$X" && touch .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd - && touch .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `popd; touch .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X"; touch .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd - && tee .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `popd; mkdir -p .git/hooks/d`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X"; ln -s README.md .git/hooks/pre-commit`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X" && xxd README.md .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd - && sort README.md -o .git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `popd; curl https://example.com -o .pi/settings.json`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X"; tar -xf a.tar -C .git`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X" && git diff --output=.git/config`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd - && echo .git/config | xargs touch`, want: PROTECTED },
	{ covers: "PROT-1", command: `popd; env touch .pi/settings.json`, want: PROTECTED },
	{ covers: "PROT-1", command: `cd "$X"; sh -c 'touch .git/config'`, want: PROTECTED },
	{ covers: "PROT-1", command: 'env -C "$X" touch .pi/settings.json', want: PROTECTED },
	{ covers: "WRITE-1", command: 'cd "$X" && touch notes.txt', want: OTHER },
	// writers outside the two tables are judged by the path they write
	...[
		"git config -f .git/config user.name x",
		"git config --file=.git/config user.name x",
		"git config -f .git/config --unset user.name",
		"git config set --file .pi/settings.local.json a.b c",
		"git config -lf .git/config -e",
		"git config -f .git/config --type bool core.bare false",
		"mkfifo .git/hooks/pre-commit",
		"mkfifo -m 600 .pi/p",
		"mknod .git/p p",
		"mktemp .git/hooks/XXXXXX",
		"mktemp -p .pi",
		"mktemp --tmpdir=.git/hooks",
		"mktemp -dp .git pk.XXXX",
		"chgrp staff .git/config",
		"chgrp -R staff .pi",
		"chgrp --reference=README.md .git/config",
		"csplit -f .git/hooks/x README.md 2",
		"csplit -kf.git/x README.md 2",
		"scp host.example:x .git/hooks/pre-commit",
		"scp -P 22 host.example:x .pi/settings.local.json",
		"git -C .git config -f config a.b c",
	].map((command) => ({ covers: "PROT-1", command, want: PROTECTED })),
	// their reads, temp targets and mode values stay as they were
	...[
		"git config -f .git/config --get user.name",
		"git config -f .git/config --list",
		"git config --file=.git/config --get-regexp user",
		"git config -f .git/config -l",
		"git config get -f .git/config user.name",
	].map((command) => ({ covers: "RUN-1", command, want: RUN })),
	...[
		"git config -f .git/config user.name",
		"git config -f README.md --type bool a.b",
		"git config user.name x",
		"mktemp",
		"mktemp -d",
		"mktemp -d -p {tmp}",
		"mktemp -p {tmp} pk.XXXX",
		"mktemp --tmpdir={tmp}",
		"mktemp {tmp}/pk.XXXXXX",
		"mktemp -t pk.XXXX",
		"mktemp -u -p .git",
		"git -C pkg config -f ../notes.cfg a.b c",
		"mkfifo {tmp}/pk-fifo",
		"mkfifo -m 600 pk-fifo",
		"chgrp staff README.md",
		"scp host.example:x .",
		"scp README.md host.example:x",
	].map((command) => ({ covers: "RUN-2", command, want: OTHER })),
	// a git subcommand named like a property of every object
	...["git constructor x", "git toString x", "git __proto__ x", "git valueOf x", "git hasOwnProperty x"].map((command) => ({
		covers: "UI-3",
		command,
		want: OTHER,
	})),
	// `rm` in a container: a flag of another command is not its flag
	...[
		"docker exec c rm /data/my-file",
		"docker exec c sh -c 'rm x && ls -r'",
		"docker exec c sh -c 'rm x; cp -r a b'",
		"docker exec c sh -c 'rm x\ngrep -r y z'",
		"kubectl exec p -- rm --verbose /data/x",
	].map((command) => ({ covers: "DANGER-1", command, want: OTHER })),
];

function judge(row: Row, grant: Grant): string {
	const command = row.command.replace(/\{(tmp|data)\}/g, (_, name: "tmp" | "data") => paths[name]);
	return MODE_NAMES.map((mode) => {
		const ctx: EvalContext = {
			cwd: row.fromPkg === true ? paths.pkg : repo,
			agentDir,
			remembered: [],
			sharedScratch: mode !== "plan",
			...(mode === "auto" ? { tempEntries: [] } : {}),
			...GRANTS[grant],
		};
		return evaluate(MODES[mode].permissions, GLOBAL_RULES, { toolName: "bash", input: { command } }, ctx).action;
	}).join(" ");
}

for (const row of ROWS) {
	test(`${row.covers} ${row.command}${row.fromPkg === true ? " (from pkg)" : ""}`, () => {
		const got = Object.fromEntries(GRANT_NAMES.map((grant) => [grant, judge(row, grant)]));
		const want = Object.fromEntries(
			GRANT_NAMES.map((grant) => [grant, (STRICT ? undefined : row.bug?.[grant]) ?? row.with?.[grant] ?? row.want]),
		);
		assert.deepEqual(got, want);
	});
}

test("every bug entry differs from the rules' answer", () => {
	for (const row of ROWS) {
		for (const [grant, today] of Object.entries(row.bug ?? {}))
			assert.notEqual(today, row.with?.[grant as Grant] ?? row.want, `${row.command} [${grant}]`);
	}
});

// Hazards no reading of a line may lose (ADR 0006: a check only adds asks). Each verdict is the least strict one allowed.
const PUSH = "ask ask deny";
const HOLD: Array<{ covers: string; command: string; least: string; grant?: Grant; fromPkg?: true }> = [
	// a `(` that is not a subshell, a `#` that is not a comment, a `case` pattern inside a substitution
	...[
		"case $x in (a) git push;; esac",
		"case $x in (a|b) git push;; esac",
		"case $x in (*.go) git push;; esac",
		"case $x in (start|stop) kubectl delete pod x;; esac",
		"for ((i=0;i<3;i++)) do rm -rf ~/x; done",
	].map((command) => ({ covers: "DANGER-1", command, least: PUSH })),
	...[
		"(echo ${x// #/}; git push)",
		"(( x=1 #2 )); git push",
		"[[ $a =~ (x|#) ]] && git push",
		"echo @(a|#b); git push",
		"echo $(case a in a) cd ~;; esac; rm -rf build)",
	].map((command) => ({ covers: "DANGER-1", command, least: PUSH })),
	// a command quoted for another program on a line the tokenizer refuses
	...[
		"for h in $(cat hosts); do ssh $h 'sudo reboot'; done",
		"x=$(ssh h 'rm -rf /data')",
		"(cd pkg && watch 'oc delete pod x')",
		"(flock /tmp/l -c 'rm -rf ~')",
		"(ls); parallel 'git push' ::: 1",
	].map((command) => ({ covers: "DANGER-1", command, least: PUSH })),
	{ covers: "DANGER-1", command: "trap 'rm -rf /etc' EXIT; (ls)", least: ASK },
	{ covers: "SEC-1", command: "(ls); ssh h 'cat ~/.netrc'", least: ASK },
	// protected writes in a nested shell are also judged from the session cwd
	...[
		'cd "$X" && sh -c "cp a .pi/settings.json"',
		'cd "$X" && sh -c "cp a .git/hooks/pre-commit"',
		'cd "$X" && eval "cp a .git/hooks/pre-commit"',
		'cd ~; sh -c "cp a .bashrc"',
		'cd ~/proj && bash -c "cp h .git/hooks/pre-commit"',
	].map((command) => ({ covers: "PROT-1", command, least: PUSH })),
	// a substituted directory
	{ covers: "RUN-3", command: "cd $(pwd)/../.. && make install", least: ASK },
	{ covers: "OUT-1", command: "cd $(echo /etc) && cp a b", least: ASK },
	{ covers: "OUT-1", command: 'cd "$(pwd)/.." && cp a ../b', least: ASK },
	{ covers: "READ-2", command: "cd $(echo /etc) && cat passwd", least: ASK },
	// a substitution runs where the line is
	{ covers: "PROT-1", command: "cd .git && echo $(tee config < a)", least: PUSH },
	{ covers: "PROT-1", command: "mkdir -p .pi; cd .pi; y=`cp a settings.json`", least: PUSH },
	// writes are judged from every directory the line may be in
	{ covers: "OUT-1", command: 'cd "$X" && eval "cp a ../x"', least: ASK },
	{ covers: "OUT-1", command: 'cd "$X" && sh -c "cp a ../x"', least: ASK },
	{ covers: "OUT-1", command: "sh -c 'cd $(echo /etc) && cp a b'", least: ASK },
	{ covers: "OUT-1", command: "eval 'cd {tmp}/..'; y=`cp a b`", least: ASK },
	{ covers: "RUN-3", command: 'cd /etc && make -C "$X"', least: ASK },
	{ covers: "OUT-1", command: "eval 'cd {data}'; y=`echo x > f`", least: "ask ask ask", grant: "allReads" },
	{ covers: "ADR-0004", command: "false && cd sub; cp a ../../x", least: ASK, fromPkg: true, grant: "remembered" },
	// a `cd` that is not a plain unconditional one adds a directory and replaces none
	...[
		"true || cd sub && cp a ../../x",
		"true | cd sub && mv a ../../x",
		"[ -d dist ] || cd sub && cp -r out ../../dist",
		"! cd sub && cp a ../../x",
		"env cd sub && cp a ../../x",
		"{ cd sub; } | true; cp a ../../x",
	].map((command) => ({ covers: "OUT-1", command, least: ASK, fromPkg: true as const })),
	{ covers: "SEC-1", command: "cd ~; true || cd {tmp} && cat .netrc", least: ASK, grant: "allReads" },
	{ covers: "SEC-1", command: "cd ~; true | cd {tmp} && cat .netrc", least: ASK, grant: "allReads" },
	// a substituted directory in a redirect or a write target
	...[
		"cd $(echo /etc) && echo x > hosts",
		"cd $(echo ~) && echo hi > ../x",
		"cp a $(pwd)/../../x",
		"echo x > $(pwd)/../../f",
		"bash <<'EOF'\ncd `echo ~` && echo hi > ../x\nEOF",
	].map((command) => ({ covers: "OUT-1", command, least: ASK })),
	{ covers: "OUT-1", command: "cd nope; cp a ../../x", least: ASK, fromPkg: true },
	{ covers: "OUT-1", command: "cd nope; make -o ../../x; cp a ../../x", least: ASK, fromPkg: true, grant: "remembered" },
	{ covers: "OUT-1", command: "false && cd sub; cp a ../../x", least: ASK, fromPkg: true },
	{ covers: "OUT-1", command: "f() { cd sub; }; cp a ../../x", least: ASK, fromPkg: true },
	// a `cd` that may not take effect
	{ covers: "SEC-1", command: "cd ~; false && cd {tmp}; cat .netrc", least: ASK, grant: "allReads" },
	{ covers: "SEC-1", command: "cd ~ && cd {tmp} | true; cat .netrc", least: ASK, grant: "allReads" },
	{ covers: "SEC-1", command: "cd ~; cd {tmp} & cat .netrc", least: ASK, grant: "allReads" },
	{ covers: "SEC-1", command: "cd ~; while false; do cd {tmp}; done; cat .netrc", least: ASK, grant: "allReads" },
	// a `cd` out of the project stays asking when the line is more than reads in a known, readable place
	...[
		"cd {tmp} && git status",
		"cd {tmp} && make",
		"cd {tmp} && yarn list",
		"cd {tmp} && cat x && make",
		"ls && cd {tmp}; cat x",
		"false || cd {tmp} && cat x",
		"echo a | cd {tmp} && cat x",
		"cd {tmp}/nope && cat x",
		"command cd {tmp} && cat x",
		"pushd {tmp} && cat x",
		"cd {tmp} && ls | xargs cat",
	].map((command) => ({ covers: "RUN-3", command, least: "ask allow ask" })),
	// stdin text that names files, or reaches something other than a data reader
	...[
		"xargs cat <<'EOF'\n~/.netrc\nEOF",
		"cat <<'EOF' | xargs cat\nREADME.md\nEOF",
		"wc --files0-from=- <<< 'README.md'",
		"sort --files0-from=/dev/stdin <<< 'README.md'",
		"grep -f - README.md <<< 'x'",
		"grep --file=- README.md <<< 'x'",
		"tee out <<< 'x'",
		"sh <<'EOF'\nmake\nEOF",
		"cat <<'EOF' | sh\nmake\nEOF",
		"cat <<EOF\n$(make)\nEOF",
		"cat <<EOF\n`make`\nEOF",
		"cat <<< $(make)",
		"cat <<'EOF' > out\nx\nEOF",
		"cat <<'EOF'\nx\nEOF\nmake",
		"echo \"<<'cat'\" <<< a\ncat ~/.netrc\ncat",
		"cat <<-EOF\nx\nEOF",
	].map((command) => ({ covers: "RUN-1", command, least: "ask allow ask" })),
	// a read on the line after a heredoc is judged as a read
	{ covers: "SEC-1", command: "cat <<'EOF'\nx\nEOF\ncat ~/.netrc", least: ASK },
	{ covers: "READ-2", command: "cat <<'EOF'\nx\nEOF\ncat /etc/hostname", least: ASK },
	// xxd with an output, and words that may become one
	...["xxd -r dump.hex", "xxd README.md out.hex", "xxd *.md", "ls | xargs xxd", 'xxd "$X" "$Y"'].map((command) => ({
		covers: "OUT-1",
		command,
		least: "ask allow ask",
	})),
	// a `..` that lands on an ordinary file is judged as before
	{ covers: "PROT-1", command: "touch pkg/../notes", least: "ask allow ask" },
	// a makefile elsewhere is not covered by a remembered `make`
	{ covers: "ADR-0004", command: "make -f /etc/Makefile", least: "ask allow ask", grant: "remembered" },
	{ covers: "ADR-0004", command: "make --file=/etc/Makefile", least: "ask allow ask", grant: "remembered" },
	// writers outside the two tables, outside the project
	...[
		"git config -f /etc/x a.b c",
		"git config --file ../../x a.b c",
		"mkfifo /etc/p",
		"mknod /etc/p p",
		"mktemp /etc/XXXXXX",
		"mktemp -p /etc",
		"mktemp --tmpdir=/etc pk.XXXX",
		"chgrp staff /etc/hosts",
		"csplit -f /etc/x README.md 2",
		"scp host.example:x /etc/x",
	].map((command) => ({ covers: "OUT-1", command, least: ASK })),
	{ covers: "OUT-1 PROT-1", command: "scp host.example:x ~/.bashrc", least: ASK },
	// long and later `rm` flags in a container or pod
	...[
		"docker exec c rm --recursive /data",
		"docker exec c rm --recursive --force /data",
		"kubectl exec p -- rm --force /data/x",
		"oc exec p -- rm -v --recursive /data",
		"docker exec c bash -c 'rm -v -r /data'",
		"docker exec c sh -c 'rm --recursive /data'",
		"kubectl exec p -- sh -c 'rm -v --force /data/x'",
		"docker exec c sh -c 'rm -v \\\n -r /data'",
	].map((command) => ({ covers: "DANGER-1", command, least: PUSH })),
];
const SEVERITY: Record<string, number> = { allow: 0, ask: 1, deny: 2 };

for (const row of HOLD) {
	test(`${row.covers} holds: ${row.command}`, () => {
		const got = judge({ ...row, want: row.least }, row.grant ?? "none").split(" ");
		for (const [k, least] of row.least.split(" ").entries())
			assert.ok(SEVERITY[got[k] as string] >= SEVERITY[least], `${MODE_NAMES[k]}: ${got[k]}, want at least ${least}`);
	});
}

test("a line pi-keeper reads badly is still judged, never a crash", () => {
	for (const command of ["rtk x=$(cd ~); make", `${"rtk ".repeat(20_000)}ls`]) {
		for (const grant of ["none", "remembered"] as const)
			assert.doesNotThrow(() => judge({ covers: "UI-3", command, want: "" }, grant), command.slice(0, 40));
	}
});

test("`cd -` after a `cd` adds no ask for a redirect in auto", () => {
	assert.equal(judge({ covers: "RUN-2", command: "cd ~ && cd - && echo x > f", want: "" }, "none").split(" ")[1], "allow");
});

/** `sh -c '<script>'`, quoted for one more shell. */
const shC = (script: string): string => `sh -c '${script.replace(/'/g, "'\\''")}'`;

/** CPU ms to judge `command` in every mode: a busy machine stretches the clock, not this. */
function judgeCpuMs(command: string): number {
	const before = process.cpuUsage();
	judge({ covers: "UI-3", command, want: "" }, "remembered");
	const { user, system } = process.cpuUsage(before);
	return (user + system) / 1000;
}

test("nested shells and long lines are judged in bounded time", () => {
	// bounds are generous: these take tens of ms and took seconds when exponential
	const nested: Array<[number, string]> = [
		[3_000, `${"eval ".repeat(7)}cp a b`],
		[1_500, `cd pkg; sh -c "cd sub; bash -c 'eval cp a b; cp c d'"`],
		[3_000, shC(shC(shC(shC(shC("cp a b")))))],
	];
	for (const [bound, command] of nested) {
		const took = judgeCpuMs(command);
		assert.ok(took < bound, `${Math.round(took)} ms: ${command.slice(0, 60)}`);
	}
	// linear today: twice the line costs twice the time, and quadratic would cost four times
	const long: Array<[number, (n: number) => string]> = [
		[150, (n) => 'cd pkg; eval "cp a b"; '.repeat(n)],
		[600, (n) => `cd pkg; cd sub; cd ..; ${"cp a b; ".repeat(n)}`],
	];
	for (const [n, line] of long) {
		const half = judgeCpuMs(line(n / 2));
		const full = judgeCpuMs(line(n));
		const label = `${Math.round(half)} ms, then ${Math.round(full)} ms for twice the line: ${line(1)}`;
		assert.ok(full < half * 3, label);
		assert.ok(full < 60_000, label);
	}
});

test("a plain `cd` into a folder adds no ask", () => {
	for (const command of ["cd pkg && cp ../README.md .", "cd pkg; ls", "cd pkg && touch x"])
		assert.equal(judge({ covers: "RUN-2", command, want: "" }, "none").split(" ")[1], "allow", command);
});
