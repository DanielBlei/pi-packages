// A real pi session for tests: pi's SDK (createAgentSession), its extension
// runner, event bus, session manager and built-in CacheWarmer, with only the
// model provider faked. Optionally the real pi-subagents extension is loaded
// into the same session, as `pi install` would.
//
// The fake provider keeps a prompt cache like Anthropic's: a request that
// arrives while the cache is alive reads the cached prefix, otherwise it pays
// a cache write. Its cache expires CACHE_EXPIRES_MS after the last request
// (warms included), much sooner than real, so a test can wait it out in a few
// seconds. It declares `promptCache.short = 11` seconds to pi, which makes pi
// refresh after 1 second (min(0.9 · ttl, ttl − 10 s)).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import cacheWarm from "../extensions/index.ts";

/** Size of the first real prompt; each later real request adds GROWTH tokens. */
export const PROMPT = 20_000;
const GROWTH = 500;
/** The fake provider's own cache lifetime: shorter than declared, see above. */
export const CACHE_EXPIRES_MS = 2_500;
/** Dollars per million tokens, Anthropic Sonnet-like. */
const RATES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

export interface HostOptions {
	/** Model fields to override; `promptCache: undefined` makes it unwarmable by pi. */
	model?: Record<string, unknown>;
	/** A gateway that bills warms but does not serve them from cache. */
	warmsMissCache?: boolean;
	/** pi settings, merged over `{cacheWarming: "idle"}`. */
	settings?: Record<string, unknown>;
	/** pi-subagents-cache-warm.json contents. */
	config?: Record<string, unknown>;
	/** Load the real pi-subagents extension. */
	subagents?: boolean;
	/** Register a no-op turn_end handler, as pi-subagents always does: the trigger for pi#10956. */
	turnEndHandler?: boolean;
	/** Save the session to a file, as pi normally does. */
	persist?: boolean;
	/** <agent dir>/models.json contents; the model is then picked by id, so its overrides apply. */
	modelsJson?: unknown;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
}

export interface Host {
	session: any;
	bus: any;
	sessionId: string;
	agentDir: string;
	notices: { message: string; type?: string }[];
	/** The current status line text, if any. */
	status: () => string | undefined;
	/** Provider requests, in order. */
	requests: { warm: boolean; usage: Usage }[];
	entries: () => any[];
	/** Usage entries of forced warms ("extension override"). */
	forcedWarms: () => any[];
	/** All cache_warm usage entries. */
	allWarms: () => any[];
	assistants: () => any[];
	messages: () => string[];
	prompt: (text: string) => Promise<void>;
	/** Wake the main agent the way pi-subagents does: a custom message with triggerTurn. */
	wake: (text: string) => Promise<void>;
	/** Append a custom message without triggering a turn, as an idle notify does. */
	notify: (customType: string, content: string) => void;
	command: (args: string) => Promise<void>;
	waitFor: (condition: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
	/** Shut the session down as pi does on quit: session_shutdown, then dispose. */
	dispose: () => Promise<void>;
}

/** The installed pi-subagents package directory, or undefined when it is not installed. */
export function subagentsDir(): string | undefined {
	try {
		return dirname(fileURLToPath(import.meta.resolve("pi-subagents")));
	} catch {
		return undefined;
	}
}

export async function startPi(options: HostOptions = {}): Promise<Host> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-cache-warm-pi-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// pi-subagents keeps run and result files under this root.
	process.env.PI_SUBAGENTS_TEMP_ROOT = join(agentDir, "subagents-tmp");
	if (options.config) writeFileSync(join(agentDir, "pi-subagents-cache-warm.json"), JSON.stringify(options.config));
	if (options.modelsJson) writeFileSync(join(agentDir, "models.json"), JSON.stringify(options.modelsJson));

	const model: any = {
		id: "fake-model",
		name: "Fake",
		api: "fake-api",
		provider: "fake",
		baseUrl: "http://fake.invalid",
		input: ["text"],
		reasoning: false,
		cost: RATES,
		promptCache: { short: 11 },
		contextWindow: 200_000,
		maxTokens: 8192,
		...options.model,
	};

	const requests: Host["requests"] = [];
	let cached = 0;
	let cacheExpiresAt = 0;
	let realRequests = 0;

	const respond = (warm: boolean): Usage => {
		const alive = cached > 0 && Date.now() < cacheExpiresAt;
		let usage: Omit<Usage, "cost">;
		if (warm) {
			// A replay of the last real request: the same prompt, one output token.
			const read = alive && !options.warmsMissCache ? cached : 0;
			usage = {
				input: options.warmsMissCache ? cached : 0,
				output: 1,
				cacheRead: read,
				cacheWrite: alive || options.warmsMissCache ? 0 : cached,
			};
		} else {
			const prompt = PROMPT + GROWTH * realRequests++;
			const read = alive ? cached : 0;
			usage = { input: 200, output: 20, cacheRead: read, cacheWrite: prompt - read - 200 };
			cached = prompt - 200;
		}
		if (!options.warmsMissCache || !warm) cacheExpiresAt = Date.now() + CACHE_EXPIRES_MS;
		// The model's own rates, so what is billed matches pi's estimates.
		const rates: typeof RATES = model.cost;
		const total =
			(usage.input * rates.input + usage.output * rates.output + usage.cacheRead * rates.cacheRead + usage.cacheWrite * rates.cacheWrite) /
			1e6;
		return { ...usage, cost: { total } };
	};

