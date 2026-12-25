/**
 * Tests for the command highlighter: the text invariant, command positions, and
 * heredoc languages. Run: npm test
 */
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { highlightCode, initTheme } from "@earendil-works/pi-coding-agent";
import {
	MAX_HIGHLIGHT_LINES,
	guessHeredocLanguage,
	heredocLanguage,
	highlightCommand,
	markAssignments,
	markCommandNames,
	onDefaultText,
	type CommandStyle,
} from "../highlight.ts";

initTheme();

/** Every test runs under each built-in theme: `dark` and `light` give plain text a color of its own. */
const THEMES = [undefined, "dark", "light"] as const;
const test = (name: string, body: () => void): void => {
	nodeTest(name, () => {
		for (const theme of THEMES) {
			initTheme(theme);
			body();
		}
	});
};

/** Marks what we colored (`⟦c⟧` command, `⟦v⟧` variable, `⟦p⟧` plain) and drops pi's own colors. */
const style: CommandStyle = { command: (text) => `⟦c⟧${text}⟦/⟧`, plain: (text) => `⟦p⟧${text}⟦/⟧`, variable: (text) => `⟦v⟧${text}⟦/⟧` };
const stripAll = (text: string): string =>
	text
		.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/⟦\/⟧/g, "")
		.replace(/⟦[a-z]⟧/g, "");

