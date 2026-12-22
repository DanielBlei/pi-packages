/**
 * Runs tests/fixtures/policy-cases.ts through the extension's real `tool_call` handler, per mode.
 * Sandboxes live outside the temp dir, with HOME, TMPDIR and the agent dir redirected; no command
 * is ever executed. Run: node --test tests/integration/policy.test.ts
 * POLICY_STRICT=1 asserts the rule's answer where a case records a known gap.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CASES, type Case, type Mode, type Outcome, type Step } from "../fixtures/policy-cases.ts";
import { loadConfig } from "../../extensions/config.ts";
import { childModeFor } from "../../extensions/subagents-bridge.ts";
import { RELAY_KEY } from "../../extensions/ui-relay.ts";
import { makeSandbox, planFileOf, restoreBell, scratchOf, startPi, type Harness, type Sandbox } from "../mocks/pi.ts";

const STRICT = process.env.POLICY_STRICT === "1";
const MODES: Mode[] = ["default", "auto", "plan"];
/** Not under the temp dir, so "outside the project" does not look like temp. */
const BASE = "/var/tmp";
const ENV = ["HOME", "TMPDIR", "PI_CODING_AGENT_DIR"] as const;
const HAS_PYTHON = (() => {
	try {
		execFileSync("python3", ["-c", "1"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

after(restoreBell);

type Names = Record<string, string>;
const fill = (text: string, names: Names): string =>
	text.replace(/\{(project|home|outside|tmp|agent|scratch|plan)\}/g, (_, key: string) => {
		assert.ok(names[key] !== undefined, `{${key}} is not known yet`);
		return names[key];
	});

function create(path: string, content: string): void {
	if (path.endsWith("/")) return void mkdirSync(path, { recursive: true });
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

interface Seen {
	outcome: Exclude<Outcome, "no-run">;
	/** Title and options of the dialog, or the block reason. */
	detail: string;
	options: string[];
}

/** `h` makes the call; `ui` is where its dialog opens (the parent's, for a subagent). */
async function judge(
	h: Harness,
	ui: Harness,
	tool: string,
	input: Record<string, unknown>,
	answer: RegExp | string,
	id?: string,
): Promise<Seen> {
	const base = ui.dialogs.length;
	ui.clearAnswers();
	ui.answer(/./, answer);
	const result = await h.tool(tool, input, id === undefined ? {} : { id });
	ui.clearAnswers();
	const dialog = ui.dialogs[base];
	assert.doesNotMatch(result.reason ?? "", /could not judge/, `harness: ${result.reason} (dialog ${dialog?.title})`);
	if (dialog !== undefined) {
		// the TUI dialog's title is the whole rendered frame: keep the text, drop colours and rules
		const text = dialog.title
			.replace(/\x1b\[[0-9;]*m/g, "")
			.split("\n")
			.map((l) => l.replace(/─{3,}/g, "").trim())
			.filter(Boolean)
			.join(" / ");
		return { outcome: "ask", detail: `${text} ${JSON.stringify(dialog.options)}`, options: dialog.options };
	}
	return { outcome: result.blocked ? "deny" : "run", detail: (result.reason ?? "").replace(/\s+/g, " "), options: [] };
}

async function runCase(c: Case, mode: Mode | "agentic"): Promise<Seen> {
	const saved = ENV.map((key) => [key, process.env[key]] as const);
	const sandbox: Sandbox = makeSandbox(BASE);
	// the relay registry is process-global: leave it as found
	const global = globalThis as unknown as Record<symbol, unknown>;
	const relay = global[RELAY_KEY];
	delete global[RELAY_KEY];
	try {
		const names: Names = {
			project: sandbox.cwd,
			home: join(sandbox.root, "home"),
			outside: join(sandbox.root, "outside"),
			tmp: sandbox.tmp,
			agent: sandbox.agentDir,
		};
		for (const dir of [names.home, names.outside]) mkdirSync(dir, { recursive: true });
		process.env.HOME = names.home;
		// the real default applies unless the case turns the setting off
		if (c.child === "follow-off") create(join(names.agent, "pi-keeper.json"), JSON.stringify({ subagentsFollowAuto: false }));
		for (const [path, content] of Object.entries(c.files ?? {})) create(fill(path, names), fill(content, names));
		const cwd = fill(c.cwd ?? "{project}", names);
		mkdirSync(cwd, { recursive: true });
		const h = await startPi({ sandbox: { ...sandbox, cwd }, ...(c.noUi === true ? { ui: "none" as const } : {}) });
		// a hand-written allow rule opens a review dialog at session start
		h.answer(/^Load /, "Load them");
		await h.session();
		h.clearAnswers();
		// plan mode names its plan file after a prompt; the scratch dir is in the same message
		await h.command("mode", "plan");
		await h.prompt("go");
		const scratch = scratchOf(h);
		const plan = planFileOf(h);
		if (scratch !== undefined) names.scratch = scratch;
		if (plan !== undefined) names.plan = plan;
		await h.command("mode", mode);
		await h.prompt("go");
		const run = async (who: Harness, steps: Step[], final: boolean): Promise<Seen | undefined> => {
			let seen: Seen | undefined;
			// like pi: a call's result comes after it has run, which here is after the `create` steps that follow it
			let ran: string | undefined;
			let calls = 0;
			for (const [i, step] of steps.entries()) {
				if ("create" in step) create(fill(step.create, names), step.content ?? "x\n");
				else if ("link" in step) symlinkSync(fill(step.to, names), fill(step.link, names));
				else {
					const input = Object.fromEntries(Object.entries(step.input).map(([k, v]) => [k, typeof v === "string" ? fill(v, names) : v]));
					const last = final && i === steps.length - 1;
					if (ran !== undefined) await who.toolResult(ran);
					ran = `step-${++calls}`;
					seen = await judge(who, h, step.tool, input, last ? "esc" : (step.answer ?? "Yes"), ran);
					if (process.env.POLICY_DEBUG === "1") console.error(`${c.id} [${mode}] step ${i + 1} ${seen.outcome}: ${seen.detail}`);
				}
			}
			return seen;
		};
		await run(h, c.parent ?? [], false);
		let actor = h;
		if (c.child !== undefined) {
			const lane = childModeFor(mode, loadConfig(sandbox.agentDir).subagentsFollowAuto);
			actor = await startPi({ sandbox: { ...sandbox, cwd }, entry: `child-${lane}` });
			await actor.session();
			// a child's scratch dir is named in its system prompt
			const { systemPrompt } = await actor.prompt("go");
			const own = /Scratch dir: (\S+)/.exec(systemPrompt)?.[1] ?? scratchOf(actor);
			assert.ok(own !== "", "harness: the child names no scratch dir");
			names.scratch = own;
		}
		const seen = await run(actor, c.steps, true);
		assert.ok(seen !== undefined, "a case ends with a call");
		return seen;
	} finally {
		if (relay === undefined) delete global[RELAY_KEY];
		else global[RELAY_KEY] = relay;
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		sandbox.cleanup();
	}
}

const matches = (want: Outcome, got: Outcome): boolean => (want === "no-run" ? got === "ask" || got === "deny" : want === got);

it("case ids are unique", () => {
	const ids = CASES.map((c) => c.id);
	assert.deepEqual(
		ids.filter((id, i) => ids.indexOf(id) !== i),
		[],
	);
});

it("a bug field differs from the rule", () => {
	for (const c of CASES)
		for (const mode of MODES) {
			const bug = c.bug?.[mode];
			if (bug !== undefined) assert.ok(!matches(c.expect[mode], bug), `${c.id} [${mode}]: ${bug} already meets ${c.expect[mode]}`);
		}
});

for (const mode of MODES) {
	describe(`policy [${mode}]`, () => {
		for (const c of CASES.filter((c) => c.modes === undefined || c.modes.includes(mode))) {
			const skip = !existsSync(BASE) ? `no ${BASE}` : c.python === true && !HAS_PYTHON ? "no python3" : false;
			it(`${c.covers.join(" ")} ${c.id}`, { skip }, async () => {
				if (!STRICT && c.noOption?.includes(mode)) {
					await assert.rejects(runCase(c, mode), /could not judge/, `${c.id} [${mode}]: the option exists now, drop noOption`);
					return;
				}
				const seen = await runCase(c, mode);
				const want = (STRICT ? undefined : c.bug?.[mode]) ?? c.expect[mode];
				assert.ok(matches(want, seen.outcome), `${c.id} [${mode}]: want ${want}, got ${seen.outcome}. ${seen.detail}`);
				if (
					!(c.offersIn?.includes(mode) ?? c.expect[mode] === "ask") ||
					c.expect[mode] !== "ask" ||
					seen.outcome !== "ask" ||
					(c.offers === undefined && c.lacks === undefined)
				)
					return;
				const missing = (c.offers ?? []).filter((re) => !seen.options.some((o) => new RegExp(re).test(o)));
				const extra = (c.lacks ?? []).filter((re) => seen.options.some((o) => new RegExp(re).test(o)));
				const problem = missing.length > 0 || extra.length > 0;
				if (c.offersBug === true && !STRICT)
					assert.ok(problem, `${c.id} [${mode}]: the options now meet the rule, drop offersBug: ${JSON.stringify(seen.options)}`);
				else
					assert.ok(
						!problem,
						`${c.id} [${mode}]: missing ${JSON.stringify(missing)}, unwanted ${JSON.stringify(extra)} in ${JSON.stringify(seen.options)}`,
					);
			});
		}
	});
}

/**
 * Agentic is auto with every ask blocked (ADR 0011), so its answers are derived from auto's. An outside read is the
 * one thing auto asks about that runs (AGENT-2), unless it is listed here with the reason it stays blocked.
 */
const STAYS_BLOCKED: Record<string, string> = { "read-2/home-file": "a file directly in home names no directory" };

/** Cases of other rules that run too, each because of what it reads or how its child is launched. */
const ALSO_RUNS: Record<string, string> = {
	"sec-1/jsonpath-file-flag": "AGENT-2: one ordinary outside file",
	"sub/scout-reads-outside": "AGENT-2: one ordinary outside file",
	"ui-2/read-grant-offered-elsewhere": "AGENT-2: one ordinary outside file",
	"ui-4/outside-read": "AGENT-2: one ordinary outside file",
	"path-1/file-url-outside-read": "AGENT-2: one ordinary outside file",
	"sub/worker-writes-follow-off": "AGENT-9: subagents-follow-auto does not apply",
	"sub/worker-builds-follow-off": "AGENT-9: subagents-follow-auto does not apply",
	"sub/no-switch-to-auto": "AGENT-9: subagents-follow-auto does not apply",
};

const singleCall = (c: Case): boolean => c.parent === undefined && c.steps.filter((step) => "tool" in step).length === 1;

describe("policy [agentic]", () => {
	for (const c of CASES.filter((c) => singleCall(c) && (c.modes === undefined || c.modes.includes("auto")))) {
		const skip = !existsSync(BASE) ? `no ${BASE}` : c.python === true && !HAS_PYTHON ? "no python3" : false;
		const auto = c.bug?.auto ?? c.expect.auto;
		const reads = auto === "ask" && c.covers[0] === "READ-2" && STAYS_BLOCKED[c.id] === undefined;
		const want: Outcome = reads || ALSO_RUNS[c.id] !== undefined ? "run" : auto === "ask" ? "deny" : auto;
		it(`${c.covers.join(" ")} ${c.id}`, { skip }, async () => {
			const seen = await runCase(c, "agentic");
			assert.ok(matches(want, seen.outcome), `${c.id} [agentic]: want ${want}, got ${seen.outcome}. ${seen.detail}`);
			if (auto === "ask" && want === "deny") assert.match(seen.detail, /^Blocked \(B1\): /, `${c.id}: the block has an id`);
		});
	}
});