	const fakeProvider = (api: any) => {
		api.registerProvider("fake", {
			baseUrl: "http://fake.invalid",
			apiKey: "fake-key",
			api: "fake-api",
			models: [model],
			streamSimple: (m: any, _context: unknown, streamOptions?: { maxTokens?: number }) => {
				const warm = streamOptions?.maxTokens === 1;
				const usage = respond(warm);
				requests.push({ warm, usage });
				const message: any = {
					role: "assistant",
					content: [{ type: "text", text: warm ? "" : "ok" }],
					api: m.api,
					provider: m.provider,
					model: m.id,
					usage: {
						...usage,
						totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost.total },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
		});
	};

	let piApi: any;
	const capture = (api: any) => {
		piApi = api;
	};

	const bus = createEventBus();
	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "idle",
		compaction: { enabled: false },
		...options.settings,
	} as any);
	const extensionPaths: string[] = [];
	if (options.subagents) {
		const dir = subagentsDir();
		if (!dir) throw new Error("pi-subagents is not installed");
		extensionPaths.push(dir);
	}
	const resourceLoader = new DefaultResourceLoader({
		cwd: agentDir,
		agentDir,
		settingsManager,
		eventBus: bus,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: extensionPaths,
		extensionFactories: [
			fakeProvider,
			capture,
			...(options.turnEndHandler ? [(api: any) => api.on("turn_end", () => undefined)] : []),
			cacheWarm,
		],
	});
	await resourceLoader.reload();
	const errors = resourceLoader.getExtensions().errors;
	if (errors.length > 0) throw new Error(`extensions failed to load: ${JSON.stringify(errors)}`);

	const { session } = await createAgentSession({
		cwd: agentDir,
		agentDir,
		resourceLoader,
		settingsManager,
		sessionManager: options.persist ? SessionManager.create(agentDir, join(agentDir, "sessions")) : SessionManager.inMemory(agentDir),
		model,
		thinkingLevel: "off",
		noTools: "all",
	});

	const notices: Host["notices"] = [];
	let status: string | undefined;
	// pi spreads this object, so it must have own methods (a Proxy would not do).
	const ui: Record<string, unknown> = {};
	for (const key of [
		"select",
		"confirm",
		"input",
		"onTerminalInput",
		"setWorkingMessage",
		"setWorkingVisible",
		"setWorkingIndicator",
		"setHiddenThinkingLabel",
		"setWidget",
		"setFooter",
		"setHeader",
		"setTitle",
		"custom",
		"pasteToEditor",
		"setEditorText",
		"getEditorText",
		"editor",
		"addAutocompleteProvider",
		"setEditorComponent",
		"getEditorComponent",
		"getAllThemes",
		"getTheme",
		"setTheme",
		"getToolsExpanded",
		"setToolsExpanded",
	]) {
		ui[key] = () => undefined;
	}
	ui.notify = (message: string, type?: string) => notices.push({ message, type });
	ui.setStatus = (key: string, text: string | undefined) => {
		if (key === "subagents-cache-warm") status = text;
	};
	if (options.modelsJson) {
		// Select the model as /model does, from pi's registry, where models.json overrides apply.
		const resolved = session.modelRuntime.getModel("fake", "fake-model");
		if (!resolved) throw new Error("fake/fake-model is not in pi's model registry");
		await session.setModel(resolved);
	}
	await session.bindExtensions({ uiContext: ui as any, mode: "interactive" as any });

	const entries = () => session.sessionManager.getBranch() as any[];
	const assistants = () => entries().filter((e) => e.type === "message" && e.message.role === "assistant");
	const allWarms = () => entries().filter((e) => e.type === "usage" && e.kind === "cache_warm");

	const waitFor = async (condition: () => boolean, label: string, timeoutMs = 8_000) => {
		const until = Date.now() + timeoutMs;
		while (!condition()) {
			if (Date.now() > until) {
				throw new Error(
					`timed out waiting for ${label}\nnotices:\n${notices.map((n) => n.message).join("\n")}\nrequests: ${JSON.stringify(requests)}`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	};

	return {
		session,
		bus,
		// What pi-subagents puts in its events' `sessionId`.
		sessionId: session.sessionManager.getSessionFile() ?? session.sessionManager.getSessionId(),
		agentDir,
		notices,
		status: () => status,
		requests,
		entries,
		forcedWarms: () => allWarms().filter((e) => e.note === "extension override"),
		allWarms,
		assistants,
		messages: () => notices.map((n) => n.message),
		prompt: async (text) => {
			await session.prompt(text);
		},
		wake: async (text) => {
			const before = assistants().length;
			piApi.sendMessage({ customType: "subagent-notify", content: text, display: true }, { triggerTurn: true });
			await waitFor(() => assistants().length > before && session.isIdle, "the wake-up turn");
		},
		notify: (customType: string, content: string) => {
			piApi.sendMessage({ customType, content, display: false });
		},
		command: async (args) => {
			await session.prompt(`/subagents-cache-warm ${args}`);
		},
		waitFor,
		dispose: async () => {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			rmSync(agentDir, { recursive: true, force: true });
		},
	};
}

/** Prompt size of a usage record, as pi computes it. */
export function promptOf(usage: { input: number; cacheRead: number; cacheWrite: number }): number {
	return usage.input + usage.cacheRead + usage.cacheWrite;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
