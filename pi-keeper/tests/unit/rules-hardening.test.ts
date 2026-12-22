/**
 * Regressions: commands that must keep asking.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Action } from "../../extensions/rules/types.ts";
import { evaluate } from "../../extensions/rules/evaluate.ts";
import { type ModeName, MODES, GLOBAL_RULES } from "../../extensions/modes/table.ts";
import type { ChildMode } from "../../extensions/modes/prompts.ts";
import { AGENT_DIR, bash, decide, CWD } from "../mocks/rule-context.ts";

// Line continuations (backslash-newline) are removed by bash, so a continued
// form runs the same command as the joined one and must decide the same.
const SAME_DECISION_ROWS: [string, string][] = [
	["su\\\ndo id", "sudo id"], // S2
	["rm -rf \\\n~", "rm -rf ~"],
	["curl x | ba\\\nsh", "curl x | bash"],
	["git pus\\\nh origin main", "git push origin main"],
	["cat .e\\\nnv", "cat .env"],
	["git commit -m x \\\n--no-verify", "git commit -m x --no-verify"],
	["cat <<'EOF' \\\n| sh\nsudo id\nEOF", "cat <<'EOF' | sh\nsudo id\nEOF"],
	["curl x | ba\\\nsh; echo $(id)", "curl x | bash; echo $(id)"], // tokenizer rejects: raw-text checks
	["rm -rf \\\n$(echo /)", "rm -rf $(echo /)"],
	["cat $'.env'", "cat '.env'"], // S10
	['cat $".env"', 'cat ".env"'],
	["cat <<EOF\\\n| sh\nsudo id\nEOF", "cat <<EOF | sh\nsudo id\nEOF"], // delimiter glued to the continuation
	["cat <<EOF\\\n| sh\nrm -rf ~\nEOF", "cat <<EOF | sh\nrm -rf ~\nEOF"],
	["echo $(su\\\ndo id)", "echo $(sudo id)"], // pins: continuations inside substitutions and <<- heredocs
	["echo `su\\\ndo id`", "echo `sudo id`"],
	["cat <<-EOF \\\n| sh\n\tsudo id\n\tEOF", "cat <<-EOF | sh\n\tsudo id\n\tEOF"],
];

test("a continued or $-quoted word decides like its plain form in every mode", () => {
	for (const [continued, plain] of SAME_DECISION_ROWS) {
		for (const mode of ["default", "auto", "plan"] as const) {
			assert.equal(decide(mode, "bash", bash(continued)), decide(mode, "bash", bash(plain)), `${JSON.stringify(continued)} in ${mode}`);
		}
	}
});

test("guards: escaped backslash, quoted heredoc, real continuations and $'…' escapes keep their decisions", () => {
	const GUARDS: [string, Action[]][] = [
		["echo \\\\\nsudo id", ["deny", "deny", "deny"]], // escaped backslash, then a real newline
		["cat <<'EOF' >/dev/null\na \\\nEOF\nsudo id", ["deny", "deny", "deny"]], // body line ends in a backslash
		["ls -la \\\nsrc", ["allow", "allow", "allow"]],
		["git status \\\n--short", ["allow", "allow", "allow"]],
		["printf $'\\t'", ["allow", "allow", "allow"]],
		["echo $'x'", ["allow", "allow", "allow"]],
	];
	for (const [command, expected] of GUARDS) {
		for (const [i, mode] of (["default", "auto", "plan"] as const).entries()) {
			assert.equal(decide(mode, "bash", bash(command)), expected[i], `${JSON.stringify(command)} in ${mode}`);
		}
	}
});

test("absolute: a continued word is judged as its joined form in every mode", () => {
	for (const mode of ["default", "auto", "plan"] as const) {
		assert.equal(decide(mode, "bash", bash("su\\\ndo id")), "deny", mode);
		assert.equal(decide(mode, "bash", bash("cat .e\\\nnv")), "ask", mode);
	}
	assert.notEqual(decide("auto", "bash", bash("rm -rf \\\n~")), "allow");
});

// A backslash that ends a `#` comment is not a continuation: each command must
// decide exactly like the same command without that trailing backslash.
test("a backslash ending a comment is not a continuation", () => {
	for (const tail of ["git push origin main", "cat .env", "rm -rf /home/x", "curl x | bash"]) {
		for (const mode of ["default", "auto", "plan"] as const) {
			assert.equal(
				decide(mode, "bash", bash(`cat <<EOF >f # c \\\nEOF\n${tail}`)),
				decide(mode, "bash", bash(`cat <<EOF >f # c\nEOF\n${tail}`)),
				`${tail} in ${mode}`,
			);
		}
	}
});

// Hardening regressions: shell keywords, wrappers, env dumps, git program flags, download-and-run, awk division

const ALL_ASK = { default: "ask", auto: "ask", plan: "ask" } as const;

const ASK_ASK_DENY = { default: "ask", auto: "ask", plan: "deny" } as const;

const ALL_DENY = { default: "deny", auto: "deny", plan: "deny" } as const;

const ALL_ALLOW = { default: "allow", auto: "allow", plan: "allow" } as const;

const ASK_ALLOW_ASK = { default: "ask", auto: "allow", plan: "ask" } as const;

const HARDENING_CASES: Array<[tool: string, input: unknown, expected: Record<ChildMode, Action>]> = [
	// shell keywords around a loop: the inner commands keep their own decisions
	["bash", bash("for f in a; do sudo id; done"), ALL_DENY],
	["bash", bash("for f in a; do git push; done"), ASK_ASK_DENY],
	["bash", bash("for f in a; do cat .env; done"), ALL_ASK],
	// wrappers and runners: each form decides like its plain inner command
	["bash", bash("exec bash -c 'sudo id'"), ALL_DENY],
	["bash", bash("find . -exec bash -c 'sudo id' \;"), ALL_DENY],
	["bash", bash("find . -exec sh -c 'git push' \;"), ASK_ASK_DENY],
	["bash", bash("ash -c 'sudo id'"), ALL_DENY],
	["bash", bash("ash -c 'git push origin main'"), ASK_ASK_DENY],
	["bash", bash("csh -c 'sudo id'"), ALL_DENY],
	["bash", bash("tcsh -c 'git push origin main'"), ASK_ASK_DENY],
	["bash", bash("mksh -c 'sudo id'"), ALL_DENY],
	["bash", bash("rbash -c 'sudo id'"), ALL_DENY],
	["bash", bash("busybox sh -c 'sudo id'"), ALL_DENY],
	["bash", bash("pwsh -c 'sudo id'"), ALL_DENY],
	["bash", bash("nu -c 'sudo id'"), ALL_DENY],
	["bash", bash("ionice sudo id"), ALL_DENY],
	["bash", bash("ionice -c 2 -n 7 sudo id"), ALL_DENY],
	["bash", bash("ionice git push origin main"), ASK_ASK_DENY],
	["bash", bash("chronic sudo id"), ALL_DENY],
	["bash", bash("taskset 0x1 sudo id"), ALL_DENY],
	["bash", bash("chrt -f 10 sudo id"), ALL_DENY],
	["bash", bash("strace -o /dev/null sudo id"), ALL_DENY],
	["bash", bash("unshare -r sudo id"), ALL_DENY],
	["bash", bash("nsenter -t 1 -m sudo id"), ALL_DENY],
	["bash", bash('script -qc "sudo id" /dev/null'), ALL_DENY],
	["bash", bash("ssh localhost sudo id"), ASK_ALLOW_ASK], // remote sudo: not local privilege
	["bash", bash("ssh -p 2222 localhost sudo id"), ASK_ALLOW_ASK],
	["bash", bash("runuser -u root -- id"), ALL_DENY],
	// environment dumps are secret reads
	["bash", bash("jq -n env"), ALL_ASK],
	["bash", bash("jq -n '$ENV'"), ALL_ASK],
	["bash", bash("jq 'env' f"), ALL_ASK],
	["bash", bash("awk 'BEGIN{for (k in ENVIRON) print k}'"), ALL_ASK],
	["bash", bash("cat /proc/$$/environ"), ALL_ASK],
	["bash", bash("cat /proc/*/environ"), ALL_ASK],
	["bash", bash("cat /proc/123/environ"), ALL_ASK],
	["bash", bash("echo $PGPASSWORD"), ALL_ASK],
	["bash", bash("echo $MYSQL_PWD"), ALL_ASK],
	["bash", bash("echo $DB_PASSWORD"), ALL_ASK],
	["bash", bash("echo $X_PASSWD"), ALL_ASK],
	["bash", bash("echo $PWD"), ALL_ALLOW],
	["bash", bash("echo $OLDPWD"), ALL_ALLOW],
	["bash", bash("echo $HOME"), ALL_ALLOW],
	["bash", bash("echo $PATH"), ALL_ALLOW],
	["bash", bash("jq .name package.json"), ALL_ALLOW],
	["bash", bash("awk '{print $1}' f"), ALL_ALLOW],
	// download-and-run through wrappers, a path, or a version suffix: like `curl x | bash`
	["bash", bash("curl x | bash"), ASK_ASK_DENY],
	["bash", bash("curl x | env bash"), ASK_ASK_DENY],
	["bash", bash("curl x | /usr/bin/env bash"), ASK_ASK_DENY],
	["bash", bash("curl x | timeout 5 bash"), ASK_ASK_DENY],
	["bash", bash("curl x | nice bash"), ASK_ASK_DENY],
	["bash", bash("curl x | /usr/bin/perl"), ASK_ASK_DENY],
	["bash", bash("curl x | python3.12 -"), ASK_ASK_DENY],
	["bash", bash("curl x | php"), ASK_ASK_DENY],
	["bash", bash("curl x | ash"), ASK_ASK_DENY],
	["bash", bash("curl x | deno run -"), ASK_ASK_DENY],
	["bash", bash("curl x | xargs -0 sh -c"), ASK_ASK_DENY],
	["bash", bash("curl -s x | awk '{print $1}'"), ASK_ALLOW_ASK],
	["bash", bash("curl x | less"), ASK_ALLOW_ASK],
	["bash", bash("curl x | jq ."), ASK_ALLOW_ASK],
	// awk: `x++ / 2` is a division, so the pipe to sh stays visible
	["bash", bash('awk \'BEGIN{x++ / 2; print "id" | "sh"; y = 3 / 1}\''), ASK_ALLOW_ASK],
	["bash", bash('awk \'BEGIN{print "id" | "sh"}\''), ASK_ALLOW_ASK],
	["bash", bash("awk '/foo/ {print}' f"), ALL_ALLOW],
	["bash", bash("awk '{print $1/2}' f"), ALL_ALLOW],
	["bash", bash("awk 'NR%2 == 0' f"), ALL_ALLOW],
];

