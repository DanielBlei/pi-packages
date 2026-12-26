/** The real pi with a scripted model, for the suite in this folder: sessions, extensions and dialogs are pi's own. */
import { after, mock } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxContentBlock, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createAgentSessionRuntime,
	DefaultResourceLoader,
	initTheme,
	type ExtensionAPI,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RULEBOOK = join(ROOT, "pi-rulebook", "extensions", "index.ts");
export const KEEPER = join(ROOT, "pi-keeper", "extensions", "index.ts");
/** The last release that cannot stand down. */
export const OLD_KEEPER = join(ROOT, "node_modules", "pi-keeper-0.2.4", "extensions", "index.ts");

initTheme("dark");
process.env.PI_KEEPER_BELL = "0";
process.env.PI_OFFLINE = "1";
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_SUBAGENT_RUNNER_PID;

const made: string[] = [];
const running: Array<{ close(): Promise<void> }> = [];
after(async () => {
	for (const pi of running) await pi.close();
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

export interface Home {
	readonly cwd: string;
	readonly agentDir: string;
}

/** An empty project and agent folder. */
export function home(): Home {
	const root = mkdtempSync(join(tmpdir(), "pi-compat-"));
	made.push(root);
	const it = { cwd: join(root, "project"), agentDir: join(root, "agent") };
	mkdirSync(join(it.cwd, ".git"), { recursive: true });
	mkdirSync(it.agentDir, { recursive: true });
	return it;
}

export const CLAIM = "All tests pass.";
/** A rule that CLAIM breaks, in pi-keeper's folder unless `folder` is given. */
export function writeRule(at: Home, folder = join(at.agentDir, "pi-keeper", "rules"), fields = ""): void {
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "claims.md"),
		`---\ndescription: No claims without proof.\ncondition: (?i)\\ball tests pass\\b\n${fields}---\nRun them.\n`,
	);
}

type Inline = (pi: ExtensionAPI) => void;
export interface PiOptions {
	/** Extensions in load order: files, or code. */
	readonly load: Array<string | Inline>;
	/** `tui` has a UI; `print` is `pi -p` and an in-process subagent. */
	readonly mode?: "tui" | "rpc" | "print";
	/** A session file to resume. */
	readonly resume?: string;
	/** Answers a selection dialog; undefined leaves it open. */
	readonly select?: (title: string, options: string[]) => string | undefined;
}

interface Component {
	render(width: number): string[];
	handleInput(data: string): void;
}

/** Picks an option of a dialog drawn by an extension, as `select` picks one of pi's. */
function answer(component: Component, select: NonNullable<PiOptions["select"]>): void {
	const rows = (): string[] => component.render(240);
	const wanted = select(rows().join("\n"), []);
	if (wanted === undefined) return;
	for (let i = 0; i < 10; i++) {
		if (rows().some((row) => row.startsWith(`> ${wanted}`))) {
			// past the Enter guard, which reads this clock
			const later = performance.now() + 1000;
			const clock = mock.method(performance, "now", () => later);
			try {
				return component.handleInput("\r");
			} finally {
				clock.mock.restore();
			}
		}
		component.handleInput("\x1b[B");
	}
}

export type Pi = Awaited<ReturnType<typeof openPi>>;

