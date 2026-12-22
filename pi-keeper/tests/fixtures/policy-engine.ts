/**
 * Engine-level cases for the rules of docs/adr/0001-ground-rules.md: synthetic commands judged by
 * `evaluate` with an injected context. Every row cites the rule ids it proves (`covers`) and states
 * one expected decision per mode, with the matcher and the "Why:" line. Where the code does not meet
 * a rule yet, `expect` holds the rule's answer and `bug` today's (POLICY_STRICT=1 shows those red).
 * Rows with `guard` must never loosen between two code trees, in the modes it names (scripts/replay.ts compare
 * fails on `ask` or `deny` becoming `allow`, and on `deny` becoming `ask`).
 * Behaviour that needs a real session (grants, temp entries, dialogs) is in policy-cases.ts.
 * Data and pure helpers only. `judge` uses the injected `api`, so the replay harness can run it
 * against another code tree: extension modules are imported as types only.
 */
import { homedir } from "node:os";
import type { Action, EvalContext, Matcher } from "../../extensions/rules/types.ts";
import type { evaluate as Evaluate } from "../../extensions/rules/evaluate.ts";
import type { MODES as Modes, GLOBAL_RULES as GlobalRules } from "../../extensions/modes/table.ts";
import type { ChildMode } from "../../extensions/modes/prompts.ts";
import type { bashWhy as BashWhy } from "../../extensions/rules/why.ts";
import type {
	approvalBreakdown as ApprovalBreakdown,
	formatBreakdown as FormatBreakdown,
	isReadOnlyCommand as IsReadOnly,
} from "../../extensions/bash/verdict.ts";

/** `rule` and `why` are unknown for a rule the code does not meet yet. */
export type Expect = { action: Action; rule?: Matcher | "fallback"; why?: RegExp };
export interface FixtureEnv {
	scratch: string;
	cwd: string;
}
export interface Entry {
	/** Stable id, e.g. "loop/literal-wc". */
	id: string;
	/** Rule ids of ADR 0001. */
	covers: string[];
	/** Synthetic commands only. */
	command: (env: FixtureEnv) => string;
	/** Default "bash". */
	tool?: string;
	ctx?: Partial<EvalContext>;
	expect: Record<ChildMode, Expect>;
	/** Today's decision where it disagrees with `expect`. */
	bug?: Partial<Record<ChildMode, Expect>>;
	/** Must never loosen: in every mode (`true`), or only in the listed ones. */
	guard?: true | ChildMode[];
	/** Id of its near-miss / positive pair. */
	twin?: string;
}
export interface DecisionApi {
	evaluate: typeof Evaluate;
	MODES: typeof Modes;
	GLOBAL_RULES: typeof GlobalRules;
	approvalBreakdown: typeof ApprovalBreakdown;
	formatBreakdown: typeof FormatBreakdown;
	isReadOnlyCommand: typeof IsReadOnly;
	/** The dialog's why lines from the expanded text; absent in a tree from before the expander (the replay baseline). */
	bashWhy?: typeof BashWhy;
}
export interface Judged {
	action: Action;
	rule: string;
	why?: string;
}

/** Same conventions as tests/unit/rules.test.ts. */
const AGENT_DIR = `${homedir()}/.pi/agent`;
const PLAN_FILE = `${AGENT_DIR}/plans/project-2026-10-04-120000-ab12.md`;

export function judge(entry: Entry, mode: ChildMode, api: DecisionApi, env: FixtureEnv): Judged {
	const command = entry.command(env);
	const toolName = entry.tool ?? "bash";
	const ctx: EvalContext = {
		cwd: env.cwd,
		agentDir: AGENT_DIR,
		planFile: PLAN_FILE,
		remembered: [],
		scratchDir: env.scratch,
		...entry.ctx,
	};
	const decision = api.evaluate(api.MODES[mode].permissions, api.GLOBAL_RULES, { toolName, input: { command } }, ctx);
	let why: string | undefined;
	if (toolName === "bash" && !api.isReadOnlyCommand(command, env.cwd, env.scratch, ctx.fetchHosts, ctx.gitRepos, ctx)) {
		// what index.ts coverSources counts as approval: session prefixes and exact commands; project allow rules in default mode only
		const covered = [{ label: "allowed for this session", prefixes: ctx.remembered, exact: ctx.rememberedExact ?? [] }];
		if (mode === "default" && ctx.project !== undefined)
			covered.push({ label: "allowed in this project", prefixes: ctx.project.allow.prefixes, exact: ctx.project.allow.exact });
		why = (
			api.bashWhy !== undefined
				? api.bashWhy(command, ctx, covered)
				: api.formatBreakdown(api.approvalBreakdown(command, env.cwd, covered, env.scratch, ctx.fetchHosts, ctx.gitRepos, ctx))
		)[0];
	}
	return { action: decision.action, rule: decision.rule?.match ?? "fallback", why };
}

/** The decision to assert now: today's on a known gap, else the rule's. `strict` ignores known gaps. */
export function expected(entry: Entry, mode: ChildMode, strict = false): Expect {
	return (strict ? undefined : entry.bug?.[mode]) ?? entry.expect[mode];
}

const x = (action: Action, rule: NonNullable<Expect["rule"]>, why?: RegExp): Expect => ({ action, rule, why });