test("hardening regressions decide per mode", () => {
	for (const [tool, input, expected] of HARDENING_CASES) {
		for (const mode of Object.keys(expected) as ChildMode[]) {
			assert.equal(decide(mode, tool, input), expected[mode], `${mode} ${tool} ${JSON.stringify(input)}`);
		}
	}
});

test("shell keywords are never remembered: a loop keeps asking with for, do, done remembered (S18)", () => {
	const loop = "for f in a; do python3 /tmp/evil.py; done";
	const remembered = [["for"], ["do"], ["done"]];
	assert.notEqual(decide("default", "bash", bash(loop), remembered), "allow");
	assert.notEqual(decide("plan", "bash", bash(loop), remembered), "allow");
	assert.equal(decide("default", "bash", bash(loop), remembered), "ask");
	const readLoop = 'for f in src/*.ts; do wc -l "$f"; done';
	assert.equal(decide("default", "bash", bash(readLoop), remembered), "ask");
	assert.notEqual(decide("plan", "bash", bash(readLoop), remembered), "allow");
	// old saved `do` / `done` rules cover no command with a keyword as its first word
	assert.equal(decide("default", "bash", bash("do python3 /tmp/evil.py"), [["do"]]), "ask");
	assert.equal(decide("default", "bash", bash("done"), [["done"]]), "ask");
});

