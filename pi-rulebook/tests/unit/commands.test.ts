/** Which commands a shell line runs (docs/adr/0002-rules-and-evidence.md, RB-36). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { commandsIn } from "../../extensions/commands.ts";

const commits = (line: string): boolean => commandsIn(line).some(({ text }) => /^git commit\b/.test(text));

const RUNS = [
	"git commit -m x",
	"git add . && git commit -m x | tail -2",
	"git commit -m x || true",
	"git commit -m x &",
	"npm test; git commit -m x; echo $?",
	"echo start\ngit commit -m x",
	"(cd sub && git commit -m x)",
	"{ git commit -m x; }",
	"if npm test; then git commit -m x; fi",
	"for d in a b; do git -C $d commit -m x; done",
	"! git commit -m x",
	"git -C dir commit -m x",
	"git -c user.name=x --no-pager commit -m x",
	"git --git-dir=.git commit -m x",
	"/usr/bin/git commit -m x",
	"rtk git commit -m x",
	"sudo -u me git commit -m x",
	"GIT_EDITOR=true timeout 10 git commit",
	"bash -c 'git commit -m x'",
	"bash -lc \"cd a && git commit -m 'x'\"",
	"eval 'git commit -m x'",
	"echo $(git commit -m x)",
	'echo "done: $(git commit -m x)"',
	"echo `git commit -m x`",
	"diff <(git commit -m x) b",
	"git commit -s -F - <<'EOF'\nfix: don't break (this\nEOF",
	"git commit -m \"$(cat <<'EOF'\nfix: don't break (this\n\nmore\nEOF\n)\"",
	"cat <<EOF > note\ntext\nEOF\ngit commit -m x",
	"bash <<'EOF'\ngit commit -m x\nEOF",
	"git commit -F - <<-EOF\n\tfix\n\tEOF",
	"# don't worry\ngit commit -m x",
	"git commit -m $((1<<2))",
	'git commit -F - <<< "fix"',
	"git commit -m 'costs $(5) < `6`'",
	"git commit -m 'never closed",
	// bash rejects it too: a line that cannot be read counts when in doubt
	'echo "never closed; git commit',
	"git \\\n commit -m x",
	"bash <<'EOF'\ngit commit -m x\necho $'it\\'s'\nEOF",
	"bash <<'EOF'\ngit commit -m x\necho it's\nEOF",
	"((x = 1<<2))\ngit commit -m x",
	"for ((i = 0; i < 1<<2; i++)); do git commit -m x; done",
	"((git commit -m x); ls)",
	"echo $((git commit -m x); ls)",
	"(( $(git commit -m x) ))",
	"cat <<EOF\n$(git commit -m x)\nEOF",
	"cat <<EOF\nit's \"`git commit -m x`\nEOF",
	'bash -ce "git commit -m x"',
	'bash -cx "git commit -m x"',
	"bash -c -- 'git commit -m x'",
	"sh -e -c -x 'git commit -m x'",
	'bash <<< "git commit -m x"',
	"sudo sh -e <<<'git commit -m x'",
];
const MENTIONS = [
	"echo git commit",
	"echo 'run git commit -m x next'",
	'echo "then; git commit"',
	"grep -rn 'git commit' docs",
	"cat <<'EOF' > plan.md\n1. test\ngit commit -m x\nEOF",
	"cat > notes.md <<EOF\nDo not run:\ngit commit\nEOF\nls",
	"echo '$(git commit -m x)'",
	"cat <<'EOF'\n$(git commit -m x)\nEOF",
	"cat <<\\EOF\n$(git commit -m x)\nEOF",
	"cat <<EOF\nit's \\$(git commit -m x)\ngit commit\nEOF",
	'echo "\\$(git commit -m x)"',
	"ls # git commit",
	"# git commit -m x",
	"git log --grep commit",
	"git status",
	"git commit-graph write",
	"pi -p 'No git write command: no git commit or push'",
	'cat <<< "git commit -m x"',
	'grep commit <<< "git commit -m x"',
	'bash run.sh <<< "git commit -m x"',
	"bash -cx 'echo git commit'",
	'bash <<< "echo git commit"',
	"",
];

describe("RB-36: a line that runs the command", () => {
	for (const line of RUNS) it(JSON.stringify(line), () => assert.equal(commits(line), true, JSON.stringify(commandsIn(line))));
});
describe("RB-36: a line that only mentions it", () => {
	for (const line of MENTIONS)
		it(JSON.stringify(line), () =>
			assert.equal(
				commandsIn(line).some(({ text }) => /^git commit(?!-)\b/.test(text)),
				false,
				JSON.stringify(commandsIn(line)),
			),
		);
});

it("an argument of several words is left out of the outline, which except reads", () => {
	const outlines = (line: string): string[] => commandsIn(line).map(({ outline }) => outline);
	assert.deepEqual(outlines("git commit --dry-run -m 'once you ask'"), ["git commit --dry-run -m _"]);
	assert.deepEqual(outlines('git commit --message="once you ask"'), ["git commit _"]);
});
