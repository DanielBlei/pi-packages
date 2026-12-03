/**
 * The tokenizer, heredocs and canonical form.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlyBlockers, isReadOnlyCommand } from "../../extensions/bash/verdict.ts";
import { isPrivilegedCommand } from "../../extensions/bash/scan.ts";
import { isDangerousCommand } from "../../extensions/bash/write-judge.ts";
import { deriveCommandPrefixes, isCoveredByPrefixes } from "../../extensions/bash/prefix-grants.ts";
import { maskCommitHeredocs } from "../../extensions/bash/prefix.ts";
import { tokenize } from "../../extensions/bash/tokenizer.ts";
import { CWD, CTX, MUST_REJECT, MUST_ALLOW } from "../mocks/command-context.ts";

test("every rejected command gets a reason; read-only ones none", () => {
	for (const command of MUST_REJECT) {
		assert.ok(readOnlyBlockers(command, CWD).length > 0, `no reason for: ${JSON.stringify(command.slice(0, 80))}`);
	}
	for (const command of MUST_ALLOW) {
		assert.deepEqual(readOnlyBlockers(command, CWD), [], `reason for read-only: ${JSON.stringify(command)}`);
	}
});

test("reasons name what isn't read-only", () => {
	const cases: Array<[command: string, reason: RegExp]> = [
		["git log $(git merge-base HEAD main)..HEAD", /command substitution/],
		["git log | awk 'BEGIN{system(\"id\")}'", /`awk` program runs a command/],
		["git log | sed -i x", /`sed -i` edits files in place/],
		["rtk grep foo *.ts", /`rtk grep` has an unquoted glob .*`\*\.ts`/],
		["find src -name x*", /`find` has an unquoted glob/],
		["for f in a b; do echo $f; done", /shell loop/],
		["git push origin main", /`git push` isn't a read-only git command/],
		["git stash pop", /`git stash pop` can change the repository/],
		["rtk git commit -m x", /^`git commit` isn't a read-only git command/],
		["git -C /tmp log", /`git -C` points git outside the working directory/],
		["git -c core.pager=x log", /`git -c` can make git run programs/],
		["rtk tsc --noEmit", /^`tsc` isn't on the read-only list/],
		["npm test", /`npm test` isn't a read-only npm command/],
		["FOO=1 ls", /sets `FOO=…`.*literal lowercase variable used later in the same command/],
		["sort -o out.txt in.txt", /`sort -o` writes `out.txt`/],
		["echo hi > out.txt", /writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)/],
		["cat <<EOF\n$x\nEOF", /heredoc or input redirect/],
		["node script.js", /`node` runs code/],
		["cd .. && ls", /`cd` leaves the working directory/],
	];
	for (const [command, reason] of cases) {
		assert.match(readOnlyBlockers(command, CWD).join("; "), reason, command);
	}
	// parts covered by remembered prefixes aren't blamed
	assert.deepEqual(readOnlyBlockers("npm test && awk 'BEGIN{print > \"/tmp/x\"}'", CWD, 3, [["npm", "test"]]), [
		"`awk` program writes to a file",
	]);
	// distinct reasons, capped
	assert.deepEqual(
		readOnlyBlockers("awk 'BEGIN{getline}'; awk 'BEGIN{system(1)}'; gawk 'BEGIN{system(1)}'; perl a; ruby b", CWD).length,
		3,
	);
	assert.equal(readOnlyBlockers("awk 'BEGIN{getline}'; awk 'BEGIN{getline}'", CWD).length, 1);
});

test("unquoted heredoc and here-string bodies run their substitutions", () => {
	// unquoted delimiter: $(...) and backticks in the body execute
	assert.equal(isPrivilegedCommand("cat <<EOF\n$(sudo id)\nEOF"), true);
	assert.equal(isPrivilegedCommand("cat <<-EOF\n\t`sudo id`\nEOF"), true);
	assert.equal(isPrivilegedCommand("cat <<EOF\nhome is ${HOME:-$(sudo id)}\nEOF"), true);
	assert.equal(isPrivilegedCommand("cat <<EOF\n$(echo $(sudo id))\nEOF"), true);
	assert.equal(isDangerousCommand('git commit -m "$(cat <<EOF\n`git push --force`\nEOF\n)"', CTX), true);
	assert.equal(isDangerousCommand("cat <<EOF\n$(git push origin main)\nEOF", CTX), true);
	// unterminated substitution fails closed
	assert.equal(isPrivilegedCommand("cat <<EOF\n$(sudo id\nEOF"), true);
	assert.equal(isPrivilegedCommand("cat <<EOF\n`sudo id\nEOF"), true);
	// never read-only
	assert.equal(isReadOnlyCommand("cat <<EOF\n$(ls)\nEOF", CWD), false);
	assert.equal(isReadOnlyCommand("cat <<< $(ls)", CWD), false);

	// quoted delimiter (any form): literal data
	for (const op of ["<<'EOF'", '<<"EOF"', "<<\\EOF", "<<-'EOF'"]) {
		assert.equal(isPrivilegedCommand(`cat ${op}\n$(sudo id)\n\`sudo id\`\nEOF`), false, op);
		assert.equal(isDangerousCommand(`cat ${op}\n$(git push --force)\nEOF`, CTX), false, op);
	}
	assert.equal(isDangerousCommand("git commit -m \"$(cat <<'EOF'\n`git push --force`\nEOF\n)\"", CTX), false);
	// plain unquoted text and $VAR are still data
	assert.equal(isPrivilegedCommand("cat <<EOF\nplease use sudo $HOME\nEOF"), false);
	assert.equal(isDangerousCommand("cat <<EOF\nline\nEOF", CTX), false);
	// escaped openers are literal
	assert.equal(isPrivilegedCommand("cat <<EOF\n\\$(sudo id)\nEOF"), false);
	// still scanned when a shell reads the body
	assert.equal(isPrivilegedCommand("bash <<'EOF'\nsudo id\nEOF"), true);

	// here-strings: expand unless single-quoted
	assert.equal(isPrivilegedCommand('cat <<< "$(sudo id)"'), true);
	assert.equal(isPrivilegedCommand("cat <<< $(sudo id)"), true);
	assert.equal(isPrivilegedCommand("cat <<< `sudo id`"), true);
	assert.equal(isDangerousCommand('cat <<< "$(git push --force)"', CTX), true);
	assert.equal(isPrivilegedCommand("cat <<< '$(sudo id)'"), false);
	assert.equal(isPrivilegedCommand('cat <<< "hello sudo"'), false);
});

test("commit/PR heredoc bodies are data for analysis", () => {
	const msg = "fix: thing\n\n$(sudo not-run) `x`\nmore";
	const commit = `git add . && git commit -m "$(cat <<'EOF'\n${msg}\nEOF\n)"`;
	assert.deepEqual(deriveCommandPrefixes(commit, CTX), [
		["git", "add"],
		["git", "commit"],
	]);
	assert.equal(
		isCoveredByPrefixes(
			commit,
			[
				["git", "add"],
				["git", "commit"],
			],
			CWD,
		),
		true,
	);
	assert.equal(isCoveredByPrefixes(commit, [["git", "add"]], CWD), false);
	assert.deepEqual(readOnlyBlockers(commit, CWD, 3, [["git", "add"]]), ["`git commit` isn't a read-only git command"]);
	assert.deepEqual(readOnlyBlockers(commit, CWD, 3), [
		"`git add` isn't a read-only git command",
		"`git commit` isn't a read-only git command",
	]);
	assert.equal(maskCommitHeredocs(commit), "git add . && git commit -m '<heredoc>'");
	// variants: <<-, double-quoted and backslash delimiters, rtk, gh --body=, chaining after
	for (const op of ["<<-'EOF'", '<<"EOF"', "<<\\EOF", "<<'EOF'"]) {
		const c = `git commit -m "$(cat ${op}\nbody\nEOF\n)"`;
		assert.deepEqual(deriveCommandPrefixes(c, CTX), [["git", "commit"]], op);
	}
	assert.deepEqual(deriveCommandPrefixes("git commit -m \"$(cat <<-'EOF'\n\tbody\n\tEOF\n)\"", CTX), [["git", "commit"]]);
	assert.deepEqual(deriveCommandPrefixes(`rtk git commit -m "$(cat <<'EOF'\nx\nEOF\n)"`, CTX), [["git", "commit"]]);
	assert.deepEqual(deriveCommandPrefixes(`gh pr create --title t --body "$(cat <<'EOF'\n## Summary\n- x\nEOF\n)"`, CTX), [
		["gh", "pr", "create"],
	]);
	assert.deepEqual(deriveCommandPrefixes(`gh pr create --body="$(cat <<'EOF'\nx\nEOF\n)"`, CTX), [["gh", "pr", "create"]]);
	assert.deepEqual(deriveCommandPrefixes(`git commit -m "$(cat <<'EOF'\nx\nEOF)"`.replace("EOF)", "EOF\n)"), CTX), [["git", "commit"]]);
	assert.deepEqual(deriveCommandPrefixes(`git commit -m "$(cat <<'EOF'\nx\nEOF\n)" && git status`, CTX), [["git", "commit"]]);

	// not replaced: unquoted delimiter
	assert.equal(deriveCommandPrefixes(`git commit -m "$(cat <<EOF\nx\nEOF\n)"`, CTX), undefined);
	assert.equal(maskCommitHeredocs(`git commit -m "$(cat <<EOF\nx\nEOF\n)"`), `git commit -m "$(cat <<EOF\nx\nEOF\n)"`);
	// an early line equal to the delimiter, with more commands before `)`
	const early = `git commit -m "$(cat <<'EOF'\nx\nEOF\nsudo id\nEOF\n)"`;
	assert.equal(deriveCommandPrefixes(early, CTX), undefined);
	assert.equal(maskCommitHeredocs(early), early);
	// other deviations
	for (const bad of [
		`git commit -m "$(cat <<'EOF' | bash\nx\nEOF\n)"`,
		`git commit -m "$(cat -n <<'EOF'\nx\nEOF\n)"`,
		`git commit -m "$(tee <<'EOF'\nx\nEOF\n)"`,
		`git commit -m "$(cat <<'EOF'\nx\nEOF\n) tail"`,
		`git commit -m "$(cat <<'EOF'\nx\nEOF\n)"x`,
		`git commit -m x"$(cat <<'EOF'\nx\nEOF\n)"`,
		`git commit -m "$(cat <<'EOF'\nx\n EOF\n)"`, // indented terminator without <<-
		`git commit -m "$(cat <<'EOF'\nx"`, // unterminated
		`git commit -m '"$(cat <<'EOF'\nx\nEOF\n)"'`, // inside single quotes
		`bash -c "$(cat <<'EOF'\nsudo id\nEOF\n)"`, // a script, not a message
		`echo "$(cat <<'EOF'\nx\nEOF\n)"`,
	]) {
		assert.equal(maskCommitHeredocs(bad), bad, bad);
	}
	// the scanners still see the original text (Phase A behaviour)
	assert.equal(isPrivilegedCommand(`git commit -m "$(cat <<EOF\n$(sudo id)\nEOF\n)"`), true);
	assert.equal(isDangerousCommand(`git commit -m "$(cat <<EOF\n\`git push --force\`\nEOF\n)"`, CTX), true);
	assert.equal(isPrivilegedCommand(commit), false);
});

test("tokenize joins a backslash-newline continuation and reads $'…' and $\"…\" like plain quotes", () => {
	const argv = (command: string) => tokenize(command)?.map((s) => s.argv);
	assert.deepEqual(argv("git \\\npush"), [["git", "push"]]);
	assert.deepEqual(argv("su\\\ndo id"), [["sudo", "id"]]);
	assert.deepEqual(argv("git \\\n\\\n--no-verify"), [["git", "--no-verify"]]);
	assert.deepEqual(argv("cat $'.env'"), [["cat", ".env"]]);
	assert.deepEqual(argv('cat $".env"'), [["cat", ".env"]]);
	assert.deepEqual(argv("echo '\\\n'"), [["echo", "\\\n"]], "single quotes keep the backslash and newline");
	assert.deepEqual(argv("echo \\\\\nls"), [["echo", "\\"], ["ls"]], "escaped backslash, then a real newline");
});

test("a comment or blank line is not a command, and what follows it is judged", () => {
	const cwd = process.cwd();
	for (const command of ["# look around\nls", "ls\n# then\n\ncat README.md", "# a; rm -rf x\nls", "ls;  # trailing\nls"]) {
		assert.equal(isReadOnlyCommand(command, cwd), true, JSON.stringify(command));
	}
	// bash does not continue a comment line with a backslash: the next line runs
	for (const command of ["# c\nrm -rf build", "ls # c \\\nrm -rf build", "# c \\\nrm -rf build", "> out.txt\nls"]) {
		assert.equal(isReadOnlyCommand(command, cwd), false, JSON.stringify(command));
	}
});