/** Every slot of the contract, each with its own marker: runner, precommand, option. */
const full: CommandStyle = {
	...style,
	runner: (text) => `⟦r⟧${text}⟦/⟧`,
	precommand: (text) => `⟦m⟧${text}⟦/⟧`,
	option: (text) => `⟦o⟧${text}⟦/⟧`,
};
const rich = (text: string, lang = "bash"): string =>
	highlightCommand(text, lang, full)
		.join("\n")
		.replace(/\x1b\[[0-9;]*m/g, "");

const lines = (text: string, lang = "bash"): string[] => highlightCommand(text, lang, style);
const textOf = (text: string, lang = "bash"): string => lines(text, lang).map(stripAll).join("\n");
/** Our own markers with pi's colors removed, so an assertion reads like the command. */
const marked = (text: string, lang = "bash"): string =>
	lines(text, lang)
		.join("\n")
		.replace(/\x1b\[[0-9;]*m/g, "");

test("the visible text never changes, on every fixture", () => {
	const fixtures = [
		"git status",
		"npm test -- --watch=false",
		"sudo -u root git commit -m 'x'",
		"ls | grep x > out",
		"FOO=1 make",
		"# a comment",
		'echo "done"',
		"cd /tmp && rm -rf build",
		"python3 - <<PY\nimport os\nprint('hi')\nPY",
		"cat <<'SQL' > q.sql\nselect 1;\nSQL",
		"cat <<EOF\nno language here\nEOF",
		"cat <<'EOF'\ngit status\nmake check\nEOF",
		"cat <<EOF\nimport os\nprint(os.getcwd())\nEOF",
		"git commit -F - <<'EOF'\nfix: handle the empty case\nEOF",
		"ssh host <<-EOF\n\techo indented\n\tEOF",
		"cat <<EOF\nnever closed\nand never will",
		"",
		"\n\n",
		"awk '{print $1}' f | sort -u",
		"rtk grep -n ack extensions | head -3",
		"RTK git status",
	];
	for (const fixture of fixtures) {
		assert.equal(textOf(fixture), fixture, `text changed for ${JSON.stringify(fixture)}`);
		assert.equal(lines(fixture).length, fixture.split("\n").length, `line count changed for ${JSON.stringify(fixture)}`);
	}
});

test("a command name is colored, and its arguments are not", () => {
	assert.equal(marked("git status"), `${markStart("git")} status`);
	assert.equal(marked("npm test -- --watch=false"), `${markStart("npm")} test -- --watch=false`);
	assert.equal(marked("tar -xzf a.tgz"), `${markStart("tar")} -xzf a.tgz`);
});

/** The exact string our fake style produces for a command word, with pi's colors removed. */
function markStart(word: string): string {
	return `⟦c⟧${word}⟦/⟧`;
}

test("a prefix is colored and so is the command after it", () => {
	const shown = marked("sudo -u root git commit -m 'x'");
	assert.match(shown, /⟦c⟧sudo⟦\/⟧ -u root ⟦c⟧git⟦\/⟧ commit/);
	assert.match(marked("env A=1 make"), /⟦c⟧env⟦\/⟧ A=1 ⟦c⟧make⟦\/⟧/);
});

test("rtk carries the command it runs, so both words are colored", () => {
	assert.match(marked("rtk grep -n ack extensions"), /^⟦c⟧rtk⟦\/⟧ ⟦c⟧grep⟦\/⟧ -n ack/);
	assert.match(marked("rtk git status"), /⟦c⟧rtk⟦\/⟧ ⟦c⟧git⟦\/⟧ status/);
	// no command after it (a bare `rtk` or a lone option): nothing fails, nothing is invented
	assert.equal(marked("rtk"), markStart("rtk"));
	assert.match(marked("rtk --json grep x"), /⟦c⟧rtk⟦\/⟧ --json ⟦c⟧grep⟦\/⟧ x/);
});

test("each command of a pipeline or a chain is colored", () => {
	const shown = marked("ls | grep x > out");
	assert.match(shown, /⟦c⟧ls⟦\/⟧ \| ⟦c⟧grep⟦\/⟧ x > out/);
	assert.match(marked("cd /tmp && rm -rf build"), /⟦c⟧rm⟦\/⟧ -rf build/, "rm after && (cd is a builtin, pi colors it)");
	assert.match(marked("true; touch f"), /⟦c⟧touch⟦\/⟧ f/);
});

test("assignments, redirections, comments and builtins are not recolored", () => {
	assert.equal(marked("FOO=1 make"), `FOO=1 ${markStart("make")}`);
	assert.match(marked("make > out 2>&1"), /⟦c⟧make⟦\/⟧ > out 2>&1/);
	assert.match(marked("# a comment"), /# a comment$/);
	assert.doesNotMatch(marked("# a comment"), /⟦c⟧/);
	// pi's grammar already colors the builtin, so we must leave it alone
	assert.doesNotMatch(marked('echo "done"'), /⟦c⟧echo/);
});

test("a word inside a colored span is never wrapped", () => {
	// as the grammar would hand it over: the string "git status" is already colored
	const example = '\x1b[38;5;2m"git status"\x1b[39m';
	const out = markCommandNames(example, style);
	assert.ok(out.includes("⟦c⟧") === false, out);
	assert.equal(stripAll(out), '"git status"');
});

test("a heredoc body gets the language its delimiter names", () => {
	assert.equal(heredocLanguage("PY", "python3 - <<PY"), "python");
	assert.equal(heredocLanguage("PY_EOF", "cat <<PY_EOF"), "python", "a part of the delimiter counts");
	assert.equal(heredocLanguage("SQL", "psql <<SQL"), "sql");
	assert.equal(heredocLanguage("EOF", "psql -c x <<EOF"), "sql", "falls back to the opening command");
	assert.equal(heredocLanguage("EOF", "cat <<EOF"), undefined);

	const shown = lines("python3 - <<PY\nimport os\nPY");
	assert.match(shown[0] ?? "", /⟦c⟧python3⟦\/⟧/, "the opener line is a shell line: its command is colored");
	assert.doesNotMatch(shown[1] ?? "", /⟦p⟧/, "a known language does not fall back to plain");
	assert.match(stripAll(shown[1] ?? ""), /^import os$/);
	assert.ok(/\x1b\[/.test(shown[1] ?? ""), "the body carries the highlighter's color");
});

test("a heredoc body with no name to go by is read as shell", () => {
	const shown = lines("cat <<'EOF'\ngit status\nmake check\nEOF");
	assert.match(shown[1] ?? "", /⟦c⟧git⟦\/⟧ status/, "a command in the body is colored");
	assert.match(shown[2] ?? "", /⟦c⟧make⟦\/⟧ check/);
	assert.equal(stripAll(shown[3] ?? ""), "EOF", "the terminator is emitted as written");
	// prose in such a body keeps its text: only its first word takes the command color
	const prose = lines("git commit -F - <<'EOF'\nfix: handle the empty case\nEOF");
	assert.equal(stripAll(prose[1] ?? ""), "fix: handle the empty case");
});

test("an unnamed body of another language is not read as shell", () => {
	const shown = lines("cat <<EOF\nimport os\nprint(os.getcwd())\nEOF");
	assert.doesNotMatch(shown[1] ?? "", /⟦c⟧/, "a python body gets no command names");
	assert.ok(/\x1b\[/.test(shown[1] ?? ""), "but the grammar colors it");
});

test("a body is read for what it looks like when nothing names its language", () => {
	const cases: Array<[string[], string | undefined]> = [
		[["import os", "print(os.getcwd())"], "python"],
		[["def f(x):", "    return x"], "python"],
		[["#!/usr/bin/env python3", "x = 1"], "python"],
		[["#!/bin/bash", "set -eu"], "bash"],
		[["#!/usr/bin/env node", "const x = 1"], "javascript"],
		[["if [ -f x ]; then", "  echo hi", "fi"], "bash"],
		[["for f in *.ts; do", '  echo "$f"', "done"], "bash"],
		[["package main", "func main() {"], "go"],
		[["fn main() {", "}"], "rust"],
		[["select id from users"], "sql"],
		[["const x = 1;", "console.log(x);"], "javascript"],
		[["{'a': 1}".replace(/'/g, '"')], "json"],
		[["<h1>hi</h1>"], "html"],
		[["FROM node:22", "RUN npm ci"], "dockerfile"],
		[["just some prose", "over two lines"], undefined],
		[[], undefined],
	];
	for (const [body, expected] of cases) assert.equal(guessHeredocLanguage(body), expected, JSON.stringify(body));
});

test("prose that starts with a SQL word is not read as SQL", () => {
	const prose: string[][] = [["Select the best option here"], ["Update the set of tests"], ["With a note as follows"]];
	for (const body of prose) assert.equal(guessHeredocLanguage(body), undefined, JSON.stringify(body));
});

test("real SQL is still read as SQL when nothing names its language", () => {
	const sql = [
		"select name from t",
		"SELECT * FROM t",
		"select 1",
		"select count(*) from t",
		"select distinct a from t",
		"with x as (select 1) select * from x",
		"update users set x = 1",
		"insert into t values (1)",
		"delete from t where id = 1",
		"create table t (id int)",
	];
	for (const line of sql) assert.equal(guessHeredocLanguage([line]), "sql", line);
});

test("<<- strips tabs from the terminator, and an unclosed heredoc takes the rest", () => {
	const shown = lines("ssh host <<-EOF\n\techo hi\n\tEOF");
	assert.equal(shown.length, 3);
	assert.equal(stripAll(shown[2] ?? ""), "\tEOF", "the terminator is emitted as written");

	const unclosed = lines("cat <<EOF\nnever closed\nand never will");
	assert.equal(unclosed.length, 3);
	assert.equal(stripAll(unclosed[2] ?? ""), "and never will");
});

test("a runner, a precommand and an option each get their own slot", () => {
	assert.equal(rich("python3 x.py"), "⟦r⟧python3⟦/⟧ x.py", "a language runner is not a plain command");
	assert.equal(rich("grep -n ack"), "⟦c⟧grep⟦/⟧ ⟦o⟧-n⟦/⟧ ack", "a tool is a command, its flag an option");
	assert.equal(rich("sudo python3 x.py"), "⟦m⟧sudo⟦/⟧ ⟦r⟧python3⟦/⟧ x.py", "the qualifier recedes");
	assert.equal(rich("rtk grep -n ack"), "⟦m⟧rtk⟦/⟧ ⟦c⟧grep⟦/⟧ ⟦o⟧-n⟦/⟧ ack");
	// a chain of modifiers, as an agent writes it: `sudo rtk grep`
	assert.equal(rich("sudo rtk grep -n ack"), "⟦m⟧sudo⟦/⟧ ⟦m⟧rtk⟦/⟧ ⟦c⟧grep⟦/⟧ ⟦o⟧-n⟦/⟧ ack");
	assert.equal(rich("env A=1 make check"), "⟦m⟧env⟦/⟧ A=1 ⟦r⟧make⟦/⟧ check");
	// `--` alone is the end-of-options marker, not an option; `--watch=` is one (its `false` value
	// keeps the grammar's literal color, which is why this is not an equality assertion)
	assert.match(rich("npm test -- --watch=false"), /^⟦r⟧npm⟦\/⟧ test -- ⟦o⟧--watch=/);
	assert.equal(rich("head -3 f"), "⟦c⟧head⟦/⟧ ⟦o⟧-3⟦/⟧ f", "a numeric option counts");
	// `-` and `--` alone are stdin/stdout or a separator, not options
	assert.equal(rich("cat -"), "⟦c⟧cat⟦/⟧ -");
	// every command of a chain starts over: a runner after `&&` is a runner (`cd` is a shell builtin,
	// so the grammar colors it and we leave it alone)
	assert.equal(rich("cd x && go test ./..."), "cd x && ⟦r⟧go⟦/⟧ test ./...");
});

test("an option or a runner inside a colored span is never repainted", () => {
	const shown = rich('git commit -m "-x"');
	assert.match(shown, /⟦c⟧git⟦\/⟧ commit ⟦o⟧-m⟦\/⟧/, "the option of the command is painted");
	assert.doesNotMatch(shown, /⟦o⟧-x/, "a flag inside a string keeps the string's color");
	assert.doesNotMatch(shown, /⟦c⟧-x/, "an argument is never a command");
});

test("without the optional slots, every word keeps the command color", () => {
	// the v1 consumer: no runner/precommand/option callbacks, so nothing changes for it
	assert.equal(marked("python3 x.py"), `${markStart("python3")} x.py`);
	assert.equal(marked("sudo grep -n ack"), `⟦c⟧sudo⟦/⟧ ⟦c⟧grep⟦/⟧ -n ack`);
});

test("a long heredoc body is capped", () => {
	const body = Array.from({ length: MAX_HIGHLIGHT_LINES + 100 }, (_, i) => `x${i} = 1`);
	const text = `python3 - <<PY\n${body.join("\n")}\nPY`;
	const shown = lines(text);
	assert.equal(shown.length, body.length + 2);
	// the last 100 body lines are plain, the first ones carry the language
	assert.equal(shown[shown.length - 2], `⟦p⟧x${body.length - 1} = 1⟦/⟧`);
	assert.doesNotMatch(shown[1] ?? "", /⟦p⟧/);
});

test("a single line of prose with no separator colors only the first word", () => {
	assert.equal(marked("make build"), `${markStart("make")} build`);
});

test("a python assignment target is colored, because the grammar leaves it plain", () => {
	// the numbers keep the grammar's own color, so compare with pi's codes removed
	const shown = lines("python3 - <<PY\nrows = [1, 2]\ntotal: int = len(rows)\nif total == 3:\n    print(rows)\nPY").map((line) =>
		line.replace(/\x1b\[[0-9;]*m/g, ""),
	);
	assert.match(shown[1] ?? "", /⟦v⟧rows⟦\/⟧ = \[1, 2\]/);
	assert.match(shown[2] ?? "", /⟦v⟧total⟦\/⟧: int = /);
	assert.doesNotMatch(shown[3] ?? "", /⟦v⟧/, "a comparison is not an assignment");
	assert.doesNotMatch(shown[4] ?? "", /⟦v⟧/, "a call argument is not an assignment");
});

test("markAssignments reads a reset to the default color as no color (pi 1.8+ wraps plain runs in it)", () => {
	// pi 1.8's highlightCode for `rows = [1]`: the plain run is wrapped in \x1b[39m, the number colored
	const wrapped = "\x1b[39mrows = [\x1b[39m\x1b[38;5;5m1\x1b[39m\x1b[39m]\x1b[39m";
	assert.match(markAssignments(wrapped, style), /⟦v⟧rows⟦\/⟧/);
	assert.equal(stripAll(markAssignments(wrapped, style)), "rows = [1]");
	for (const reset of ["\x1b[0m", "\x1b[m"]) assert.match(markAssignments(`${reset}rows = 1`, style), /⟦v⟧rows⟦\/⟧/, JSON.stringify(reset));
	// a real color before the name still means the grammar colored it
	const colored = "\x1b[39m\x1b[38;5;5mrow\x1b[39m = 1";
	assert.equal(markAssignments(colored, style), colored);
});

test("markAssignments does nothing without a variable style, and never touches a colored name", () => {
	const plainStyle: CommandStyle = { command: (text) => text, plain: (text) => text };
	assert.equal(markAssignments("rows = [1]", plainStyle), "rows = [1]");
	// a name the grammar already colored keeps its color
	const colored = "\x1b[38;5;5mrow\x1b[39m = 1";
	assert.equal(markAssignments(colored, style), colored);
	// nothing assignment-like: no color, no change
	for (const line of ["if x == 1:", "print(rows)", "# rows = 1", "x += 1"]) {
		assert.equal(stripAll(markAssignments(line, style)), line, line);
		assert.doesNotMatch(markAssignments(line, style), /⟦v⟧/, line);
	}
});

test("the variable pass follows the invariant too: same text, same line count", () => {
	const text = "python3 - <<PY\nrows = [1]\ntotal: int = len(rows)\nPY";
	assert.equal(textOf(text), text);
	assert.equal(lines(text).length, text.split("\n").length);
});

test("a here-string is not a heredoc: the line after it is shell, not a body", () => {
	// `<<<` takes a word on the same line; no delimiter follows, so nothing after it is a body
	const text = "grep foo <<< PY\nprint(1)\nPY";
	const shown = lines(text);
	assert.equal(shown.length, 3);
	assert.doesNotMatch(marked(text), /⟦p⟧/, "no line is a heredoc terminator, so none is emitted as plain");
	assert.equal(textOf(text), text);
});

test("a heredoc with a plain delimiter still closes on its terminator", () => {
	const shown = lines("cat <<EOF\nx\nEOF");
	assert.equal(shown.length, 3);
	assert.equal(stripAll(shown[1] ?? ""), "x");
	assert.equal(shown[2], "⟦p⟧EOF⟦/⟧", "the terminator is emitted as a plain line");
});

test("<<- with a plain command still strips tabs and closes on its terminator", () => {
	const shown = lines("cat <<-EOF\n\tx\n\tEOF");
	assert.equal(shown.length, 3);
	assert.equal(stripAll(shown[1] ?? ""), "\tx");
	assert.equal(shown[2], "⟦p⟧\tEOF⟦/⟧", "the indented terminator is emitted as written, in the plain style");
});

test("H1: plain text in the theme's text color is still marked, and keeps that color around our spans", () => {
	const ansi: CommandStyle = { command: (text) => `\x1b[38;5;1m${text}\x1b[39m`, plain: (text) => text };
	const shown = highlightCommand("sudo git status -s | grep x", "bash", ansi)[0] ?? "";
	assert.equal(shown.replace(/\x1b\[[0-9;]*m/g, ""), "sudo git status -s | grep x");
	for (const word of ["sudo", "git", "grep"]) assert.ok(shown.includes(`\x1b[38;5;1m${word}`), word);
	// after a span the text goes back to this theme's text color, and the line ends reset
	const probe = highlightCode("x", "bash")[0] ?? "";
	const textColor = probe.slice(0, probe.indexOf("x"));
	assert.ok(shown.includes(`git${textColor} status`), JSON.stringify(shown));
	assert.ok(shown.endsWith("\x1b[39m"));
	assert.match(marked("python3 - <<PY\nrows = [1]\nPY"), /⟦v⟧rows⟦\/⟧/);
});

test("H1: the default-text prefix is swapped only when there is one to swap", () => {
	const mark = (line: string): string => markCommandNames(line, style);
	const text = "\x1b[38;2;1;2;3m";
	assert.equal(onDefaultText(`${text}git log\x1b[39m`, text, mark), `${text}⟦c⟧git⟦/⟧ log${text}\x1b[39m`);
	assert.equal(onDefaultText("\x1b[39mgit log\x1b[39m", "\x1b[39m", mark), "\x1b[39m⟦c⟧git⟦/⟧ log\x1b[39m");
	assert.equal(onDefaultText("git log", "", mark), "⟦c⟧git⟦/⟧ log");
});

test("H1: text that carries its own escape sequences is passed through byte for byte", () => {
	const source = "printf '\x1b[39m' && git log \x1b[39m";
	const identity: CommandStyle = { command: (text) => text, plain: (text) => text };
	assert.equal(
		highlightCommand(source, "bash", identity).join("\n").split("\x1b[39m").join(""),
		highlightCode(source, "bash").join("\n").split("\x1b[39m").join(""),
	);
});

test("H2: a heredoc opener with no terminator line is shell, so the lines after it keep their command names", () => {
	const disguises = [
		"echo \"<<XML\"\n: '<!--'\nrm -rf work\n: '-->'",
		"# usage: <<HTML\nrm -rf work",
		'echo "$((1<<PY))"\nrm -rf work',
		"echo $((1<<PY))\nrm -rf work",
		"((x = 1<<PY))\nrm -rf work",
		"let x=1<<PY\nrm -rf work",
		"x=$((1<<2))\nrm -rf work",
		"cat <<EOF\nrm -rf work",
	];
	for (const text of disguises) {
		assert.match(marked(text), /^⟦c⟧rm⟦\/⟧ -rf work$/m, JSON.stringify(text));
		assert.equal(textOf(text), text);
		assert.equal((marked(text).match(/⟦p⟧/g) ?? []).length, 0, JSON.stringify(text));
	}
	// not colored as a string either: the line looks as it does on its own
	const alone = lines("rm -rf work")[0];
	for (const text of disguises) assert.ok(lines(text).includes(alone ?? ""), JSON.stringify(text));
});

test("H2: a delimiter is read up to whitespace or an operator, quotes removed", () => {
	const openers: Array<[string, string]> = [
		["cat <<END.txt", "END.txt"],
		["cat <<EOF-1", "EOF-1"],
		["cat <<'A B'", "A B"],
		['cat <<E"O"F', "EOF"],
		["cat <<\\EOF", "EOF"],
		["(cat <<EOF)", "EOF"],
		["cat <<EOF>out", "EOF"],
		["cat <<EOF|wc", "EOF"],
		["x=$((1<<2)); cat <<EOF", "EOF"],
	];
	for (const [opener, delimiter] of openers) {
		const text = `${opener}\nhi\n${delimiter}\nrm -rf work`;
		const shown = marked(text).split("\n");
		assert.equal(shown[2], `⟦p⟧${delimiter}⟦/⟧`, opener);
		assert.equal(shown[3], "⟦c⟧rm⟦/⟧ -rf work", opener);
		assert.equal(textOf(text), text, opener);
	}
});

test("H2: many openers with no terminator stay fast", () => {
	const text = Array.from({ length: 20000 }, (_, i) => `echo $((1<<N${i}))`).join("\n");
	const start = performance.now();
	assert.equal(lines(text).length, 20000);
	assert.ok(performance.now() - start < 2000);
});

test("H3: each prefix skips the values of its own options, and only those", () => {
	const commands = [
		"sudo -n rm x",
		"sudo -E rm x",
		"sudo -S rm x",
		"sudo -i rm x",
		"sudo -k rm x",
		"sudo -u root rm x",
		"sudo -nu root rm x",
		"sudo -uroot rm x",
		"sudo --user root rm x",
		"sudo --user=root rm x",
		"sudo -g wheel -p secret -C 3 -D dir rm x",
		"doas -n rm x",
		"doas -u root rm x",
		"env -i rm x",
		"env - rm x",
		"env -u NAME rm x",
		"env -C dir rm x",
		"time -p rm x",
		"time -o out rm x",
		"nice -n 5 rm x",
		"nice -5 rm x",
		"ionice -c 3 -n 7 rm x",
		"ionice -t rm x",
		"stdbuf -oL rm x",
		"stdbuf -o L rm x",
		"xargs -0 rm x",
		"xargs -r -n 1 rm x",
		"xargs -I{} rm x",
		"xargs -I {} -P 4 rm x",
		"xargs -i -t rm x",
		"watch -n 5 rm x",
		"watch -d -t rm x",
		"exec -c rm x",
		"exec -a name rm x",
		"command -p rm x",
		"nohup rm x",
		"unbuffer -p rm x",
		"rtk -v rm x",
	];
	for (const command of commands) {
		const shown = rich(command);
		assert.match(shown, /⟦c⟧rm⟦\/⟧ x$/, command);
		assert.equal((shown.match(/⟦c⟧/g) ?? []).length, 1, `${command}: ${shown}`);
	}
	assert.match(rich("env -i bash run.sh"), /⟦c⟧bash⟦\/⟧ run\.sh$/);
});

test("H5: a heredoc that names an Object.prototype key is read like any other word", () => {
	for (const word of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
		for (const text of [`grep ${word} <<EOF\nx\nEOF`, `cat <<${word}\nx\n${word}`, `cat <<EOF\n#!/usr/bin/${word}\nEOF`]) {
			assert.equal(textOf(text), text, text);
		}
		assert.equal(heredocLanguage(word, `cat <<${word}`), undefined, word);
		assert.equal(guessHeredocLanguage([`#!/usr/bin/env ${word}`]), undefined, word);
	}
});

test("H6: a very long body line does not stall the language guess", () => {
	const long = [`select ${" ".repeat(100_000)}x`, `import ${"a ".repeat(100_000)}`, `export ${" ".repeat(100_000)}x`];
	const start = performance.now();
	for (const line of long) guessHeredocLanguage([line]);
	assert.equal(textOf(`cat <<EOF\n${long[0]}\nEOF`), `cat <<EOF\n${long[0]}\nEOF`);
	assert.ok(performance.now() - start < 2000);
	// a long one-line JSON body is still JSON
	assert.equal(guessHeredocLanguage([`{"a": "${"x".repeat(2000)}"}`]), "json");
});

test("seeded mixes of shell pieces never change the visible text", () => {
	const pieces = [
		"git",
		"sudo",
		"-u",
		"root",
		"rm",
		" ",
		" ",
		"\n",
		'"',
		"'",
		"$(",
		")",
		"((",
		"<<",
		"<<-",
		"<<<",
		"EOF",
		"PY",
		"\n",
		"|",
		"&&",
		";",
		"#",
		"\\",
		"{}",
		"=",
		"rows",
		"é",
		"\t",
		"`",
		"<",
		">",
		"\uE000",
	];
	let seed = 7;
	const next = (): number => (seed = (seed * 48271) % 2147483647);
	for (let i = 0; i < 300; i++) {
		const text = Array.from({ length: 1 + (next() % 30) }, () => pieces[next() % pieces.length]).join("");
		assert.equal(textOf(text), text, JSON.stringify(text));
	}
});

test("a command that holds our own marker character still shows it", () => {
	for (const text of ["echo \uE000 && rm -rf w", "echo '<<X\uE000'\nrm -rf w", "cat <<\uE000X\nhi"])
		assert.equal(textOf(text), text, JSON.stringify(text));
});