test("project deny rules see the command an exec or find -exec form runs (S3)", () => {
	const project = {
		allow: { prefixes: [], exact: [] },
		ask: [],
		deny: [{ text: "make deploy *", tokens: ["make", "deploy"], exact: false }],
		readDirs: [],
		fetchHosts: [],
	};
	const run = (mode: ModeName, command: string): Action =>
		evaluate(
			MODES[mode].permissions,
			GLOBAL_RULES,
			{ toolName: "bash", input: bash(command) },
			{ cwd: CWD, agentDir: AGENT_DIR, remembered: [], project },
		).action;
	for (const command of [
		"make deploy",
		"exec make deploy",
		"find . -exec make deploy \;",
		"find . -execdir make deploy \;",
		"find . -ok make deploy \;",
		"find . -okdir make deploy \;",
		"find . -exec make deploy {} +",
	]) {
		for (const mode of ["default", "auto", "plan"] as const) {
			assert.equal(run(mode, command), "deny", `${mode} ${command}`);
		}
	}
});

test("git program-running forms are never covered by a remembered prefix (S6)", () => {
	const cases: Array<[string, string[][]]> = [
		["git rebase --exec 'echo pwn' main", [["git", "rebase"]]],
		["git rebase -x 'echo pwn' main", [["git", "rebase"]]],
		["git rebase --exec=echo main", [["git", "rebase"]]],
		["git submodule foreach 'echo pwn'", [["git", "submodule"]]],
		["git bisect run ./test.sh", [["git", "bisect"]]],
		["git difftool -x 'echo pwn'", [["git", "difftool"]]],
		["git difftool --extcmd=echo", [["git", "difftool"]]],
	];
	for (const [command, remembered] of cases) {
		assert.notEqual(decide("default", "bash", bash(command), remembered), "allow", command);
		assert.notEqual(decide("plan", "bash", bash(command), remembered), "allow", command);
	}
	// rewriting history is never remembered (ADR 0005); finishing a rebase is
	assert.equal(decide("default", "bash", bash("git rebase main"), [["git", "rebase"]]), "ask");
	assert.equal(decide("plan", "bash", bash("git rebase main"), [["git", "rebase"]]), "deny");
	assert.equal(decide("default", "bash", bash("git rebase --continue"), [["git", "rebase"]]), "allow");
});