export async function openPi(at: Home, options: PiOptions) {
	const mode = options.mode ?? "tui";
	process.env.PI_CODING_AGENT_DIR = at.agentDir;
	const faux = fauxProvider({ tokensPerSecond: undefined });
	const notices: string[] = [];
	const dialogs: string[] = [];
	const errors: string[] = [];
	const quiet = Object.fromEntries(
		[
			"setStatus",
			"setWidget",
			"setWorkingMessage",
			"setWorkingVisible",
			"setWorkingIndicator",
			"setHeader",
			"setFooter",
			"setTitle",
			"setEditorText",
		].map((name) => [name, () => undefined]),
	);
	const ui = {
		...quiet,
		notify: (message: string, type = "info") => void notices.push(`${type}: ${message}`),
		select: (title: string, choices: string[], opts?: { signal?: AbortSignal }) => {
			dialogs.push(title);
			const answer = options.select?.(title, choices);
			if (answer !== undefined) return Promise.resolve(choices.find((choice) => choice.startsWith(answer)));
			return new Promise((resolve) => opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
		},
		// stays open, as when nobody answers, unless `select` answers it
		custom: (factory: (...args: unknown[]) => Component) => {
			dialogs.push("custom");
			return new Promise((resolve) => {
				open.push(resolve);
				if (options.select !== undefined)
					answer(factory({ requestRender() {}, terminal: { rows: 60 } }, ui.theme, {}, resolve), options.select);
			});
		},
		getEditorText: () => "",
		theme: { fg: (_: string, text: string) => text, bold: (text: string) => text, bg: (_: string, text: string) => text },
	};
	/** The extension files; pi's loader reads this array at every `/reload`. */
	const files = options.load.filter((one) => typeof one === "string");
	/** Closes the dialogs `custom` has open, as Esc does. */
	const open: Array<(value?: unknown) => void> = [];
	const modelRuntime = await ModelRuntime.create({ authPath: join(at.agentDir, "auth.json"), modelsPath: null } as never);
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "none",
		models: [model],
		streamSimple: faux.provider.streamSimple.bind(faux.provider),
	} as never);

	const runtime = await createAgentSessionRuntime(
		async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } } as never);
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noThemes: true,
				noContextFiles: true,
				noPromptTemplates: true,
				additionalExtensionPaths: files,
				extensionFactories: options.load.filter((one) => typeof one !== "string"),
			});
			await resourceLoader.reload();
			const created = await createAgentSession({
				cwd,
				agentDir,
				modelRuntime,
				model,
				resourceLoader,
				settingsManager,
				sessionManager,
				...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
			});
			return { ...created, services: { cwd, agentDir, modelRuntime } as never, diagnostics: [] };
		},
		{
			cwd: at.cwd,
			agentDir: at.agentDir,
			sessionManager:
				options.resume === undefined
					? SessionManager.create(at.cwd, join(at.agentDir, "sessions", "project"))
					: SessionManager.open(options.resume),
		},
	);
	const bind = (session: AgentSession): Promise<void> =>
		session.bindExtensions({
			mode,
			...(mode !== "print" ? { uiContext: ui as never } : {}),
			onError: (error) => void errors.push(`${error.extensionPath}: ${error.error}`),
		});
	runtime.setRebindSession(bind);
	await bind(runtime.session);

	const pi = {
		runtime,
		notices,
		dialogs,
		/** What pi reported about extensions that threw. */
		errors,
		/** `pi install` or `pi remove`, then `/reload`. */
		async reloadWith(...paths: string[]): Promise<void> {
			files.splice(0, files.length, ...paths);
			await runtime.session.reload();
		},
		closeDialogs: () => {
			for (const close of open.splice(0)) close();
		},
		get session() {
			return runtime.session;
		},
		get entries() {
			return runtime.session.sessionManager.getBranch() as unknown as Array<
				Record<string, unknown> & { type: string; customType?: string }
			>;
		},
		/** Type names of the custom entries and messages in the branch, in order. */
		get types(): string[] {
			return pi.entries.flatMap((entry) => (typeof entry.customType === "string" ? [entry.customType] : []));
		},
		get corrections(): number {
			return pi.types.filter((type) => type === "pi-keeper-rule" || type === "pi-rulebook-correction").length;
		},
		/** Send a prompt; the model gives these answers, then "ok". */
		say: (...answers: Array<string | FauxContentBlock>): Promise<void> => pi.ask("go", ...answers),
		async ask(prompt: string, ...answers: Array<string | FauxContentBlock>): Promise<void> {
			faux.setResponses([...answers, "ok", "ok", "ok"].map((answer) => fauxAssistantMessage(answer)));
			await runtime.session.prompt(prompt);
		},
		commands: (): string[] =>
			runtime.session.extensionRunner
				.getRegisteredCommands()
				.map((command) => command.invocationName)
				.sort(),
		templates: (): string[] => runtime.session.promptTemplates.map((template) => `${template.name} ${template.filePath}`),
		reload: () => runtime.session.reload(),
		file: () => runtime.session.sessionManager.getSessionFile() as string,
		async close(): Promise<void> {
			if (running.includes(pi)) running.splice(running.indexOf(pi), 1);
			await runtime.dispose();
		},
	};
	running.push(pi);
	return pi;
}
