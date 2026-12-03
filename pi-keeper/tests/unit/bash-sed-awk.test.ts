/**
 * sed, awk and other code runners.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlyBlockers, isReadOnlyCommand, approvalBreakdown } from "../../extensions/bash/verdict.ts";
import {
	isCoveredByPrefixes,
	deriveCommandPrefixes,
	patternLadder,
	scopeSuffix,
	isRememberablePrefix,
} from "../../extensions/bash/prefix-grants.ts";
import { CWD, CTX } from "../mocks/command-context.ts";

const SED_SAFE: string[] = [
	"sed -n 1,5p f",
	"sed 's/a/b/g' f",
	"sed -E 's|a/b|c|g' f",
	"cat f | sed -n '/x/,/y/p'",
	"sed -e 1d -e '$d' f",
	"sed -n '/re/p'",
	"sed '1d'",
	"sed -E 's/(a)/\\1/'",
	"git log | sed -n 1,5p",
	"sed --quiet --regexp-extended --expression='s/a/b/' f",
	"sed -ne 's/a/b/p' f",
	"sed 's,a\\,b,c,' f",
	"sed '2q5' f",
	"sed -n '$!N;P;D' f",
	"sed '1,3{p;d}' f",
	"sed -n '\\,x,p;5~2p;2,+3p;/a/I,/b/p' f",
	"sed 'y/abc/xyz/;s/a/b/2gp' f",
	"sed -s -u -z --posix --debug p f",
	"sed -n 1p -- f",
	"sed -n /x/p f",
];

/** sed that can run code or whose effect is unknowable: exec-effect, never covered. */
const SED_EXEC: Array<[command: string, reason: RegExp]> = [
	["sed -f s.sed f", /`sed -f` runs a script file/],
	["sed --file=s.sed f", /runs a script file/],
	["sed -l 5 p f", /can be checked/],
	["sed --sandbox p f", /can be checked/],
	["sed '1e id' f", /uses `e`/],
	["sed 'e id' f", /uses `e`/],
	["sed 's/a/b/e' f", /uses `e`/],
	["sed 's/a/b/ge' f", /uses `e`/],
	["sed 'r /etc/passwd' f", /uses `e`/],
	["sed 'R /etc/passwd' f", /uses `e`/],
	["sed '1e rm -rf ~' f", /uses `e`/],
	["sed -e p -e 'e id' f", /uses `e`/],
	["sed 'a text' f", /uses `e`/],
	["sed '#c' f", /uses `e`/],
	["sed 's/a/b' f", /uses `e`/],
	["sed '{p' f", /uses `e`/],
	["sed 'p}' f", /uses `e`/],
	["sed '1' f", /uses `e`/],
	["sed 'w' f", /uses `e`/],
	["sed", /uses `e`/],
	["sed -e", /uses `e`/],
	["sed '1,e' f", /uses `e`/],
	["sed 's/a/b/;e' f", /uses `e`/],
	["sed -n p *.txt", /unquoted glob/],
	["sed -i s/a/b/ *.txt", /unquoted glob/],
	["sed -n p $F", /\$` expansion|unquoted glob/],
	["sed -i.bak/x s/a/b/ f", /suffix names another directory/],
	["sed -i -e p -f s.sed f", /runs a script file/],
	["xargs sed -f x", /runs a script file/],
];

/** sed that edits or writes named files: write-effect, covered only while the targets stay inside. */
const SED_WRITE: Array<[command: string, reason: RegExp, targets: string[]]> = [
	["sed -i 's/a/b/' f", /`sed -i` edits `f`/, ["f"]],
	["sed -i.bak 's/a/b/' f g", /`sed -i` edits `f`, `g`/, ["f", "g"]],
	["sed -ni p f", /`sed -i` edits `f`/, ["f"]],
	["sed -I p f", /edits `f`/, ["f"]],
	["sed --in-place=.bak s/a/b/ f", /edits `f`/, ["f"]],
	["sed --in-place --follow-symlinks s/a/b/ f", /edits `f`/, ["f"]],
	["sed -i -e 's/a/b/' -e p f", /edits `f`/, ["f"]],
	["/usr/bin/sed -i x f", /edits `f`/, ["f"]],
	["sed 's/a/b/w out' f", /`sed` writes `out`/, ["out"]],
	["sed 's/a/b/gw out' f", /writes `out`/, ["out"]],
	["sed 'w out' f", /writes `out`/, ["out"]],
	["sed 'W out' f", /writes `out`/, ["out"]],
	["sed -n '/x/w out' f", /writes `out`/, ["out"]],
	["sed -e p -e 'w out' f", /writes `out`/, ["out"]],
	["sed -i 'w log' f", /edits `f`, `log`/, ["f", "log"]],
];

test("sed: a common read-only sed runs without asking", () => {
	for (const command of SED_SAFE) {
		assert.deepEqual(readOnlyBlockers(command, CWD), [], command);
		assert.equal(isReadOnlyCommand(command, CWD), true, command);
	}
});

test("sed: code-running and unparsed sed is exec-effect and nothing covers it", () => {
	for (const [command, reason] of SED_EXEC) {
		assert.equal(isReadOnlyCommand(command, CWD), false, command);
		assert.match(readOnlyBlockers(command, CWD).join("; "), reason, command);
		for (const rule of [[["sed"]], [["/usr/bin/sed"]], [["xargs"]]]) {
			assert.equal(isCoveredByPrefixes(command, rule, CWD), false, `covered by ${JSON.stringify(rule)}: ${command}`);
		}
		// not even the exact command
		const exact = command.split(" ").filter((w) => !/['*$]/.test(w));
		if (exact.length === command.split(" ").length)
			assert.equal(isCoveredByPrefixes(command, [], CWD, [exact]), false, `exact: ${command}`);
		assert.equal(deriveCommandPrefixes(command, CTX), undefined, command);
		assert.equal(patternLadder(command, CTX), undefined, command);
	}
	// command substitution as the script can't be checked
	assert.equal(isReadOnlyCommand('sed "$(cat x)" f', CWD), false);
	assert.equal(isCoveredByPrefixes('sed "$(cat x)" f', [["sed"]], CWD), false);
	// a safe sed next to a command that needs a rule: only that rule is offered
	assert.deepEqual(deriveCommandPrefixes("sed -n 1p f && npm test", CTX), [["npm", "test"]]);
	assert.equal(deriveCommandPrefixes("sed 's/a/b/e' f && npm test", CTX), undefined);
	assert.equal(isCoveredByPrefixes("sed -n 1p f", [["sed"]], CWD), true);
});

test("sed: -i and w files are write-effect; a rule covers them while every target is inside", () => {
	for (const [command, reason, targets] of SED_WRITE) {
		assert.equal(isReadOnlyCommand(command, CWD), false, command);
		assert.match(readOnlyBlockers(command, CWD).join("; "), reason, command);
		for (const rule of [[["sed"]], [["/usr/bin/sed"]]]) {
			if (command.startsWith("/usr/bin/") !== (rule[0][0] === "/usr/bin/sed")) continue;
			assert.equal(isCoveredByPrefixes(command, rule, CWD), true, `not covered by ${JSON.stringify(rule)}: ${command}`);
		}
		assert.equal(
			isCoveredByPrefixes(command.replace(/ (f|out|log)\b/g, " /etc/$1"), [["sed"], ["/usr/bin/sed"]], CWD),
			false,
			`outside: ${command}`,
		);
		assert.deepEqual(
			approvalBreakdown(command, CWD).needs.map((n) => n.reason),
			[readOnlyBlockers(command, CWD)[0]],
			command,
		);
		assert.ok(targets.length > 0);
		if (!command.startsWith("/usr/bin/")) assert.deepEqual(deriveCommandPrefixes(command, CTX), [["sed"]], command);
	}
	// the exact rule covers only while its target passes
	assert.equal(isCoveredByPrefixes("sed -i s/a/b/ README.md", [], CWD, [["sed", "-i", "s/a/b/", "README.md"]]), true);
	assert.equal(isCoveredByPrefixes("sed -i s/a/b/ .env", [], CWD, [["sed", "-i", "s/a/b/", ".env"]]), false);
	assert.equal(isCoveredByPrefixes("sed -i s/a/b/ /etc/hosts", [], CWD, [["sed", "-i", "s/a/b/", "/etc/hosts"]]), false);
	// a script that names no file, or -i without a file operand, has no targets: fail closed
	assert.equal(isCoveredByPrefixes("sed -i 's/a/b/'", [["sed"]], CWD), false);
	assert.equal(deriveCommandPrefixes("sed -i 's/a/b/'", CTX), undefined);
	// `w` writes its file even without -i; the file operands are only read
	assert.equal(isCoveredByPrefixes("sed -n 'w /etc/x' README.md", [["sed"]], CWD), false);
	assert.equal(isCoveredByPrefixes("sed -n 'w out' /etc/hosts", [["sed"]], CWD), true);
	// one failing target among several fails the whole command
	assert.equal(isCoveredByPrefixes("sed -i x a b /etc/hosts", [["sed"]], CWD), false);
	assert.equal(isCoveredByPrefixes("sed -i x a && sed -i x /etc/hosts", [["sed"]], CWD), false);
	// the ladder offers the exact command and `sed *`, labelled as project-only
	const ladder = patternLadder("sed -i s/a/b/ README.md", CTX);
	assert.deepEqual(
		ladder?.map((c) => c.label),
		["`sed -i s/a/b/ README.md` (exactly) (inside the project only)", "`sed *` (inside the project only)"],
	);
	assert.equal(patternLadder("sed -i s/a/b/ /etc/hosts", CTX), undefined);
	assert.equal(scopeSuffix("sed -i 's/a/b/' README.md", CTX), " (inside the project only)");
	assert.equal(scopeSuffix("npm test", CTX), "");
});

test("sed is rememberable (safe sed needs no rule), awk and friends are not", () => {
	assert.equal(isRememberablePrefix(["sed"]), true);
	assert.equal(isRememberablePrefix(["/usr/bin/sed"]), true);
	for (const typed of [["awk"], ["gawk"], ["mawk"], ["nawk"], ["busybox"], ["busybox", "awk"], ["/usr/bin/awk"], ["rtk", "awk"]]) {
		assert.equal(isRememberablePrefix(typed), false, typed.join(" "));
	}
});

test("awk: a safe program is read-only; an unsafe one asks, with no prefix or ladder offered", () => {
	// a read-only program: no system(), no getline, no pipe, no redirect
	for (const command of [
		"awk '{print $1}' f",
		"nawk 1 f",
		"cat f | awk '{print $1}'",
		"sed -n '1300,1540p' x.py | cat -n | awk '{printf \"%d\\t%s\\n\", $1+1299, substr($0, index($0,$2))}'",
		"awk 'NR>=340 && NR<=395 && /^[a-z-]+:/ {print NR\": \"$0}' f.yaml",
		"awk '$1 > 2 || $2 == \"a\"' f",
		"awk '/foo|bar/ {print}' f",
		"awk -F, -v n=3 '{print $n}' f",
		"timeout 30 awk '{print $1}' f",
		"awk 'x = 1/2; print x' f",
	]) {
		assert.equal(isReadOnlyCommand(command, CWD), true, command);
	}
	for (const command of [
		"gawk 'BEGIN{system(\"id\")}'",
		"mawk '{print > \"x\"}' f",
		'awk \'{printf "%s", $1 | "sort"}\' f',
		"awk '\"date\" | getline d'",
		"awk -f prog.awk f",
		"gawk -i inplace '{print}' f",
		"gawk -M '{print 1}' f",
		"awk",
		"busybox awk 1 f",
	]) {
		assert.equal(isReadOnlyCommand(command, CWD), false, command);
		assert.equal(deriveCommandPrefixes(command, CTX), undefined, command);
		assert.equal(patternLadder(command, CTX), undefined, command);
	}
	// an unsafe program is an ordinary ask (plain or exec blocker), never a read
	assert.match(readOnlyBlockers("gawk -M '{print 1}' f", CWD).join(), /`awk -M` isn't a flag that can be checked/);
	assert.match(readOnlyBlockers("awk -f p.awk f", CWD).join(), /`awk -f` runs a program file/);
});

test("audit: editors, pagers and other code runners are interpreters (never remembered)", () => {
	for (const command of [
		"vim f",
		"vi f",
		"nvim f",
		"emacs f",
		"nano f",
		"less f",
		"more f",
		"ed f",
		"lua x.lua",
		"Rscript x.R",
		"gdb a.out",
	]) {
		assert.equal(deriveCommandPrefixes(command, CTX), undefined, command);
		assert.equal(patternLadder(command, CTX), undefined, command);
		assert.equal(isRememberablePrefix(command.split(" ").slice(0, 1)), false, command);
	}
});

test("audit: exec flags on commands that are not read-only give a writing blocker", () => {
	const cases: Array<[command: string, flag: RegExp]> = [
		["tar xf a.tar --to-command=sh", /`tar --to-command=sh`/],
		["tar xf a.tar --to-command sh", /--to-command/],
		["tar cf a.tar --checkpoint-action=exec=sh f", /--checkpoint-action/],
		["tar cf a.tar --use-compress-program=sh f", /--use-compress-program/],
		["tar cf a.tar --use-c=sh f", /--use-c=sh/],
		["tar -I sh -cf a.tar f", /tar -I/],
		["tar -cIf sh a.tar f", /tar -cIf/],
		["tar xIf prog a.tar", /tar -xIf/],
		["tar cf a.tar -F script f", /tar -F/],
		["rsync -e 'sh -c x' a b", /rsync -e/],
		["rsync -avze ssh a b", /rsync -avze/],
		["rsync --rsh=sh a b", /--rsh=sh/],
		["rsync --rsync-path=prog a b", /--rsync-path/],
		["zip -T a.zip f", /zip -T/],
		["zip -TT 'sh -c x' a.zip f", /zip -TT/],
		["zip --unzip-command=sh a.zip f", /--unzip-command/],
		["scp -S prog a b:", /scp -S/],
		["scp -o ProxyCommand=x a b:", /scp -o/],
		["sftp -o ProxyCommand=x h", /sftp -o/],
		["man -P 'sh -c x' ls", /man -P/],
		["man --pager=sh ls", /man --pager/],
		["/usr/bin/tar xf a --to-command=sh", /tar --to-command/],
	];
	for (const [command, flag] of cases) {
		assert.match(readOnlyBlockers(command, CWD).join("; "), flag, command);
		const first = command.split(" ")[0];
		assert.equal(isCoveredByPrefixes(command, [[first], [first.split("/").pop() ?? first]], CWD), false, `covered: ${command}`);
		assert.equal(patternLadder(command, CTX), undefined, `ladder: ${command}`);
	}
	// the plain forms are still remembered and covered
	assert.deepEqual(deriveCommandPrefixes("tar xzf a.tar.gz", CTX), [["tar"]]);
	assert.equal(isCoveredByPrefixes("tar xzf a.tar.gz -C out", [["tar"]], CWD), true);
	assert.equal(isCoveredByPrefixes("rsync -avz a b", [["rsync"]], CWD), true);
	assert.equal(isCoveredByPrefixes("zip -r a.zip src", [["zip"]], CWD), true);
	assert.equal(isCoveredByPrefixes("tar cf a.tar --totals f", [["tar"]], CWD), true);
});

test("awk: a slash after ++ or -- is a division, after a single + or - it fails closed (S13)", () => {
	const hidden = 'awk \'BEGIN{x++ / 2; print "id" | "sh"; y = 3 / 1}\'';
	assert.equal(isReadOnlyCommand(hidden, CWD), false);
	assert.equal(isReadOnlyCommand("awk 'BEGIN{x = 1 - /id/}' f", CWD), false, "ambiguous slash");
	assert.equal(isReadOnlyCommand("awk 'BEGIN{x = 1 + /id/}' f", CWD), false, "ambiguous slash");
	assert.equal(isReadOnlyCommand("awk '{print $1/2}' f", CWD), true);
	assert.equal(isReadOnlyCommand("awk '/foo/ {print}' f", CWD), true);
	assert.equal(isReadOnlyCommand("awk 'NR%2 == 0' f", CWD), true);
});