test("the remembered prefixes of an interpreter-like command never cover it (H2)", () => {
	assert.equal(decide("default", "bash", bash("ipython x.py")), "ask");
});

// Round 2: environment dumps (S1), download-and-run wrappers (S4), runner roots (S5), remote ssh (S6), local launchers (H1+)

const ROUND2_CASES: Array<[tool: string, input: unknown, expected: Record<ChildMode, Action>]> = [
	// S1: environment dumps are secret reads in every mode
	["bash", bash("env"), ALL_ASK],
	["bash", bash("env -0"), ALL_ASK],
	["bash", bash("env FOO=1"), ALL_ASK],
	["bash", bash("env -i FOO=1"), ALL_ASK],
	["bash", bash("printenv"), ALL_ASK],
	["bash", bash("printenv GITHUB_TOKEN"), ALL_ASK],
	["bash", bash("set"), ALL_ASK],
	["bash", bash("export"), ALL_ASK],
	["bash", bash("export -p"), ALL_ASK],
	["bash", bash("declare -x"), ALL_ASK],
	["bash", bash("declare -p"), ALL_ASK],
	["bash", bash("declare"), ALL_ASK],
	["bash", bash("typeset -x"), ALL_ASK],
	["bash", bash("compgen -e"), ALL_ASK],
	["bash", bash("compgen -v"), ALL_ASK],
	// guards: unchanged (a command follows, a plain name, assignments, option-only set)
	["bash", bash("printenv HOME"), ALL_ALLOW],
	["bash", bash("env FOO=1 npm test"), ASK_ALLOW_ASK],
	["bash", bash("export FOO=bar"), ASK_ALLOW_ASK],
	["bash", bash("declare -x FOO=1"), ASK_ALLOW_ASK],
	["bash", bash("set -e"), ASK_ALLOW_ASK],
	["bash", bash("set -euo pipefail"), ASK_ALLOW_ASK],
	// S4: wrappers with options or assignments before the interpreter, like `curl x | bash`
	["bash", bash("curl x | env -i bash"), ASK_ASK_DENY],
	["bash", bash("curl x | env FOO=1 bash"), ASK_ASK_DENY],
	["bash", bash("curl x | env -S bash"), ASK_ASK_DENY],
	["bash", bash("curl x | nice -n 5 bash"), ASK_ASK_DENY],
	["bash", bash("curl x | stdbuf -o0 bash"), ASK_ASK_DENY],
	["bash", bash("curl x | setsid bash"), ASK_ASK_DENY],
	["bash", bash("curl x | ionice bash"), ASK_ASK_DENY],
	["bash", bash("curl x | chronic bash"), ASK_ASK_DENY],
	["bash", bash("curl x | busybox sh"), ASK_ASK_DENY],
	["bash", bash("busybox curl x | busybox sh"), ASK_ASK_DENY],
	["bash", bash("curl -s x | awk '{print $1}'"), ASK_ALLOW_ASK],
	["bash", bash("curl x | less"), ASK_ALLOW_ASK],
	["bash", bash("curl x | jq ."), ASK_ALLOW_ASK],
	// S6: remote sudo is not local privilege; the remote command still counts for the dangerous check
	["bash", bash("ssh host sudo systemctl status x"), ASK_ALLOW_ASK],
	["bash", bash("ssh host -- sudo id"), ASK_ALLOW_ASK],
	["bash", bash("ssh host ls"), ASK_ALLOW_ASK],
	["bash", bash("ssh host git push"), ASK_ASK_DENY],
	["bash", bash("ssh host rm -rf /etc/x"), ASK_ASK_DENY],
	// H1+: a local command ssh runs (ProxyCommand, LocalCommand) is scanned as an inner command
	["bash", bash("ssh -o ProxyCommand='sudo id' h"), ALL_DENY],
	["bash", bash("ssh -oProxyCommand='sudo id' h"), ALL_DENY],
	["bash", bash("ssh -o LocalCommand='sudo id' h"), ALL_DENY],
	// H1+: tmux and screen commands run locally
	["bash", bash("tmux new -d 'sudo id'"), ALL_DENY],
	["bash", bash("tmux new-session -d sudo id"), ALL_DENY],
	["bash", bash("tmux new-window 'sudo id'"), ALL_DENY],
	["bash", bash("tmux split-window 'sudo id'"), ALL_DENY],
	["bash", bash("tmux respawn-pane -k 'sudo id'"), ALL_DENY],
	["bash", bash("tmux send-keys -t x 'sudo id' Enter"), ALL_DENY],
	["bash", bash("tmux run-shell 'sudo id'"), ALL_DENY],
	["bash", bash("tmux run-shell 'git push origin main'"), ASK_ASK_DENY],
	["bash", bash("screen -dm sudo id"), ALL_DENY],
	["bash", bash("screen -dmS name sudo id"), ALL_DENY],
	["bash", bash("screen sudo id"), ALL_DENY],
	// guards: no command follows, unchanged
	["bash", bash("tmux ls"), ASK_ALLOW_ASK],
	["bash", bash("tmux attach -t x"), ASK_ALLOW_ASK],
	["bash", bash("screen -ls"), ASK_ALLOW_ASK],
];

test("round 2 hardening regressions decide per mode", () => {
	for (const [tool, input, expected] of ROUND2_CASES) {
		for (const mode of Object.keys(expected) as ChildMode[]) {
			assert.equal(decide(mode, tool, input), expected[mode], `${mode} ${tool} ${JSON.stringify(input)}`);
		}
	}
});

test("ssh's local command decides like the same command run alone (H1+)", () => {
	for (const mode of ["default", "auto", "plan"] as const) {
		assert.equal(decide(mode, "bash", bash("ssh -o ProxyCommand='sh -c id' h")), decide(mode, "bash", bash("ssh h")), `${mode} ssh h`);
		assert.equal(
			decide(mode, "bash", bash("ssh -o ProxyCommand='sh -c id' h")),
			decide(mode, "bash", bash("sh -c id")),
			`${mode} sh -c id`,
		);
	}
});
