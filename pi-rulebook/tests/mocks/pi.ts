/**
 * A fake pi with one session of this extension: scripted dialogs, a scripted model, and the session's entries applied
 * the way pi applies them. The root `compat/` suite runs the same package on the real pi.
 */
import { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

process.env.PI_RULEBOOK_BELL = "0";
let instances = 0;

export interface Sandbox {
	root: string;
	/** Project dir, with an empty `.git` directory. */
	cwd: string;
	/** Stands in for ~/.pi/agent (PI_CODING_AGENT_DIR). */
	agentDir: string;
	/** TMPDIR, so scratch dirs land inside the sandbox and are removed with it. */
	tmp: string;
	cleanup(): void;
}

/** `base`: where the sandbox is created. Give one outside the temp dir when "outside the project" must not look like temp. */
export function makeSandbox(base = tmpdir()): Sandbox {
	const root = mkdtempSync(join(base, "pi-rulebook-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const tmp = join(root, "tmp");
	for (const dir of [join(cwd, ".git"), agentDir, tmp]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, tmp, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * What to do with a dialog: pick an option (exact label, or the first label matching a RegExp), type text
 * (`input`: a text or editor dialog), press Esc, or press raw `keys` from the row a
 * panel opens on. `"hang"` leaves the dialog open.
 */
export type Choice = string | RegExp | { input: string } | { keys: string[] } | "esc" | "hang";

/** Raw terminal input for `{ keys }` answers. */
export const KEY = {
	enter: "\r",
	escape: "\x1b",
	down: "\x1b[B",
	up: "\x1b[A",
	tab: "\t",
};

interface Answer {
	title: RegExp | string;
	choice: Choice;
}

export interface DialogRecord {
	kind: "select" | "input" | "custom";
	/** The dialog title; for `custom` (the preview dialog) the whole rendered text. */
	title: string;
	/** Option labels as offered (empty for `input`). */
	options: string[];
}

const KEYS = KEY;
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

function titleMatches(expected: RegExp | string, title: string): boolean {
	return typeof expected === "string" ? title.includes(expected) : expected.test(title);
}

interface DialogComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate?(): void;
}

/** A key from a person who read the dialog first: Enter arrives past the review's Enter guard (ADR 0004, TRUST-7). */
function press(component: DialogComponent, key: string): void {
	if (key !== KEYS.enter) return component.handleInput(key);
	const later = performance.now() + 1000;
	const clock = mock.method(performance, "now", () => later);
	try {
		component.handleInput(key);
	} finally {
		clock.mock.restore();
	}
}

export interface SessionEntry {
	type: string;
	id: string;
	timestamp: string;
	customType?: string;
	data?: unknown;
	content?: unknown;
	[key: string]: unknown;
}

/** An assistant message with these text blocks, as `turn_end` carries it. */
export const assistantMessage = (...texts: string[]) => ({
	role: "assistant" as const,
	content: texts.map((text) => ({ type: "text" as const, text })),
	stopReason: "stop" as const,
	timestamp: Date.now(),
});

export interface StartOptions {
	sandbox: Sandbox;
	/** "tui" (panels), "rpc" (dialogs through select and input) or "none" (print mode). */
	ui?: "tui" | "rpc" | "none";
	/** Session entries to start from, as when resuming. */
	entries?: SessionEntry[];
	/** `pi.getCommands()`: what other extensions registered. */
	commands?: Array<{ name: string; path: string }>;
}

interface FakeModel {
	provider: string;
	id: string;
	reasoning?: boolean;
}
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
interface CommandSpec {
	handler: (args: string, ctx: ExtensionContext) => Promise<void>;
	getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
}
export type Harness = Awaited<ReturnType<typeof startPi>>;

/** Load a fresh instance of the extension, as a new pi or a `/reload` does. */
export async function startPi(options: StartOptions) {
	const { sandbox } = options;
	const uiMode = options.ui ?? "tui";
	const sessionId = `test-session-${++instances}`;
	process.env.PI_CODING_AGENT_DIR = sandbox.agentDir;
	process.env.TMPDIR = sandbox.tmp;
	let idCounter = 0;
	const entries: SessionEntry[] = [...(options.entries ?? [])];
	const push = (entry: Record<string, unknown>): void => {
		entries.push({ ...entry, id: `e${++idCounter}`, timestamp: new Date().toISOString() } as SessionEntry);
	};
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, CommandSpec>();
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const entryRenderers = new Map<
		string,
		(entry: { data?: unknown }, options: { expanded: boolean }, theme: unknown) => { render(width: number): string[] } | undefined
	>();
	const dialogs: DialogRecord[] = [];
	const queue: Answer[] = [];
	const signal = new AbortController().signal;

	/** What a test reads and sets; the fake pi below works on the same object. */
	const harness = {
		sandbox,
		entries,
		dialogs,
		/** What `getBranch()` returns; all entries unless set. */
		branch: undefined as SessionEntry[] | undefined,
		idle: true,
		notifications: [] as Array<{ message: string; type: string | undefined }>,
		sessionModel: { provider: "test", id: "session-model" } as FakeModel | undefined,
		knownModels: [{ provider: "openrouter", id: "deepseek/deepseek-v4.1-flash" }] as FakeModel[],
		/** `provider/id` of known models without credentials. */
		noAuth: [] as string[],
		/** The judge's reply; "hang" waits for the abort signal. */
		modelReply: (() => "yes") as (prompt: string, model: FakeModel) => string | Error,
		modelCalls: [] as Array<{ model: string; prompt: string; options: Record<string, unknown> }>,
		userMessages: [] as Array<{ content: unknown; options?: Record<string, unknown> }>,
		commands,
	};

	// -- scripted UI -----------------------------------------------------------

	function nextAnswer(kind: DialogRecord["kind"], title: string): Answer {
		const answer = queue.shift();
		if (answer === undefined) throw new Error(`unscripted ${kind} dialog: ${JSON.stringify(title)}`);
		if (!titleMatches(answer.title, title)) {
			throw new Error(`${kind} dialog title ${JSON.stringify(title)} does not match the scripted ${String(answer.title)}`);
		}
		return answer;
	}

	function pick(choice: Choice, options: string[], title: string): string | undefined {
		if (choice === "esc") return undefined;
		if (typeof choice === "object" && !(choice instanceof RegExp))
			throw new Error(`scripted a text answer for a selection dialog: ${JSON.stringify(title)}`);
		const found = typeof choice === "string" ? options.find((o) => o === choice) : options.find((o) => choice.test(o));
		if (found === undefined) throw new Error(`no option ${String(choice)} in ${JSON.stringify(options)} (dialog ${JSON.stringify(title)})`);
		return found;
	}

	const ui = {
		theme: {
			fg: (_color: string, text: string): string => text,
			bold: (text: string): string => text,
			bg: (_color: string, text: string): string => text,
		},
		async select(title: string, options: string[]): Promise<string | undefined> {
			dialogs.push({ kind: "select", title, options: [...options] });
			if (uiMode === "none") throw new Error(`dialog in a session without UI: ${JSON.stringify(title)}`);
			const { choice } = nextAnswer("select", title);
			if (choice === "hang") return new Promise(() => {});
			return pick(choice, options, title);
		},
		async input(title: string): Promise<string | undefined> {
			dialogs.push({ kind: "input", title, options: [] });
			if (uiMode === "none") throw new Error(`dialog in a session without UI: ${JSON.stringify(title)}`);
			const { choice } = nextAnswer("input", title);
			if (choice === "esc") return undefined;
			if (typeof choice === "object" && !(choice instanceof RegExp) && "input" in choice) return choice.input;
			throw new Error(`scripted a selection for a text input dialog: ${JSON.stringify(title)}`);
		},
		/**
		 * A panel: instantiate the component through its
		 * factory, read the option list off the rendered rows (stepping the selection), then press keys.
		 */
		custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: T) => void) => DialogComponent): Promise<T> {
			if (uiMode !== "tui") throw new Error("ui.custom is only available in tui mode");
			return new Promise<T>((resolve) => {
				const keybindings = { matches: () => false };
				const component = factory({ requestRender() {}, terminal: { rows: 60 } }, ui.theme, keybindings, resolve);
				const rows = (): string[] => component.render(240).map(strip);
				// a selected row is "> label"; the plan selector numbers its rows and puts the feedback field after the label
				const selected = (): string => {
					const row =
						rows()
							.find((l) => l.startsWith("> "))
							?.slice(2) ?? "";
					// the mode selector puts the description behind an em-dash; its label itself may contain padding spaces
					const dashed = row.replace(/^\d\. /, "").replace(/ — .*$/, "");
					const label = dashed.replace(/ {2}.*$/, "");
					return label.length >= 3 ? label : dashed.trimEnd();
				};
				const title = rows().join("\n");
				// Collect the rows. pi's select dialogs clamp at their ends; pi-tui's SettingsList
				// wraps around, so a walk can come back to where it started. Both are bounded here:
				// up until the selection stops moving (clamped) or a label repeats (wrapped), then
				// down for the rest. `labels` is in render order in both cases.
				const STEP_LIMIT = 128;
				const start = selected();
				const upOrder: string[] = [start];
				let wrapped = false;
				for (let i = 0; i < STEP_LIMIT; i++) {
					component.handleInput(KEYS.up);
					const now = selected();
					if (now === upOrder[upOrder.length - 1]) break; // clamped: the top does not move
					if (upOrder.includes(now)) {
						wrapped = true;
						break;
					}
					upOrder.push(now);
				}
				const labels: string[] = [];
				if (wrapped) {
					// the walk covered the whole cycle in reverse render order: turn it around, then
					// start at whichever label the render shows first
					const reversed = [...upOrder].reverse();
					const first = reversed.reduce((best, label) => (title.indexOf(label) < title.indexOf(best) ? label : best), reversed[0] ?? "");
					const at = Math.max(0, reversed.indexOf(first));
					labels.push(...reversed.slice(at), ...reversed.slice(0, at));
				} else {
					// the walk ended on the top row: list down from there
					labels.push(selected());
					for (let i = 0; i < STEP_LIMIT; i++) {
						component.handleInput(KEYS.down);
						const now = selected();
						if (now === labels[labels.length - 1] || labels.includes(now)) break;
						labels.push(now);
					}
				}
				// Reach a row: go to the first row (up comes round on a wrapping list and stops at the top of a
				// clamped one), then walk down to the target, which is in the list. Bounded either way.
				const walkTo = (label: string | undefined): void => {
					if (label === undefined || labels[0] === undefined) return;
					for (let i = 0; i < STEP_LIMIT && selected() !== labels[0]; i++) component.handleInput(KEYS.up);
					for (let i = 0; i < STEP_LIMIT && selected() !== label; i++) component.handleInput(KEYS.down);
				};
				dialogs.push({ kind: "custom", title, options: labels });
				const { choice } = nextAnswerFor(title, labels);
				// stays on screen until the extension closes it (its signal aborts): for tests of closing an open dialog
				if (choice === "hang") return;
				if (choice === "esc") return component.handleInput(KEYS.escape);
				if (typeof choice === "object" && !(choice instanceof RegExp)) {
					if ("keys" in choice) {
						// keys start where the dialog opened
						walkTo(start);
						for (const key of choice.keys) press(component, key);
						return;
					}
				}
				walkTo(pick(choice, labels, title));
				press(component, KEYS.enter);
			});
		},
		notify(message: string, type?: string): void {
			harness.notifications.push({ message, type });
		},
	};

	function nextAnswerFor(title: string, labels: string[]): Answer {
		try {
			return nextAnswer("custom", title);
		} catch (error) {
			throw new Error(`${(error as Error).message}\noptions: ${JSON.stringify(labels)}`);
		}
	}

	// one object per session, as in pi
	const sessionManager = {
		getBranch: () => harness.branch ?? entries,
		getSessionId: () => sessionId,
		// pi keeps one folder per project under <agent dir>/sessions
		getSessionDir: () => join(sandbox.agentDir, "sessions", "--project--"),
	};
	const makeContext = (): ExtensionContext =>
		// cast: only the parts of ExtensionContext the extension uses are provided
		({
			ui,
			mode: uiMode === "none" ? "print" : uiMode,
			hasUI: uiMode !== "none",
			cwd: sandbox.cwd,
			sessionManager,
			signal,
			isIdle: () => harness.idle,
			get model() {
				return harness.sessionModel;
			},
			modelRegistry: {
				getAll: () => [...harness.knownModels, ...(harness.sessionModel === undefined ? [] : [harness.sessionModel])],
				find: (provider: string, id: string) =>
					[...harness.knownModels, harness.sessionModel].find((model) => model?.provider === provider && model.id === id),
				hasConfiguredAuth: (model: { provider: string; id: string }) => !harness.noAuth.includes(`${model.provider}/${model.id}`),
				getAvailable: () =>
					[...harness.knownModels, ...(harness.sessionModel === undefined ? [] : [harness.sessionModel])].filter(
						(model) => !harness.noAuth.includes(`${model.provider}/${model.id}`),
					),
				streamSimple(
					model: { provider: string; id: string },
					context: { messages: Array<{ content: Array<{ type: string; text?: string }> }> },
					requestOptions: Record<string, unknown> & { signal?: AbortSignal },
				) {
					const prompt = context.messages.flatMap((message) => message.content.map((block) => block.text ?? "")).join("");
					harness.modelCalls.push({ model: `${model.provider}/${model.id}`, prompt, options: requestOptions });
					return {
						result: async () => {
							const reply = harness.modelReply(prompt, model);
							if (reply instanceof Error) throw reply;
							if (reply === "hang")
								return await new Promise((resolve) => {
									const stop = () => resolve({ role: "assistant", content: [], stopReason: "aborted" });
									if (requestOptions.signal?.aborted) stop();
									requestOptions.signal?.addEventListener("abort", stop, { once: true });
								});
							return { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" };
						},
					};
				},
			},
		}) as unknown as ExtensionContext;

	// cast: the fake implements the part of ExtensionAPI that the extension calls
	const pi = {
		events: {
			on: (channel: string, listener: (data: unknown) => void) =>
				void listeners.set(channel, [...(listeners.get(channel) ?? []), listener]),
			emit: (channel: string, data: unknown) => emit(channel, data),
		},
		on: (event: string, handler: Handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, spec: CommandSpec) => void commands.set(name, spec),
		registerEntryRenderer: (type: string, renderer: Parameters<typeof entryRenderers.set>[1]) => void entryRenderers.set(type, renderer),
		appendEntry: (customType: string, data?: unknown) => push({ type: "custom", customType, data }),
		sendUserMessage: (content: unknown, sent?: Record<string, unknown>) => void harness.userMessages.push({ content, options: sent }),
		getCommands: () => (options.commands ?? []).map(({ name, path }) => ({ name, source: "extension", sourceInfo: { path } })),
	} as unknown as ExtensionAPI;
	function emit(channel: string, data: unknown): void {
		for (const listener of listeners.get(channel) ?? []) listener(data);
	}
	const mod = (await import(`${new URL("../../extensions/index.ts", import.meta.url).href}?fresh=${instances}`)) as {
		default: (pi: ExtensionAPI) => void;
	};
	mod.default(pi);

	async function fire(event: string, payload: Record<string, unknown>): Promise<unknown[]> {
		const results: unknown[] = [];
		for (const handler of handlers.get(event) ?? []) results.push(await handler({ type: event, ...payload }, makeContext()));
		return results;
	}

	return Object.assign(harness, {
		answer: (title: RegExp | string, choice: Choice) => void queue.push({ title, choice }),
		emit,
		/** Any event, with what each handler returned. */
		fire,
		session: async (reason = "startup") => void (await fire("session_start", { reason })),
		prompt: (text: string) => fire("before_agent_start", { messageType: "user", prompt: text, systemPrompt: "BASE" }),
		/**
		 * A message as pi takes it: `input`, then its delivery. `queued` returns before the delivery, which is the
		 * function it returns. `expanded` is what a skill or template made of it.
		 */
		async say(text: string, opts: { source?: string; queued?: "steer" | "followUp"; expanded?: string } = {}) {
			await fire("input", { text, source: opts.source ?? "interactive", streamingBehavior: opts.queued });
			const content = [{ type: "text", text: opts.expanded ?? text }];
			const deliver = async (): Promise<void> => {
				await fire("message_start", { message: { role: "user", content } });
				push({ type: "message", message: { role: "user", content } });
			};
			if (opts.queued !== undefined) return deliver;
			for (const result of await fire("before_agent_start", { messageType: "user", prompt: opts.expanded ?? text, systemPrompt: "BASE" })) {
				const message = (result as { message?: Record<string, unknown> } | undefined)?.message;
				if (message !== undefined) push({ type: "custom_message", ...message });
			}
			await deliver();
			return deliver;
		},
		/** The model's answer as the session keeps it, then the end of its turn. */
		async answers(text: string) {
			push({ type: "message", message: assistantMessage(text) });
			return this.turnEnd(assistantMessage(text));
		},
		tree: async () => void (await fire("session_tree", { newLeafId: null, oldLeafId: null })),
		settle: async (settled: { aborted?: boolean } = {}) => void (await fire("agent_settled", { aborted: settled.aborted ?? false })),
		shutdown: async (reason = "quit") => void (await fire("session_shutdown", { reason })),
		tool: (toolName: string, input: Record<string, unknown>, opts: { id?: string } = {}) =>
			fire("tool_call", { toolCallId: opts.id ?? `call-${++idCounter}`, toolName, input }),
		/** The result as the model reads it: the last handler that replaced the content. */
		async toolResult(
			toolCallId: string,
			input: Record<string, unknown> = {},
			opts: { toolName?: string; isError?: boolean; parentToolCallId?: string; content?: Array<{ type: "text"; text: string }> } = {},
		) {
			const results = await fire("tool_result", { toolCallId, input, content: [], isError: false, ...opts });
			return results
				.filter((result): result is { content: unknown[] } => (result as { content?: unknown } | undefined)?.content !== undefined)
				.at(-1);
		},
		/** `keptFrom`: the first entry the compaction keeps; nothing before it when absent. */
		async compact(opts: { keptFrom?: string } = {}) {
			push({ type: "compaction", summary: "summary", firstKeptEntryId: opts.keptFrom ?? null });
			await fire("session_compact", { compactionEntry: entries.at(-1) });
		},
		/** `continueBefore`: what an extension loaded earlier proposed. */
		async turnEnd(
			message: unknown,
			opts: { outcome?: "completed" | "aborted" | "error"; toolResults?: unknown[]; continueBefore?: boolean } = {},
		) {
			const proposal: Array<Record<string, unknown>> = [];
			let cont = opts.continueBefore ?? false;
			for (const handler of handlers.get("turn_end") ?? []) {
				const event = {
					type: "turn_end",
					turnIndex: 1,
					message,
					toolResults: opts.toolResults ?? [],
					messageEntryId: `e${idCounter}`,
					toolResultEntryIds: [],
					entries: [...proposal],
					continue: cont,
					outcome: opts.outcome ?? "completed",
					context: {},
				};
				const result = (await handler(event, makeContext())) as { entries?: unknown[]; continue?: boolean } | undefined;
				if (result?.entries !== undefined) {
					proposal.length = 0;
					proposal.push(...(result.entries as Array<Record<string, unknown>>));
				}
				if (typeof result?.continue === "boolean") cont = result.continue;
			}
			// pi commits the drafts after every handler has seen them, in list order
			for (const draft of proposal) push(draft);
			return { continue: cont };
		},
		/** The texts of the hidden messages of one type, in order. */
		delivered: (customType: string) =>
			entries.filter((e) => e.type === "custom_message" && e.customType === customType).map((e) => String(e.content)),
		/** The data of the custom entries of one type, in order. */
		records: <T = Record<string, unknown>>(customType: string) =>
			entries.filter((e) => e.type === "custom" && e.customType === customType).map((e) => e.data as T),
		renderEntry(customType: string, data: unknown, opts: { expanded?: boolean } = {}): string[] {
			const component = entryRenderers.get(customType)?.({ data }, { expanded: opts.expanded === true }, ui.theme);
			return component === undefined ? [] : component.render(160).map(strip);
		},
		async command(name: string, args = "") {
			const spec = commands.get(name);
			assert.ok(spec, `command /${name} is not registered`);
			await spec.handler(args, makeContext());
		},
	});
}