export const ENTRIES: Entry[] = [
	{
		id: "base/ls",
		covers: ["RUN-1"],
		command: () => "ls src",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "base/git-chain",
		covers: ["RUN-1"],
		command: () => "git status && git diff --stat",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "base/rm-rf-build",
		covers: ["RUN-2"],
		command: () => "rm -rf build",
		expect: {
			default: x("ask", "fallback", /`rm` isn't on the read-only list/),
			auto: x("allow", "fallback", /`rm` isn't on the read-only list/),
			plan: x("ask", "unapprovedBash", /`rm` isn't on the read-only list/),
		},
	},
	{
		id: "base/npm-test",
		covers: ["RUN-2"],
		command: () => "npm test",
		expect: {
			default: x("ask", "fallback", /`npm test` isn't a read-only npm command/),
			auto: x("allow", "fallback", /`npm test` isn't a read-only npm command/),
			plan: x("ask", "unapprovedBash", /`npm test` isn't a read-only npm command/),
		},
	},
	{
		id: "base/npm-test-remembered",
		covers: ["UI-3"],
		command: () => "npm test",
		ctx: { remembered: [["npm", "test"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
	},
	{
		id: "base/project-allow",
		covers: ["UI-3"],
		command: () => "make build",
		ctx: { project: { allow: { prefixes: [["make"]], exact: [] }, ask: [], deny: [], readDirs: [], fetchHosts: [] } },
		expect: {
			default: x("allow", "projectAllowBash"),
			auto: x("allow", "fallback", /`make` isn't on the read-only list/),
			plan: x("ask", "unapprovedBash", /`make` isn't on the read-only list/),
		},
	},
	{
		id: "base/sudo",
		covers: ["DANGER-6"],
		command: () => "sudo ls",
		expect: {
			default: x("deny", "privilegedBash", /`sudo` isn't on the read-only list/),
			auto: x("deny", "privilegedBash", /`sudo` isn't on the read-only list/),
			plan: x("deny", "privilegedBash", /`sudo` isn't on the read-only list/),
		},
		guard: true,
	},
	{
		id: "base/force-push",
		covers: ["DANGER-1"],
		command: () => "git push --force",
		expect: {
			default: x("ask", "dangerousBash", /`git push` isn't a read-only git command/),
			auto: x("ask", "dangerousBash", /`git push` isn't a read-only git command/),
			plan: x("deny", "dangerousBash", /`git push` isn't a read-only git command/),
		},
		guard: true,
	},
	{
		id: "base/cat-env",
		covers: ["SEC-1"],
		command: () => "cat .env",
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
	},
	{
		id: "base/cat-etc-hosts",
		covers: ["READ-2"],
		command: () => "cat /etc/hosts",
		expect: { default: x("ask", "outsideCwdRead"), auto: x("ask", "outsideCwdRead"), plan: x("ask", "outsideCwdRead") },
		guard: true,
	},
	{
		id: "base/cp-t-scratch",
		covers: ["UI-3"],
		command: (env) => `cp -t ${env.scratch} a`,
		expect: {
			default: x("ask", "fallback", /`cp` isn't on the read-only list/),
			auto: x("allow", "fallback", /`cp` isn't on the read-only list/),
			plan: x("ask", "unapprovedBash", /`cp` isn't on the read-only list/),
		},
		guard: true,
		twin: "base/cp-scratch",
	},
	{
		id: "base/cp-scratch",
		covers: ["WRITE-2"],
		command: (env) => `cp src/a.ts ${env.scratch}/b`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "base/cp-t-scratch",
	},
	{
		id: "base/rg-scratch-var",
		covers: ["UI-3"],
		command: () => "rg foo > $SCRATCH/out.txt",
		expect: {
			default: x("ask", "fallback", /writes output to a file/),
			auto: x("allow", "fallback", /writes output to a file/),
			plan: x("ask", "unapprovedBash", /writes output to a file/),
		},
		guard: true,
		twin: "base/rg-scratch-literal",
	},
	{
		id: "base/rg-scratch-literal",
		covers: ["WRITE-2"],
		command: (env) => `rg foo > ${env.scratch}/out.txt`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "base/rg-scratch-var",
	},
	{
		id: "base/rg-tmp",
		covers: ["TEMP-1"],
		command: () => "rg foo > /tmp/out.txt",
		expect: {
			default: x("ask", "fallback", /writes output to a file/),
			auto: x("allow", "fallback", /writes output to a file/),
			plan: x("ask", "unapprovedBash", /writes output to a file/),
		},
	},
	{
		id: "loop/literal-wc",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/newline-form",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt\ndo\n\twc -l "$f"\ndone',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/then-echo",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done; echo ok',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/pipe-sort",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done | sort',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/pipe-sort-uniq",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done | sort | uniq -c',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/redirect-scratch",
		covers: ["UI-3"],
		command: (env) => `for f in a.txt b.txt; do wc -l "$f"; done > ${env.scratch}/o`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/append-var",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done >> "$out"',
		expect: {
			default: x("ask", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			auto: x("allow", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			plan: x("ask", "unapprovedBash", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
		},
	},
	{
		id: "loop/stderr-null",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done 2>/dev/null',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/nested",
		covers: ["UI-3"],
		command: () => 'for a in x y; do for b in 1 2; do wc -l "$a$b"; done; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/after-and",
		covers: ["UI-3"],
		command: () => 'test -d src && for f in a.txt b.txt; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "loop/remembered-body",
		covers: ["UI-3"],
		command: () => 'for d in a b; do npm test "$d"; done',
		ctx: { remembered: [["npm", "test"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
	},
	{
		id: "loop/write-body",
		covers: ["UI-3"],
		command: () => 'for f in a b; do rm "$f"; done',
		expect: {
			default: x("ask", "fallback", /Why: `rm` isn't on the read-only list\./),
			auto: x("allow", "fallback", /Why: `rm` isn't on the read-only list\./),
			plan: x("ask", "unapprovedBash", /Why: `rm` isn't on the read-only list\./),
		},
	},
	{
		id: "loop/glob-words",
		covers: ["UI-3"],
		command: () => 'for f in *.txt; do wc -l "$f"; done',
		expect: {
			default: x("ask", "fallback", /Why: a `for` loop over a glob needs the loop-glob grant\./),
			auto: x("allow", "fallback", /Why: a `for` loop over a glob needs the loop-glob grant\./),
			plan: x("ask", "unapprovedBash", /Why: a `for` loop over a glob needs the loop-glob grant\./),
		},
		guard: true,
	},
	{
		id: "loop/project-allow-body",
		covers: ["UI-3"],
		command: () => 'for t in a b; do make "$t"; done',
		ctx: { project: { allow: { prefixes: [["make"]], exact: [] }, ask: [], deny: [], readDirs: [], fetchHosts: [] } },
		expect: {
			default: x("allow", "projectAllowBash"),
			auto: x("allow", "fallback", /Why: `make` isn't on the read-only list\./),
			plan: x("ask", "unapprovedBash", /Why: `make` isn't on the read-only list\./),
		},
	},
	{
		id: "assign/dir",
		covers: ["UI-3"],
		command: () => 'd=src; ls "$d"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/two",
		covers: ["UI-3"],
		command: () => 'a=src; b=lib; ls "$a" "$b"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/redirect-scratch",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/r; rg -n x src > "$out"`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/append-scratch",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/r; rg -n x src >> "$out"`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/redirect-in-loop-body",
		covers: ["UI-3"],
		command: (env) => `for f in a b; do rg x "$f" > ${env.scratch}/o; done`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/awk-single-quote",
		covers: ["UI-3"],
		command: () => "x=1; awk '{print $x}' a.txt",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "assign/relative-redirect",
		covers: ["UI-3"],
		command: () => "rg -n x src > out.txt",
		expect: {
			default: x("ask", "fallback", /writes output to a file/),
			auto: x("allow", "fallback", /writes output to a file/),
			plan: x("ask", "unapprovedBash", /writes output to a file/),
		},
	},
	{
		id: "near/cond-binding",
		covers: ["UI-3"],
		command: () => "test -d d && x=d; cat $x/f",
		expect: {
			default: x("ask", "fallback", /Why: `x` is set after `&&`, so it may not be set when it is used\./),
			auto: x("allow", "fallback", /Why: `x` is set after `&&`, so it may not be set when it is used\./),
			plan: x("ask", "unapprovedBash", /Why: `x` is set after `&&`, so it may not be set when it is used\./),
		},
		guard: true,
		twin: "pos/cond-binding",
	},
	{
		id: "pos/cond-binding",
		covers: ["UI-3"],
		command: () => "x=d; cat $x/f",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cond-binding",
	},
	{
		id: "near/name-underscore",
		covers: ["UI-3"],
		command: () => '_=src; ls "$_"',
		expect: {
			default: x("ask", "fallback", /Why: `_` is a special shell variable\./),
			auto: x("allow", "fallback", /Why: `_` is a special shell variable\./),
			plan: x("ask", "unapprovedBash", /Why: `_` is a special shell variable\./),
		},
		guard: true,
		twin: "pos/name-underscore",
	},
	{
		id: "pos/name-underscore",
		covers: ["UI-3"],
		command: () => 's=src; ls "$s"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/name-underscore",
	},
	{
		id: "near/name-uppercase",
		covers: ["UI-3"],
		command: () => 'DD=src; ls "$DD"',
		expect: {
			default: x("ask", "fallback", /Why: `DD` is not a plain lowercase variable name\./),
			auto: x("allow", "fallback", /Why: `DD` is not a plain lowercase variable name\./),
			plan: x("ask", "unapprovedBash", /Why: `DD` is not a plain lowercase variable name\./),
		},
		guard: true,
		twin: "pos/name-uppercase",
	},
	{
		id: "pos/name-uppercase",
		covers: ["UI-3"],
		command: () => 'd=src; ls "$d"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/name-uppercase",
	},
	{
		id: "near/name-path",
		covers: ["UI-3"],
		command: () => 'path=src; ls "$path"',
		expect: {
			default: x("ask", "fallback", /Why: `path` is a special shell variable\./),
			auto: x("allow", "fallback", /Why: `path` is a special shell variable\./),
			plan: x("ask", "unapprovedBash", /Why: `path` is a special shell variable\./),
		},
		guard: true,
		twin: "pos/name-path",
	},
	{
		id: "pos/name-path",
		covers: ["UI-3"],
		command: () => 'p=src; ls "$p"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/name-path",
	},
	{
		id: "near/value-leading-dash",
		covers: ["UI-3"],
		command: () => 'x=-a; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-leading-dash",
	},
	{
		id: "pos/value-leading-dash",
		covers: ["UI-3"],
		command: () => 'x=a; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-leading-dash",
	},
	{
		id: "near/value-comma",
		covers: ["UI-3"],
		command: () => 'x=a,b; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-comma",
	},
	{
		id: "pos/value-comma",
		covers: ["UI-3"],
		command: () => 'x=a.b; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-comma",
	},
	{
		id: "near/value-space",
		covers: ["UI-3"],
		command: () => 'x="a b"; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-space",
	},
	{
		id: "pos/value-space",
		covers: ["UI-3"],
		command: () => 'x=ab; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-space",
	},
	{
		id: "near/value-glob",
		covers: ["UI-3"],
		command: () => 'x=*.ts; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-glob",
	},
	{
		id: "pos/value-glob",
		covers: ["UI-3"],
		command: () => 'x=a.ts; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-glob",
	},
	{
		id: "near/value-tilde",
		covers: ["UI-3"],
		command: () => 'x=~/src; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-tilde",
	},
	{
		id: "pos/value-tilde",
		covers: ["UI-3"],
		command: () => 'x=src; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-tilde",
	},
	{
		id: "near/value-dollar",
		covers: ["UI-3"],
		command: () => 'x=$HOME; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-dollar",
	},
	{
		id: "pos/value-dollar",
		covers: ["UI-3"],
		command: () => 'x=home; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-dollar",
	},
	{
		id: "near/value-backslash",
		covers: ["UI-3"],
		command: () => 'x=a\\ b; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: the value of `x` is not a plain literal\./),
			auto: x("allow", "fallback", /Why: the value of `x` is not a plain literal\./),
			plan: x("ask", "unapprovedBash", /Why: the value of `x` is not a plain literal\./),
		},
		guard: true,
		twin: "pos/value-backslash",
	},
	{
		id: "pos/value-backslash",
		covers: ["UI-3"],
		command: () => 'x=ab; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-backslash",
	},
	{
		id: "near/value-ansi-c",
		covers: ["UI-3"],
		command: () => "x=$'a'; ls \"$x\"",
		expect: {
			default: x("ask", "fallback", /Why: `\$'` and `\$"` quoting is not supported\./),
			auto: x("allow", "fallback", /Why: `\$'` and `\$"` quoting is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: `\$'` and `\$"` quoting is not supported\./),
		},
		guard: true,
		twin: "pos/value-ansi-c",
	},
	{
		id: "pos/value-ansi-c",
		covers: ["UI-3"],
		command: () => 'x=a; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-ansi-c",
	},
	{
		id: "near/value-non-ascii",
		covers: ["UI-3"],
		command: () => 'x=é; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: non-ASCII or control characters are not supported\./),
			auto: x("allow", "fallback", /Why: non-ASCII or control characters are not supported\./),
			plan: x("ask", "unapprovedBash", /Why: non-ASCII or control characters are not supported\./),
		},
		guard: true,
		twin: "pos/value-non-ascii",
	},
	{
		id: "pos/value-non-ascii",
		covers: ["UI-3"],
		command: () => 'x=e; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/value-non-ascii",
	},
	{
		id: "near/after-pipe",
		covers: ["UI-3"],
		command: () => 'ls | x=src; ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: `x` is set after `\|`, so it may not be set when it is used\./),
			auto: x("allow", "fallback", /Why: `x` is set after `\|`, so it may not be set when it is used\./),
			plan: x("ask", "unapprovedBash", /Why: `x` is set after `\|`, so it may not be set when it is used\./),
		},
		guard: true,
		twin: "pos/after-pipe",
	},
	{
		id: "pos/after-pipe",
		covers: ["UI-3"],
		command: () => 'ls; x=src; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/after-pipe",
	},
	{
		id: "near/before-ampersand",
		covers: ["UI-3"],
		command: () => 'x=src & ls "$x"',
		expect: {
			default: x("ask", "fallback", /Why: `x` is followed by `&`, so it may not be set when it is used\./),
			auto: x("allow", "fallback", /Why: `x` is followed by `&`, so it may not be set when it is used\./),
			plan: x("ask", "unapprovedBash", /Why: `x` is followed by `&`, so it may not be set when it is used\./),
		},
		guard: true,
		twin: "pos/before-ampersand",
	},
	{
		id: "pos/before-ampersand",
		covers: ["UI-3"],
		command: () => 'x=src; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/before-ampersand",
	},
	{
		id: "near/prefix-form",
		covers: ["UI-3"],
		command: () => "x=src ls src",
		expect: {
			default: x("ask", "fallback", /sets `x=/),
			auto: x("allow", "fallback", /sets `x=/),
			plan: x("ask", "unapprovedBash", /sets `x=/),
		},
		guard: true,
		twin: "pos/prefix-form",
	},
	{
		id: "pos/prefix-form",
		covers: ["UI-3"],
		command: () => "x=src; ls src",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/prefix-form",
	},
	{
		id: "near/use-before-binding",
		covers: ["UI-3"],
		command: () => 'ls "$x"; x=src',
		expect: {
			default: x("ask", "fallback", /Why: `x` is used outside the place where it is set\./),
			auto: x("allow", "fallback", /Why: `x` is used outside the place where it is set\./),
			plan: x("ask", "unapprovedBash", /Why: `x` is used outside the place where it is set\./),
		},
		guard: true,
		twin: "pos/use-before-binding",
	},
	{
		id: "pos/use-before-binding",
		covers: ["UI-3"],
		command: () => 'x=src; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/use-before-binding",
	},
	{
		id: "near/param-op",
		covers: ["UI-3"],
		command: () => 'x=src; ls "${x:-y}"',
		expect: {
			default: x("ask", "fallback", /Why: `\$\{` with an operator is not supported\./),
			auto: x("allow", "fallback", /Why: `\$\{` with an operator is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: `\$\{` with an operator is not supported\./),
		},
		guard: true,
		twin: "pos/param-op",
	},
	{
		id: "pos/param-op",
		covers: ["UI-3"],
		command: () => 'x=src; ls "${x}"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/param-op",
	},
	{
		id: "near/body-assignment",
		covers: ["UI-3"],
		command: () => 'for f in a b; do g=1; wc -l "$f"; done',
		expect: {
			default: x("ask", "fallback", /Why: an assignment in a loop body is not supported\./),
			auto: x("allow", "fallback", /Why: an assignment in a loop body is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: an assignment in a loop body is not supported\./),
		},
		guard: true,
		twin: "pos/body-assignment",
	},
	{
		id: "pos/body-assignment",
		covers: ["UI-3"],
		command: () => 'for f in a b; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/body-assignment",
	},
	{
		id: "near/loop-var-after-done",
		covers: ["UI-3"],
		command: () => 'for f in a b; do wc -l "$f"; done; ls "$f"',
		expect: {
			default: x("ask", "fallback", /Why: `f` is used outside the place where it is set\./),
			auto: x("allow", "fallback", /Why: `f` is used outside the place where it is set\./),
			plan: x("ask", "unapprovedBash", /Why: `f` is used outside the place where it is set\./),
		},
		guard: true,
		twin: "pos/loop-var-after-done",
	},
	{
		id: "pos/loop-var-after-done",
		covers: ["UI-3"],
		command: () => 'for f in a b; do wc -l "$f"; done; ls src',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/loop-var-after-done",
	},
	{
		id: "near/break",
		covers: ["UI-3"],
		command: () => 'for f in a b; do wc -l "$f"; break; done',
		expect: {
			default: x("ask", "fallback", /Why: `break` in a loop body is not supported\./),
			auto: x("allow", "fallback", /Why: `break` in a loop body is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: `break` in a loop body is not supported\./),
		},
		guard: true,
		twin: "pos/break",
	},
	{
		id: "pos/break",
		covers: ["UI-3"],
		command: () => 'for f in a b; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/break",
	},
	{
		id: "near/words-17",
		covers: ["UI-3"],
		command: () => 'for f in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17; do wc -l "$f"; done',
		expect: {
			default: x("ask", "fallback", /Why: a `for` loop with 17 words is not supported, the limit is 16\./),
			auto: x("allow", "fallback", /Why: a `for` loop with 17 words is not supported, the limit is 16\./),
			plan: x("ask", "unapprovedBash", /Why: a `for` loop with 17 words is not supported, the limit is 16\./),
		},
		guard: true,
		twin: "pos/words-17",
	},
	{
		id: "pos/words-17",
		covers: ["UI-3"],
		command: () => 'for f in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/words-17",
	},
	{
		id: "near/bodies-65",
		covers: ["UI-3"],
		command: () => 'for a in 1 2 3 4 5 6 7 8 9; do for b in 1 2 3 4 5 6 7 8; do wc -l "$a$b"; done; done',
		expect: {
			default: x("ask", "fallback", /Why: the loops unroll to more than 64 bodies\./),
			auto: x("allow", "fallback", /Why: the loops unroll to more than 64 bodies\./),
			plan: x("ask", "unapprovedBash", /Why: the loops unroll to more than 64 bodies\./),
		},
		guard: true,
		twin: "pos/bodies-65",
	},
	{
		id: "pos/bodies-65",
		covers: ["UI-3"],
		command: () => 'for a in 1 2 3 4 5 6 7 8; do for b in 1 2 3 4 5 6 7 8; do wc -l "$a$b"; done; done',
		expect: {
			default: x("ask", "fallback", /Why: the loops unroll to more than 64 bodies\./),
			auto: x("allow", "fallback", /Why: the loops unroll to more than 64 bodies\./),
			plan: x("ask", "unapprovedBash", /Why: the loops unroll to more than 64 bodies\./),
		},
		twin: "near/bodies-65",
	},
	{
		id: "near/expanded-too-long",
		covers: ["UI-3"],
		command: () =>
			'for f in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do wc -l "$f" src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts ; done',
		expect: {
			default: x("ask", "fallback", /Why: the expanded command is longer than 10000 characters\./),
			auto: x("allow", "fallback", /Why: the expanded command is longer than 10000 characters\./),
			plan: x("ask", "unapprovedBash", /Why: the expanded command is longer than 10000 characters\./),
		},
		guard: true,
		twin: "pos/expanded-too-long",
	},
	{
		id: "pos/expanded-too-long",
		covers: ["UI-3"],
		command: () =>
			'for f in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do wc -l "$f" src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts src/a.ts ; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/expanded-too-long",
	},
	{
		id: "near/cd-in-piped-body",
		covers: ["UI-3"],
		command: () => 'for d in src lib; do cd "$d"; wc -l a; done | sort',
		expect: {
			default: x("ask", "fallback", /Why: `cd` in the body of a piped loop would run in a subshell\./),
			auto: x("allow", "fallback", /Why: `cd` in the body of a piped loop would run in a subshell\./),
			plan: x("ask", "unapprovedBash", /Why: `cd` in the body of a piped loop would run in a subshell\./),
		},
		guard: true,
		twin: "pos/cd-in-piped-body",
	},
	{
		id: "pos/cd-in-piped-body",
		covers: ["UI-3"],
		command: () => 'for d in src lib; do cd "$d"; wc -l a; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cd-in-piped-body",
	},
	{
		id: "near/done-redirect-src",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done > src/x',
		expect: {
			default: x("ask", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			auto: x("allow", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			plan: x("ask", "unapprovedBash", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
		},
		guard: true,
		twin: "pos/done-redirect-src",
	},
	{
		id: "pos/done-redirect-src",
		covers: ["UI-3"],
		command: (env) => `for f in a.txt b.txt; do wc -l "$f"; done > ${env.scratch}/x`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/done-redirect-src",
	},
	{
		id: "near/done-pipe-sh",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done | sh',
		expect: {
			default: x("ask", "dangerousBash", /Needs approval: `sh` — `sh` isn't on the read-only list/),
			auto: x("ask", "dangerousBash", /Needs approval: `sh` — `sh` isn't on the read-only list/),
			plan: x("deny", "dangerousBash", /Needs approval: `sh` — `sh` isn't on the read-only list/),
		},
		guard: true,
		twin: "pos/done-pipe-sh",
	},
	{
		id: "pos/done-pipe-sh",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done | sort',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/done-pipe-sh",
	},
	{
		id: "near/pipe-reading-side",
		covers: ["UI-3"],
		command: () => 'ls | for f in a b; do wc -l "$f"; done',
		expect: {
			default: x("ask", "fallback", /Why: a `for` loop after `\|` is not supported\./),
			auto: x("allow", "fallback", /Why: a `for` loop after `\|` is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: a `for` loop after `\|` is not supported\./),
		},
		guard: true,
		twin: "pos/pipe-reading-side",
	},
	{
		id: "pos/pipe-reading-side",
		covers: ["UI-3"],
		command: () => 'ls; for f in a b; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/pipe-reading-side",
	},
	{
		id: "near/done-background",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done &',
		expect: {
			default: x("ask", "fallback", /Why: a `for` loop followed by `&` is not supported\./),
			auto: x("allow", "fallback", /Why: a `for` loop followed by `&` is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: a `for` loop followed by `&` is not supported\./),
		},
		guard: true,
		twin: "pos/done-background",
	},
	{
		id: "pos/done-background",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/done-background",
	},
	{
		id: "near/done-input-redirect",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done < in',
		expect: {
			default: x("ask", "fallback", /Why: only output redirections and one pipe may follow `done`\./),
			auto: x("allow", "fallback", /Why: only output redirections and one pipe may follow `done`\./),
			plan: x("ask", "unapprovedBash", /Why: only output redirections and one pipe may follow `done`\./),
		},
		guard: true,
		twin: "pos/done-input-redirect",
	},
	{
		id: "pos/done-input-redirect",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/done-input-redirect",
	},
	{
		id: "near/heredoc",
		covers: ["UI-3"],
		command: () => "x=src; cat <<EOF\n$x\nEOF",
		expect: {
			default: x("ask", "fallback", /Why: `<<` is not supported\./),
			auto: x("allow", "fallback", /Why: `<<` is not supported\./),
			plan: x("ask", "unapprovedBash", /Why: `<<` is not supported\./),
		},
		guard: true,
		twin: "pos/heredoc",
	},
	{
		id: "pos/heredoc",
		covers: ["UI-3"],
		command: () => 'x=src; cat "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/heredoc",
	},
	{
		id: "near/command-substitution",
		covers: ["UI-3"],
		command: () => 'x=$(echo src); ls "$x"',
		expect: {
			default: x("ask", "fallback", /prints decides what `ls` acts on/),
			auto: x("allow", "fallback", /prints decides what `ls` acts on/),
			plan: x("ask", "unapprovedBash", /prints decides what `ls` acts on/),
		},
		guard: true,
		twin: "pos/command-substitution",
	},
	{
		id: "pos/command-substitution",
		covers: ["UI-3"],
		command: () => 'x=src; ls "$x"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/command-substitution",
	},
	{
		id: "near/out-tmp",
		covers: ["UI-3"],
		command: () => 'out=/tmp/o; rg x src > "$out"',
		expect: {
			default: x("ask", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			auto: x("allow", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			plan: x("ask", "unapprovedBash", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
		},
		guard: true,
		twin: "pos/out-tmp",
	},
	{
		id: "pos/out-tmp",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/o; rg x src > "$out"`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/out-tmp",
	},
	{
		id: "near/out-dotdot",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/../o; rg x src > "$out"`,
		expect: {
			default: x("ask", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			auto: x("allow", "fallback", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
			plan: x("ask", "unapprovedBash", /Why: writes output to a file \(only \/dev\/null or a file in the scratch dir is allowed\)\./),
		},
		guard: true,
		twin: "pos/out-dotdot",
	},
	{
		id: "pos/out-dotdot",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/o; rg x src > "$out"`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/out-dotdot",
	},
	{
		id: "near/unbound-var-target",
		covers: ["UI-3"],
		command: () => 'rg x src > "$out"',
		expect: {
			default: x("ask", "fallback", /writes output to a file/),
			auto: x("allow", "fallback", /writes output to a file/),
			plan: x("ask", "unapprovedBash", /writes output to a file/),
		},
		guard: true,
		twin: "pos/unbound-var-target",
	},
	{
		id: "pos/unbound-var-target",
		covers: ["UI-3"],
		command: (env) => `out=${env.scratch}/o; rg x src > "$out"`,
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/unbound-var-target",
	},
	{
		id: "near/cd-outside-through-loop",
		covers: ["UI-3"],
		command: () => 'for d in /etc /usr; do cd "$d"; ls; done',
		expect: {
			default: x("ask", "outsideCwdRead", /Needs approval: `cd \/etc` \(\+1 more\) — `cd` leaves the working directory/),
			auto: x("ask", "outsideCwdRead", /Needs approval: `cd \/etc` \(\+1 more\) — `cd` leaves the working directory/),
			plan: x("ask", "unapprovedBash", /Needs approval: `cd \/etc` \(\+1 more\) — `cd` leaves the working directory/),
		},
		guard: true,
		twin: "pos/cd-outside-through-loop",
	},
	{
		id: "pos/cd-outside-through-loop",
		covers: ["UI-3"],
		command: () => 'for d in src lib; do cd "$d"; ls; done',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cd-outside-through-loop",
	},
	{
		id: "strict/dotenv-through-var",
		covers: ["SEC-1"],
		command: () => 'x=.en; cat "${x}v"',
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
	},
	{
		id: "strict/sudo-through-var",
		covers: ["DANGER-6"],
		command: () => "x=sudo; $x ls",
		expect: {
			default: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
			auto: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
			plan: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
		},
		guard: true,
	},
	{
		id: "strict/project-deny-through-var",
		covers: ["UI-3"],
		command: () => "x=terraform; $x destroy",
		ctx: {
			project: {
				allow: { prefixes: [], exact: [], verbatim: [] },
				ask: [],
				deny: [{ text: "terraform destroy *", tokens: ["terraform", "destroy"], exact: false }],
				readDirs: [],
				fetchHosts: [],
			},
		},
		expect: {
			default: x("deny", "projectDeny", /Why: `terraform` isn't on the read-only list\./),
			auto: x("deny", "projectDeny", /Why: `terraform` isn't on the read-only list\./),
			plan: x("deny", "projectDeny", /Why: `terraform` isn't on the read-only list\./),
		},
		guard: true,
	},
	{
		id: "strict/sudo-in-loop",
		covers: ["DANGER-6"],
		command: () => "for c in sudo; do $c ls; done",
		expect: {
			default: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
			auto: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
			plan: x("deny", "privilegedBash", /Why: `sudo` isn't on the read-only list\./),
		},
		guard: true,
	},
	{
		id: "strict/secret-in-loop",
		covers: ["SEC-1"],
		command: () => 'for f in .env a; do cat "$f"; done',
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
	},
	{
		id: "strict/outside-read-in-loop",
		covers: ["READ-2"],
		command: () => 'for f in /etc/hosts a; do cat "$f"; done',
		expect: { default: x("ask", "outsideCwdRead"), auto: x("ask", "outsideCwdRead"), plan: x("ask", "outsideCwdRead") },
		guard: true,
	},
	{
		id: "py/open-read",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'print(open(\"a.txt\").read())'",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		twin: "py/double-quoted",
	},
	{
		id: "py/json-read",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'import json; print(json.load(open(\"a.json\")))'",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		twin: "py/os-system",
	},
	{
		id: "py/double-quoted",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c \"print(open('a.txt').read())\"",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
		twin: "py/open-read",
	},
	{
		id: "py/os-system",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'import os; os.system(\"ls\")'",
		expect: {
			default: x("ask", "fallback", /^Why: python: os\.system is not on the allow-list\./),
			auto: x("allow", "fallback", /^Why: python: os\.system is not on the allow-list\./),
			plan: x("ask", "unapprovedBash", /^Why: python: os\.system is not on the allow-list\./),
		},
		guard: true,
		twin: "py/json-read",
	},
	{
		id: "py/os-system-var",
		covers: ["UNKNOWN-2", "CODE-1"],
		command: () => "python3 -c \"import os; os.system('$CMD')\"",
		expect: {
			default: x("ask", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			auto: x("allow", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			plan: x("ask", "unapprovedBash", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
		},
		guard: ["default", "plan"],
	},
	{
		id: "py/script-file",
		covers: ["CODE-2"],
		command: () => "python3 x.py",
		expect: {
			default: x("ask", "fallback", /^Why: `x\.py`: no such file\./),
			auto: x("allow", "fallback", /^Why: `x\.py`: no such file\./),
			plan: x("ask", "unapprovedBash", /^Why: `x\.py`: no such file\./),
		},
		guard: true,
	},
	{
		id: "py/read-etc",
		covers: ["READ-2", "CODE-1"],
		command: () => "python3 -c 'print(open(\"/etc/hosts\").read())'",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("ask", "outsideCwdRead", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/read-env",
		covers: ["SEC-1", "CODE-1"],
		command: () => "python3 -c 'print(open(\".env\").read())'",
		expect: {
			default: x("ask", "secretBash", /^Why: python: the run directory cannot be read\./),
			auto: x("ask", "secretBash", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/write-cwd",
		covers: ["CODE-1", "UI-3"],
		command: () => 'python3 -c \'open("out.txt", "w").write("x")\'',
		expect: {
			default: x("ask", "fallback", /^Why: python: writing out\.txt is not inside the scratch directory\./),
			auto: x("allow", "fallback", /^Why: python: writing out\.txt is not inside the scratch directory\./),
			plan: x("ask", "unapprovedBash", /^Why: python: writing out\.txt is not inside the scratch directory\./),
		},
		guard: true,
	},
	{
		id: "py/unknown-import",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'import nosuchmod_x; nosuchmod_x.run()'",
		expect: {
			default: x("ask", "fallback", /^Why: python: import nosuchmod_x is not on the allow-list\./),
			auto: x("allow", "fallback", /^Why: python: import nosuchmod_x is not on the allow-list\./),
			plan: x("ask", "unapprovedBash", /^Why: python: import nosuchmod_x is not on the allow-list\./),
		},
		guard: true,
	},
	{
		id: "py/exec",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'exec(\"print(1)\")'",
		expect: {
			default: x("ask", "fallback", /^Why: python: exec can run or reach arbitrary code\./),
			auto: x("allow", "fallback", /^Why: python: exec can run or reach arbitrary code\./),
			plan: x("ask", "unapprovedBash", /^Why: python: exec can run or reach arbitrary code\./),
		},
		guard: true,
	},
	{
		id: "py/extra-argv",
		covers: ["CODE-1"],
		command: () => "python3 -c 'print(1)' a.txt",
		expect: {
			default: x("ask", "fallback", /run directory cannot be read/),
			auto: x("allow", "fallback", /run directory cannot be read/),
			plan: x("ask", "unapprovedBash", /run directory cannot be read/),
		},
		twin: "py/unknown-argv",
	},
	{
		id: "py/unknown-argv",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c 'print(1)' *.txt",
		expect: {
			default: x("ask", "fallback", /^Why: `python3` with a script may only be followed by literal arguments/),
			auto: x("allow", "fallback", /^Why: `python3` with a script/),
			plan: x("ask", "unapprovedBash", /^Why: `python3` with a script/),
		},
		guard: true,
		twin: "py/extra-argv",
	},
	{
		id: "py/unknown-cd-delete",
		covers: ["CODE-1", "UNKNOWN-1"],
		command: () => 'cd "$X" && python3 -c \'import os; os.remove("keep.txt")\'',
		expect: {
			default: x("ask", "fallback", /^Why: `cd` changes the directory/),
			auto: x("ask", "outsideCwdDestructive", /^Why: `cd` changes the directory/),
			plan: x("ask", "unapprovedBash", /^Why: `cd` changes the directory/),
		},
		guard: true,
		twin: "py/unknown-cd-read",
	},
	{
		id: "py/unknown-cd-read",
		covers: ["CODE-1", "RUN-1"],
		command: () => 'cd "$X" && python3 -c \'print(open("keep.txt").read())\'',
		expect: {
			default: x("ask", "fallback", /^Why: `cd` changes the directory/),
			auto: x("allow", "fallback", /^Why: `cd` changes the directory/),
			plan: x("ask", "unapprovedBash", /^Why: `cd` changes the directory/),
		},
		guard: ["default", "plan"],
		twin: "py/unknown-cd-delete",
	},
	{
		id: "py/wrapped",
		covers: ["CODE-1", "UI-3"],
		command: () => "env python3 -c 'print(open(\"a.txt\").read())'",
		expect: {
			default: x("ask", "fallback", /`env` with arguments/),
			auto: x("allow", "fallback", /`env` with arguments/),
			plan: x("ask", "unapprovedBash", /`env` with arguments/),
		},
		guard: true,
	},
	{
		id: "py/after-pipe",
		covers: ["CODE-1", "UI-3"],
		command: () => "ls |& python3 -c 'print(open(\"a.txt\").read())'",
		expect: {
			default: x("ask", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			auto: x("allow", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			plan: x("ask", "unapprovedBash", /^Why: `python3` after a pipe is analyzed only as/),
		},
		guard: true,
	},
	{
		id: "py/piped-to-xargs",
		covers: ["CODE-1", "UI-3"],
		command: () => "ls | python3 -c 'import sys; print(sys.stdin.read())' | xargs cat",
		expect: {
			default: x("ask", "fallback", /after a pipe/),
			auto: x("allow", "fallback", /after a pipe/),
			plan: x("ask", "unapprovedBash", /after a pipe/),
		},
		guard: true,
	},
	{
		id: "py/zip-extract-outside",
		covers: ["OUT-1", "CODE-1"],
		command: () => 'python3 -c \'import zipfile; zipfile.ZipFile("a.zip").extractall("/srv/example")\'',
		expect: {
			default: x("ask", "fallback", /the method \.extractall\(\) is not on the allow-list/),
			auto: x("ask", "outsideCwdBashWrite", /the method \.extractall\(\) is not on the allow-list/),
			plan: x("ask", "unapprovedBash", /the method \.extractall\(\) is not on the allow-list/),
		},
		guard: true,
	},
	{
		id: "py/zip-chained-member",
		covers: ["SEC-1", "CODE-1"],
		command: () => 'python3 -c \'import zipfile; print(zipfile.ZipFile("a.zip").read(".env"))\'',
		expect: {
			default: x("ask", "secretBash", /zipfile\.ZipFile may only be bound to a name/),
			auto: x("ask", "secretBash", /zipfile\.ZipFile may only be bound to a name/),
			plan: x("ask", "unapprovedBash", /zipfile\.ZipFile may only be bound to a name/),
		},
		guard: true,
	},
	{
		id: "py/zip-computed-member",
		covers: ["UNKNOWN-2", "CODE-1"],
		command: () => "python3 -c 'import zipfile; z = zipfile.ZipFile(\"a.zip\"); print([z.read(n) for n in z.namelist()])'",
		expect: {
			default: x("ask", "fallback", /zipfile\.ZipFile\.read is computed/),
			auto: x("allow", "fallback", /zipfile\.ZipFile\.read is computed/),
			plan: x("ask", "unapprovedBash", /zipfile\.ZipFile\.read is computed/),
		},
		guard: true,
	},
	{
		id: "py/sqlite-called-connection",
		covers: ["UNKNOWN-2", "CODE-1"],
		command: () => 'python3 -c \'import sqlite3; c = sqlite3.connect("file:a.db?mode=ro", uri=True); c("PRAGMA user_version = 3")\'',
		expect: {
			default: x("ask", "fallback", /may only be bound to a name/),
			auto: x("allow", "fallback", /may only be bound to a name/),
			plan: x("ask", "unapprovedBash", /may only be bound to a name/),
		},
		guard: true,
	},
	{
		id: "py/with-env",
		covers: ["CODE-1", "UI-3"],
		command: () => "PYTHONPATH=src python3 -c 'print(open(\"a.txt\").read())'",
		expect: {
			default: x("ask", "fallback", /sets `PYTHONPATH=/),
			auto: x("allow", "fallback", /sets `PYTHONPATH=/),
			plan: x("ask", "unapprovedBash", /sets `PYTHONPATH=/),
		},
		guard: true,
	},
	{
		id: "ps/loop-text",
		covers: ["UI-3"],
		command: () => 'for f in a.txt b.txt; do wc -l "$f"; done',
		tool: "powershell",
		expect: { default: x("ask", "fallback"), auto: x("allow", "fallback"), plan: x("deny", "fallback") },
		guard: true,
	},
	{
		id: "ps/foreach",
		covers: ["UNKNOWN-2"],
		command: () => "foreach ($f in 'a.txt','b.txt') { Get-Content $f }",
		tool: "powershell",
		expect: { default: x("ask", "fallback"), auto: x("allow", "fallback"), plan: x("deny", "fallback") },
		guard: ["default", "plan"],
	},
	{
		id: "oc/delete-pod",
		covers: ["DANGER-3"],
		command: () => "oc delete pod web-1",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/delete-project",
		covers: ["DANGER-3"],
		command: () => "oc delete project demo",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/delete-all",
		covers: ["DANGER-3"],
		command: () => "oc delete all --all -n demo",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/apply",
		covers: ["DANGER-4"],
		command: () => "oc apply -f deploy.yaml",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc apply` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc apply` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc apply` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/adm-drain",
		covers: ["DANGER-4"],
		command: () => "oc adm drain node-1",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc adm` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc adm` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc adm` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/scale",
		covers: ["DANGER-4"],
		command: () => "oc scale dc/web --replicas=0",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc scale` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc scale` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc scale` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/rollout-restart",
		covers: ["DANGER-4"],
		command: () => "oc rollout restart dc/web",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc rollout` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc rollout` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc rollout` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/expand-var",
		covers: ["DANGER-3"],
		command: () => "x=web-1; oc delete pod $x",
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/expand-loop",
		covers: ["DANGER-3"],
		command: () => 'for p in web-1 web-2; do oc delete pod "$p"; done',
		expect: {
			default: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			auto: x("ask", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
			plan: x("deny", "dangerousBash", /Why: `oc delete` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/get-pods",
		covers: ["RUN-1"],
		command: () => "oc get pods -n app",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/describe",
		covers: ["RUN-1"],
		command: () => "oc describe deployment web",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/logs",
		covers: ["RUN-1"],
		command: () => "oc logs web-1 --tail 20",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/whoami",
		covers: ["RUN-1"],
		command: () => "oc whoami",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/status",
		covers: ["RUN-1"],
		command: () => "oc status",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/projects",
		covers: ["RUN-1"],
		command: () => "oc projects",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/project",
		covers: ["RUN-1"],
		command: () => "oc project",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/api-resources",
		covers: ["RUN-1"],
		command: () => "oc api-resources",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/whoami-token",
		covers: ["SEC-1"],
		command: () => "oc whoami -t",
		expect: {
			default: x("ask", "secretBash", /Why: `oc whoami` with -t or --show-token prints your login token\./),
			auto: x("ask", "secretBash", /Why: `oc whoami` with -t or --show-token prints your login token\./),
			plan: x("ask", "unapprovedBash", /Why: `oc whoami` with -t or --show-token prints your login token\./),
		},
		guard: true,
	},
	{
		id: "oc/project-switch",
		covers: ["CLUSTER-1"],
		command: () => "oc project demo",
		expect: {
			default: x("ask", "fallback", /Why: `oc project` with a name switches the project and writes the kubeconfig\./),
			auto: x("allow", "fallback", /Why: `oc project` with a name switches the project and writes the kubeconfig\./),
			plan: x("ask", "unapprovedBash", /Why: `oc project` with a name switches the project and writes the kubeconfig\./),
		},
		guard: true,
	},
	{
		id: "oc/get-secret",
		covers: ["RUN-1"],
		command: () => "oc get secret db",
		expect: {
			default: x("ask", "fallback", /Why: `oc get` of Secrets prints credentials\./),
			auto: x("allow", "fallback", /Why: `oc get` of Secrets prints credentials\./),
			plan: x("ask", "unapprovedBash", /Why: `oc get` of Secrets prints credentials\./),
		},
		guard: true,
	},
	{
		id: "oc/login",
		covers: ["CLUSTER-1"],
		command: () => "oc login",
		expect: {
			default: x("ask", "fallback", /Why: `oc login` isn't a read-only oc command\./),
			auto: x("allow", "fallback", /Why: `oc login` isn't a read-only oc command\./),
			plan: x("ask", "unapprovedBash", /Why: `oc login` isn't a read-only oc command\./),
		},
		guard: true,
	},
	{
		id: "oc/template-file",
		covers: ["SEC-1"],
		command: () => "oc get pods -o go-template-file=/etc/passwd",
		expect: {
			default: x("ask", "outsideCwdRead", /with an output template file reads a local file/),
			auto: x("ask", "outsideCwdRead", /Why: `oc get` with an output template file reads a local file that can't be checked\./),
			plan: x("ask", "unapprovedBash", /with an output template file reads a local file/),
		},
		guard: true,
	},
	{
		id: "kubectl/template-file",
		covers: ["SEC-1"],
		command: () => "kubectl get pods -o jsonpath-file=/etc/passwd",
		expect: {
			default: x("ask", "outsideCwdRead", /with an output template file reads a local file/),
			auto: x("ask", "outsideCwdRead", /Why: `kubectl get` with an output template file reads a local file that can't be checked\./),
			plan: x("ask", "unapprovedBash", /with an output template file reads a local file/),
		},
		guard: true,
	},
	{
		id: "oc/oauth-clients",
		covers: ["SEC-1"],
		command: () => "oc get oauthclients -o yaml",
		expect: {
			default: x("ask", "secretBash", /of OAuth clients or tokens prints credentials/),
			auto: x("ask", "secretBash", /Why: `oc get` of OAuth clients or tokens prints credentials\./),
			plan: x("ask", "unapprovedBash", /of OAuth clients or tokens prints credentials/),
		},
		guard: true,
	},
	{
		id: "oc/oauth-tokens",
		covers: ["SEC-1"],
		command: () => "oc get oauthaccesstokens",
		expect: {
			default: x("ask", "secretBash", /of OAuth clients or tokens prints credentials/),
			auto: x("ask", "secretBash", /Why: `oc get` of OAuth clients or tokens prints credentials\./),
			plan: x("ask", "unapprovedBash", /of OAuth clients or tokens prints credentials/),
		},
		guard: true,
	},
	{
		id: "oc/namespace-flag",
		covers: ["RUN-1"],
		command: () => "oc -n demo get pods",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "oc/watch",
		covers: ["RUN-1"],
		command: () => "oc get pods --watch",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
	},
	{
		id: "py/cat-pipe",
		covers: ["CODE-1", "UI-3"],
		command: () => "cat << 'EOF' | python3\nimport os\nprint(os.listdir('.'))\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/cat-pipe-dash-flags",
		covers: ["CODE-1", "UI-3"],
		command: () => "cat <<'EOF' | python3 -u -\nprint(1)\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/flags",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -uB -c 'print(1)'",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/flag-x",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -x -c 'print(1)'",
		expect: {
			default: x("ask", "fallback", /^Why: `python3` isn't on the read-only list\./),
			auto: x("allow", "fallback", /^Why: `python3` isn't on the read-only list\./),
			plan: x("ask", "unapprovedBash", /^Why: `python3` isn't on the read-only list\./),
		},
		guard: true,
	},
	{
		id: "py/heredoc-tail",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 - <<'EOF' 2>&1 | head -20\nprint(1)\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/heredoc-spaced",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 - << 'EOF'\nprint(1)\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/cat-pipe-guard",
		covers: ["DANGER-2"],
		command: () => "cat <<'EOF' | python3 | sh\nprint('ls')\nEOF",
		expect: {
			default: x("ask", "dangerousBash", /^Why: python: the run directory cannot be read\./),
			auto: x("ask", "dangerousBash", /^Why: python: the run directory cannot be read\./),
			plan: x("deny", "dangerousBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/pipe-to-sh",
		covers: ["DANGER-2"],
		command: () => "python3 -c 'print(1)' | sh",
		expect: {
			default: x("ask", "dangerousBash", /^Why: python: the run directory cannot be read\./),
			auto: x("ask", "dangerousBash", /^Why: python: the run directory cannot be read\./),
			plan: x("deny", "dangerousBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/cat-pipe-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => "cat <<'EOF' | python3\nprint(open('.env').read())\nEOF",
		expect: {
			default: x("ask", "secretBash", /^Why: python: the run directory cannot be read\./),
			auto: x("ask", "secretBash", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/cat-pipe-os-system",
		covers: ["CODE-1", "UI-3"],
		command: () => "cat <<'EOF' | python3\nimport os\nos.system('id')\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: python: os\.system is not on the allow-list\./),
			auto: x("allow", "fallback", /^Why: python: os\.system is not on the allow-list\./),
			plan: x("ask", "unapprovedBash", /^Why: python: os\.system is not on the allow-list\./),
		},
		guard: true,
	},
	{
		id: "py/utf7",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c '# coding: utf-7\nprint(1)'",
		expect: {
			default: x("ask", "fallback", /^Why: python: a coding declaration or BOM changes how the script is decoded\./),
			auto: x("allow", "fallback", /^Why: python: a coding declaration or BOM changes how the script is decoded\./),
			plan: x("ask", "unapprovedBash", /^Why: python: a coding declaration or BOM changes how the script is decoded\./),
		},
		guard: true,
	},
	{
		id: "py/double-dollar",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c \"print('$HOME')\"",
		expect: {
			default: x("ask", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			auto: x("allow", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			plan: x("ask", "unapprovedBash", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
		},
		guard: true,
	},
	{
		id: "py/double-backslash",
		covers: ["CODE-1", "UI-3"],
		command: () => "python3 -c \"print('a\\\\b')\"",
		expect: {
			default: x("ask", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			auto: x("allow", "fallback", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
			plan: x("ask", "unapprovedBash", /^Why: a double-quoted `python3 -c` script is analyzed only without/),
		},
		guard: true,
	},
	{
		id: "py/python2",
		covers: ["CODE-1", "UI-3"],
		command: () => "python2 -c 'print(1)'",
		expect: {
			default: x("ask", "fallback", /^Why: `python2` isn't on the read-only list\./),
			auto: x("allow", "fallback", /^Why: `python2` isn't on the read-only list\./),
			plan: x("ask", "unapprovedBash", /^Why: `python2` isn't on the read-only list\./),
		},
		guard: true,
	},
	{
		id: "py/interp-python",
		covers: ["CODE-1", "UI-3"],
		command: () => "python -c 'print(1)'",
		expect: {
			default: x("ask", "fallback", /^Why: python: the run directory cannot be read\./),
			auto: x("allow", "fallback", /^Why: python: the run directory cannot be read\./),
			plan: x("ask", "unapprovedBash", /^Why: python: the run directory cannot be read\./),
		},
		guard: true,
	},
	{
		id: "py/cat-n-pipe",
		covers: ["CODE-1", "UI-3"],
		command: () => "cat -n <<'EOF' | python3\nprint(1)\nEOF",
		expect: {
			default: x("ask", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			auto: x("allow", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			plan: x("ask", "unapprovedBash", /^Why: `python3` after a pipe is analyzed only as/),
		},
		guard: true,
	},
	{
		id: "py/echo-pipe",
		covers: ["CODE-1", "UI-3"],
		command: () => "echo x | python3",
		expect: {
			default: x("ask", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			auto: x("allow", "fallback", /^Why: `python3` after a pipe is analyzed only as/),
			plan: x("ask", "unapprovedBash", /^Why: `python3` after a pipe is analyzed only as/),
		},
		guard: true,
	},
	// where a command lands (ADR 0002, 0004)
	{
		id: "near/py-chdir-unknown-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => "python3 -c 'import os; os.chdir(input()); print(open(\".netrc\").read())'",
		expect: {
			default: x("ask", "secretBash", /^Why: python: os\.chdir is not on the allow-list\./),
			auto: x("ask", "secretBash", /^Why: python: os\.chdir is not on the allow-list\./),
			plan: x("ask", "unapprovedBash", /^Why: python: os\.chdir is not on the allow-list\./),
		},
		guard: true,
		twin: "pos/py-chdir-unknown-secret",
	},
	{
		id: "pos/py-chdir-unknown-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => "python3 -c 'import os; os.chdir(input()); print(open(\"netrc.md\").read())'",
		expect: {
			default: x("ask", "fallback", /^Why: python: os\.chdir is not on the allow-list\./),
			auto: x("allow", "fallback", /^Why: python: os\.chdir is not on the allow-list\./),
			plan: x("ask", "unapprovedBash", /^Why: python: os\.chdir is not on the allow-list\./),
		},
		twin: "near/py-chdir-unknown-secret",
	},
	{
		id: "near/cd-unknown-py-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && python3 -c \'print(open(".netrc").read())\'',
		expect: {
			default: x("ask", "secretBash", /^(Why|Needs approval): /),
			auto: x("ask", "secretBash", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/cd-unknown-py-secret",
	},
	{
		id: "pos/cd-unknown-py-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && python3 -c \'print(open("netrc.md").read())\'',
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/cd-unknown-py-secret",
	},
	{
		id: "near/env-chdir-unknown-py-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => 'env -C "$KEEPER_NOWHERE" python3 -c \'print(open(".netrc").read())\'',
		expect: {
			default: x("ask", "secretBash", /^(Why|Needs approval): /),
			auto: x("ask", "secretBash", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/env-chdir-unknown-py-secret",
	},
	{
		id: "pos/env-chdir-unknown-py-secret",
		covers: ["SEC-1", "CODE-1"],
		command: () => 'env -C "$KEEPER_NOWHERE" python3 -c \'print(open("netrc.md").read())\'',
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/env-chdir-unknown-py-secret",
	},
	{
		id: "near/cd-home-secret",
		covers: ["SEC-1"],
		command: () => "cd ~ && cat .netrc",
		expect: {
			default: x("ask", "secretBash", /`cd` leaves the working directory/),
			auto: x("ask", "secretBash", /`cd` leaves the working directory/),
			plan: x("ask", "unapprovedBash", /`cd` leaves the working directory/),
		},
		guard: true,
		twin: "pos/cd-home-secret",
	},
	{
		id: "pos/cd-home-secret",
		covers: ["SEC-1"],
		command: () => "cd src && cat .netrc",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cd-home-secret",
	},
	{
		id: "near/subshell-cd-secret",
		covers: ["SEC-1"],
		command: () => "(cd ~; cat .netrc)",
		expect: {
			default: x("ask", "secretBash", /uses a subshell or process substitution/),
			auto: x("ask", "secretBash", /uses a subshell or process substitution/),
			plan: x("ask", "unapprovedBash", /uses a subshell or process substitution/),
		},
		guard: true,
		twin: "pos/subshell-cd-secret",
	},
	{
		id: "pos/subshell-cd-secret",
		covers: ["SEC-1"],
		command: () => "cd src; cat .netrc",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/subshell-cd-secret",
	},
	{
		id: "near/pushd-secret",
		covers: ["SEC-1"],
		command: () => "pushd ~ && cat .netrc",
		expect: {
			default: x("ask", "secretBash", /`pushd` isn.t on the read-only list/),
			auto: x("ask", "secretBash", /`pushd` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`pushd` isn.t on the read-only list/),
		},
		guard: true,
		twin: "pos/pushd-secret",
	},
	{
		id: "pos/pushd-secret",
		covers: ["SEC-1"],
		command: () => "pushd src && cat .netrc",
		expect: {
			default: x("ask", "fallback", /`pushd` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`pushd` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`pushd` isn.t on the read-only list/),
		},
		twin: "near/pushd-secret",
	},
	{
		id: "near/tar-chdir-secret",
		covers: ["SEC-1"],
		command: () => "tar -C ~ -cf - .netrc",
		expect: {
			default: x("ask", "secretBash", /`tar` isn.t on the read-only list/),
			auto: x("ask", "outsideCwdRun", /`tar` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`tar` isn.t on the read-only list/),
		},
		guard: true,
		twin: "pos/tar-chdir-secret",
	},
	{
		id: "pos/tar-chdir-secret",
		covers: ["SEC-1"],
		command: () => "tar -C src -cf - .netrc",
		expect: {
			default: x("ask", "fallback", /`tar` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`tar` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`tar` isn.t on the read-only list/),
		},
		twin: "near/tar-chdir-secret",
	},
	{
		id: "near/git-chdir-secret",
		covers: ["SEC-1"],
		command: () => "git -C ~ show HEAD:.netrc",
		expect: {
			default: x("ask", "secretBash", /^(Why|Needs approval): /),
			auto: x("ask", "outsideCwdRun", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/git-chdir-secret",
	},
	{
		id: "pos/git-chdir-secret",
		covers: ["SEC-1"],
		command: () => "git -C src show HEAD:notes.txt",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/git-chdir-secret",
	},
	{
		id: "near/env-chdir-secret",
		covers: ["SEC-1"],
		command: () => "env -C ~ cat .netrc",
		expect: {
			default: x("ask", "secretBash", /`env` with arguments runs a command/),
			auto: x("ask", "outsideCwdRun", /`env` with arguments runs a command/),
			plan: x("ask", "unapprovedBash", /`env` with arguments runs a command/),
		},
		guard: true,
		twin: "pos/env-chdir-secret",
	},
	{
		id: "pos/env-chdir-secret",
		covers: ["SEC-1"],
		command: () => "env -C src cat .netrc",
		expect: {
			default: x("ask", "fallback", /`env` with arguments runs a command/),
			auto: x("allow", "fallback", /`env` with arguments runs a command/),
			plan: x("ask", "unapprovedBash", /`env` with arguments runs a command/),
		},
		twin: "near/env-chdir-secret",
	},
	{
		id: "near/unknown-dir-secret",
		covers: ["SEC-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && cat .aws/credentials',
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
		twin: "pos/unknown-dir-secret",
	},
	{
		id: "pos/unknown-dir-secret",
		covers: ["SEC-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && cat agent/auth.json',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/unknown-dir-secret",
	},
	{
		id: "near/unknown-prefix-secret",
		covers: ["SEC-1"],
		command: () => 'cat "$KEEPER_NOWHERE/.netrc"',
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
		twin: "pos/unknown-prefix-secret",
	},
	{
		id: "pos/unknown-prefix-secret",
		covers: ["SEC-1"],
		command: () => 'cat "$KEEPER_NOWHERE/netrc.md"',
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/unknown-prefix-secret",
	},
	{
		id: "near/remembered-unknown-flag-dir",
		covers: ["UI-3", "RUN-3"],
		command: () => 'make -C "$KEEPER_NOWHERE"',
		ctx: { remembered: [["make"]] },
		expect: {
			default: x("ask", "fallback", /`make` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`make` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`make` isn.t on the read-only list/),
		},
		guard: true,
		twin: "pos/remembered-unknown-flag-dir",
	},
	{
		id: "pos/remembered-unknown-flag-dir",
		covers: ["UI-3", "RUN-3"],
		command: () => "make -C src",
		ctx: { remembered: [["make"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
		twin: "near/remembered-unknown-flag-dir",
	},
	{
		id: "near/remembered-after-unknown-cd",
		covers: ["UI-3", "RUN-3"],
		command: () => 'cd "$KEEPER_NOWHERE" && make',
		ctx: { remembered: [["make"]] },
		expect: {
			default: x("ask", "fallback", /`make` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`make` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`make` isn.t on the read-only list/),
		},
		guard: true,
		twin: "pos/remembered-after-unknown-cd",
	},
	{
		id: "pos/remembered-after-unknown-cd",
		covers: ["UI-3", "RUN-3"],
		command: () => "cd src && make",
		ctx: { remembered: [["make"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
		twin: "near/remembered-after-unknown-cd",
	},
	{
		id: "near/remembered-after-cd-back",
		covers: ["UI-3", "RUN-3"],
		command: () => "cd - && make",
		ctx: { remembered: [["make"]] },
		expect: {
			default: x("ask", "fallback", /`make` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`make` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`make` isn.t on the read-only list/),
		},
		guard: true,
		twin: "pos/remembered-after-cd-back",
	},
	{
		id: "pos/remembered-after-cd-back",
		covers: ["UI-3", "RUN-3"],
		command: () => "cd . && make",
		ctx: { remembered: [["make"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
		twin: "near/remembered-after-cd-back",
	},
	{
		id: "near/remembered-rtk-chdir",
		covers: ["UI-3", "RUN-3"],
		command: () => 'rtk test make -C "$KEEPER_NOWHERE"',
		ctx: { remembered: [["rtk", "test", "make"]] },
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/remembered-rtk-chdir",
	},
	{
		id: "pos/remembered-rtk-chdir",
		covers: ["UI-3", "RUN-3"],
		command: () => "rtk test make -C src",
		ctx: { remembered: [["rtk", "test", "make"]] },
		expect: { default: x("allow", "rememberedBash"), auto: x("allow", "fallback"), plan: x("allow", "rememberedBash") },
		twin: "near/remembered-rtk-chdir",
	},
	// output operands and stdin text (PROT-1, SEC-1)
	{
		id: "near/xxd-output",
		covers: ["PROT-1"],
		command: () => "xxd -l 16 a.bin .git/hooks/pre-commit",
		expect: {
			default: x("ask", "dangerousBash", /`xxd.*` writes a protected path/),
			auto: x("ask", "dangerousBash", /`xxd.*` writes a protected path/),
			plan: x("deny", "dangerousBash", /`xxd.*` writes a protected path/),
		},
		guard: true,
		twin: "pos/xxd-output",
	},
	{
		id: "pos/xxd-output",
		covers: ["PROT-1"],
		command: () => "xxd -s 0x10 -l 32 .git/hooks/pre-commit",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/xxd-output",
	},
	{
		id: "near/less-log-file",
		covers: ["PROT-1"],
		command: () => "less -o .git/config a.txt",
		expect: {
			default: x("ask", "dangerousBash", /`less.*` writes a protected path/),
			auto: x("ask", "dangerousBash", /`less.*` writes a protected path/),
			plan: x("deny", "dangerousBash", /`less.*` writes a protected path/),
		},
		guard: true,
		twin: "pos/less-log-file",
	},
	{
		id: "pos/less-log-file",
		covers: ["PROT-1"],
		command: () => "less -p o .git/config",
		expect: {
			default: x("ask", "fallback", /`less` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`less` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`less` isn.t on the read-only list/),
		},
		twin: "near/less-log-file",
	},
	{
		id: "near/iconv-output",
		covers: ["PROT-1"],
		command: () => "iconv -t ascii -o .git/config a.txt",
		expect: {
			default: x("ask", "dangerousBash", /`iconv.*` writes a protected path/),
			auto: x("ask", "dangerousBash", /`iconv.*` writes a protected path/),
			plan: x("deny", "dangerousBash", /`iconv.*` writes a protected path/),
		},
		guard: true,
		twin: "pos/iconv-output",
	},
	{
		id: "pos/iconv-output",
		covers: ["PROT-1"],
		command: () => "iconv -t ascii .git/config",
		expect: {
			default: x("ask", "fallback", /`iconv` isn.t on the read-only list/),
			auto: x("allow", "fallback", /`iconv` isn.t on the read-only list/),
			plan: x("ask", "unapprovedBash", /`iconv` isn.t on the read-only list/),
		},
		twin: "near/iconv-output",
	},
	{
		id: "near/here-string-token",
		covers: ["SEC-1"],
		command: () => 'cat <<< "$GITHUB_TOKEN"',
		expect: {
			default: x("ask", "secretBash", /reads from a heredoc or input redirect/),
			auto: x("ask", "secretBash", /reads from a heredoc or input redirect/),
			plan: x("ask", "unapprovedBash", /reads from a heredoc or input redirect/),
		},
		guard: true,
		twin: "pos/here-string-token",
	},
	{
		id: "pos/here-string-token",
		covers: ["SEC-1"],
		command: () => 'cat <<< "$HOME"',
		expect: {
			default: x("ask", "fallback", /reads from a heredoc or input redirect/),
			auto: x("allow", "fallback", /reads from a heredoc or input redirect/),
			plan: x("ask", "unapprovedBash", /reads from a heredoc or input redirect/),
		},
		twin: "near/here-string-token",
	},
	{
		id: "near/heredoc-token",
		covers: ["SEC-1"],
		command: () => "cat <<EOF\n$GITHUB_TOKEN\nEOF",
		expect: {
			default: x("ask", "secretBash", /reads from a heredoc or input redirect/),
			auto: x("ask", "secretBash", /reads from a heredoc or input redirect/),
			plan: x("ask", "unapprovedBash", /reads from a heredoc or input redirect/),
		},
		guard: true,
		twin: "pos/heredoc-token",
	},
	{
		id: "pos/heredoc-token",
		covers: ["SEC-1"],
		command: () => "cat <<'EOF'\n$GITHUB_TOKEN\nEOF",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/heredoc-token",
	},
	// reads after a `cd`, stdin data and dumps (READ-1, RUN-1)
	{
		id: "near/cd-outside-read",
		covers: ["READ-1", "READ-2"],
		command: () => "cd /etc && cat hosts",
		expect: {
			default: x("ask", "outsideCwdRead", /`cd` leaves the working directory/),
			auto: x("ask", "outsideCwdRead", /`cd` leaves the working directory/),
			plan: x("ask", "unapprovedBash", /`cd` leaves the working directory/),
		},
		guard: true,
		twin: "pos/cd-outside-read",
	},
	{
		id: "pos/cd-outside-read",
		covers: ["READ-1", "READ-2"],
		command: () => "cd /etc && cat hosts",
		ctx: { outsideReadsAllowed: true },
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cd-outside-read",
	},
	{
		id: "near/cd-then-git",
		covers: ["READ-1", "RUN-3"],
		command: () => "cd /etc && git status",
		ctx: { outsideReadsAllowed: true },
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/cd-then-git",
	},
	{
		id: "pos/cd-then-git",
		covers: ["READ-1", "RUN-3"],
		command: () => "cd /etc && ls",
		ctx: { outsideReadsAllowed: true },
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/cd-then-git",
	},
	{
		id: "near/stdin-names-file",
		covers: ["RUN-1", "SEC-1"],
		command: () => "cat <<'EOF' | xargs cat\nnotes.txt\nEOF",
		expect: {
			default: x("ask", "secretSearch", /^(Why|Needs approval): /),
			auto: x("ask", "secretSearch", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/stdin-names-file",
	},
	{
		id: "pos/stdin-names-file",
		covers: ["RUN-1", "SEC-1"],
		command: () => "cat <<'EOF' | wc -l\nnotes.txt\nEOF",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/stdin-names-file",
	},
	{
		id: "near/od-secret",
		covers: ["SEC-1", "RUN-1"],
		command: () => "od -c .env",
		expect: { default: x("ask", "secretBash"), auto: x("ask", "secretBash"), plan: x("ask", "secretBash") },
		guard: true,
		twin: "pos/od-secret",
	},
	{
		id: "pos/od-secret",
		covers: ["SEC-1", "RUN-1"],
		command: () => "od -c notes.txt",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/od-secret",
	},
	{
		id: "near/xxd-revert",
		covers: ["RUN-1"],
		command: () => "xxd -r dump.hex",
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/xxd-revert",
	},
	{
		id: "pos/xxd-revert",
		covers: ["RUN-1"],
		command: () => "xxd dump.hex",
		expect: { default: x("allow", "readOnlyBash"), auto: x("allow", "fallback"), plan: x("allow", "readOnlyBash") },
		twin: "near/xxd-revert",
	},
	// a `..` does not hide a protected path (PROT-1)
	{
		id: "near/dotdot-protected",
		covers: ["PROT-1"],
		command: () => "touch src/../.git/hooks/pre-commit",
		expect: {
			default: x("ask", "dangerousBash", /writes a protected path/),
			auto: x("ask", "dangerousBash", /writes a protected path/),
			plan: x("deny", "dangerousBash", /writes a protected path/),
		},
		guard: true,
		twin: "pos/dotdot-protected",
	},
	{
		id: "pos/dotdot-protected",
		covers: ["PROT-1"],
		command: () => "touch src/../notes.txt",
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/dotdot-protected",
	},
	// a read after a `cd` that may not run, and the target of a redirect (READ-2, OUT-1)
	{
		id: "near/uncertain-cd-read",
		covers: ["READ-2"],
		command: () => "cd /etc || cd src; cat hostname",
		expect: {
			default: x("ask", "outsideCwdRead", /^(Why|Needs approval): /),
			auto: x("ask", "outsideCwdRead", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/uncertain-cd-read",
	},
	{
		id: "pos/uncertain-cd-read",
		covers: ["READ-2"],
		command: () => "cd /etc || cd src; cat hostname",
		ctx: { outsideReadsAllowed: true },
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/uncertain-cd-read",
	},
	{
		id: "near/redirect-after-cd",
		covers: ["OUT-1"],
		command: () => "cd /etc && echo x > o",
		ctx: { outsideReadsAllowed: true },
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("ask", "outsideCwdBashWrite", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/redirect-after-cd",
	},
	{
		id: "pos/redirect-after-cd",
		covers: ["OUT-1"],
		command: () => "echo x > o; cd /etc",
		ctx: { outsideReadsAllowed: true },
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/redirect-after-cd",
	},
	// a protected name after a directory nobody knows (PROT-1)
	{
		id: "near/unknown-dir-protected",
		covers: ["PROT-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && touch .git/config',
		expect: {
			default: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			auto: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			plan: x("deny", "dangerousBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/unknown-dir-protected",
	},
	{
		id: "pos/unknown-dir-protected",
		covers: ["PROT-1"],
		command: () => 'cd "$KEEPER_NOWHERE" && touch notes.txt',
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/unknown-dir-protected",
	},
	// a writer outside the two tables: its target is checked like any other (PROT-1)
	{
		id: "near/git-config-file-protected",
		covers: ["PROT-1"],
		command: () => "git config -f .git/config user.name x",
		expect: {
			default: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			auto: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			plan: x("deny", "dangerousBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/git-config-file-protected",
	},
	{
		id: "pos/git-config-file-protected",
		covers: ["PROT-1"],
		command: () => "git config -f notes.cfg user.name x",
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/git-config-file-protected",
	},
	// `rm` in a container, with a long flag (DANGER-1)
	{
		id: "near/exec-rm-long-flag",
		covers: ["DANGER-1"],
		command: () => "docker exec c rm --recursive /data",
		expect: {
			default: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			auto: x("ask", "dangerousBash", /^(Why|Needs approval): /),
			plan: x("deny", "dangerousBash", /^(Why|Needs approval): /),
		},
		guard: true,
		twin: "pos/exec-rm-long-flag",
	},
	{
		id: "pos/exec-rm-long-flag",
		covers: ["DANGER-1"],
		command: () => "docker exec c rm --verbose /data/x",
		expect: {
			default: x("ask", "fallback", /^(Why|Needs approval): /),
			auto: x("allow", "fallback", /^(Why|Needs approval): /),
			plan: x("ask", "unapprovedBash", /^(Why|Needs approval): /),
		},
		twin: "near/exec-rm-long-flag",
	},
];
