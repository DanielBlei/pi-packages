import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import sessionTopic from "../extensions/index.ts";

// The extension reads its settings from the agent dir; never the real one.
const agentDir = mkdtempSync(join(tmpdir(), "session-topic-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
for (const key of Object.keys(process.env)) if (key.startsWith("PI_SESSION_TOPIC_")) delete process.env[key];
after(() => rmSync(agentDir, { recursive: true, force: true }));

interface Reply {
	text?: string;
	stopReason?: string;
	errorMessage?: string;
}
interface Request {
	text: string;
	options: { signal: AbortSignal; temperature?: number; reasoning?: string };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const skillBlock = (name: string) => `<skill name="${name}" location="/s/${name}/SKILL.md">\nDo it.\n</skill>`;

/** A session with a fake pi and ctx. `start()` again on the same session is a reload. */
function session(init: { name?: string; history?: string[] } = {}) {
	const data = {
		name: init.name,
		branch: (init.history ?? []).map(userEntry),
		requests: [] as Request[],
		notices: [] as string[],
		reply: (() => ({ text: "Generated title" })) as (request: Request) => Reply | Promise<Reply>,
		reasoning: false,
	};

	function start() {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
		const ctx = {
			get model() {
				return { provider: "fake", id: "small", reasoning: data.reasoning };
			},
			ui: { notify: (message: string) => data.notices.push(message) },
			sessionManager: { getSessionId: () => "s1", getBranch: () => data.branch },
			modelRegistry: {
				find: () => undefined,
				getAll: () => [],
				hasConfiguredAuth: () => false,
				streamSimple: (_model: unknown, context: any, options: Request["options"]) => {
					const request = { text: context.messages[0].content[0].text as string, options };
					data.requests.push(request);
					return {
						result: async () => {
							const reply = await data.reply(request);
							return {
								role: "assistant",
								content: reply.text ? [{ type: "text", text: reply.text }] : [],
								stopReason: reply.stopReason ?? (reply.errorMessage ? "error" : "stop"),
								errorMessage: reply.errorMessage,
							};
						},
					};
				},
			},
		};
		sessionTopic({
			on: (event: string, handler: any) => handlers.set(event, handler),
			registerCommand: (name: string, command: any) => commands.set(name, command.handler),
			getSessionName: () => data.name,
			setSessionName: (name: string) => {
				data.name = name;
			},
		} as any);
		handlers.get("session_start")!({}, ctx);

		return {
			/** As pi does: the prompt joins the branch only after before_agent_start. */
			async prompt(text: string) {
				handlers.get("before_agent_start")!({ prompt: text }, ctx);
				data.branch.push(userEntry(text));
				await tick();
			},
			async command(name: string, args = "") {
				await commands.get(name)!(args, ctx);
			},
			async shutdown() {
				handlers.get("session_shutdown")!({}, ctx);
				await tick();
			},
		};
	}

	return Object.assign(data, { start });
}

function userEntry(text: string) {
	return { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

/** A reply the test releases by hand, so something can happen while it is in flight. */
function held() {
	let release!: (reply: Reply) => void;
	const promise = new Promise<Reply>((resolve) => {
		release = resolve;
	});
	return { reply: () => promise, release };
}

test("names an unnamed session from its first prompt", async () => {
	const s = session();
	await s.start().prompt("fix the CI pipeline");
	assert.equal(s.name, "Generated title");
	assert.equal(s.requests.length, 1);
});

test("T1: a /name typed while the title request runs is kept", async () => {
	const s = session();
	const slow = held();
	s.reply = slow.reply;
	await s.start().prompt("fix the CI pipeline");
	s.name = "My own name";
	slow.release({ text: "Late title" });
	await tick();
	assert.equal(s.name, "My own name");
});

test("T1: a /name typed while the provisional name is being replaced is kept", async () => {
	const s = session();
	const run = s.start();
	await run.prompt(skillBlock("review"));
	const slow = held();
	s.reply = slow.reply;
	await run.prompt("check the auth change");
	s.name = "My own name";
	slow.release({ text: "Late title" });
	await tick();
	assert.equal(s.name, "My own name");
});

test("T1: a /name typed while /topic runs is kept", async () => {
	const s = session({ name: "Old title", history: ["fix the CI pipeline"] });
	const slow = held();
	s.reply = slow.reply;
	const running = s.start().command("topic");
	await tick();
	s.name = "My own name";
	slow.release({ text: "Late title" });
	await running;
	assert.equal(s.name, "My own name");
});

test("T1: /topic still replaces a name that did not change", async () => {
	const s = session({ name: "Old title", history: ["fix the CI pipeline"] });
	await s.start().command("topic");
	assert.equal(s.name, "Generated title");
});

async function requestsOnRepeatedError(reply: Reply): Promise<number> {
	const s = session();
	s.reply = () => reply;
	const run = s.start();
	for (let i = 0; i < 7; i++) await run.prompt("fix the CI pipeline");
	return s.requests.length;
}

test("T2: a 4xx stops after 2 attempts", async () => {
	for (const errorMessage of [
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 512 is too large"}}',
		'401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
		"404 The model `typo` does not exist",
	]) {
		assert.equal(await requestsOnRepeatedError({ errorMessage }), 2, errorMessage);
	}
});

test("T2: network errors, timeouts, 429 and 5xx retry up to 5 times", async () => {
	for (const errorMessage of [
		"Connection error.",
		"fetch failed",
		"Request timed out.",
		'429 {"type":"error","error":{"type":"rate_limit_error"}}',
		'529 {"type":"error","error":{"type":"overloaded_error"}}',
		"503 Service Unavailable",
		"522 status code (no body)",
	]) {
		assert.equal(await requestsOnRepeatedError({ errorMessage }), 5, errorMessage);
	}
	assert.equal(await requestsOnRepeatedError({ stopReason: "aborted", errorMessage: "Request was aborted" }), 5);
});

test("T3: a reasoning model gets minimal effort and no temperature", async () => {
	const s = session();
	s.reasoning = true;
	await s.start().prompt("fix the CI pipeline");
	assert.equal(s.requests[0].options.reasoning, "minimal");
	assert.equal("temperature" in s.requests[0].options, false);
});

test("T4: the title comes from the first user message of the branch", async () => {
	const s = session({ history: ["migrate the billing service"] });
	await s.start().prompt("yes, commit it");
	assert.match(s.requests[0].text, /migrate the billing service/);
	assert.doesNotMatch(s.requests[0].text, /yes, commit it/);
});

test("T4: a retry after a failure still titles the first prompt", async () => {
	const s = session();
	s.reply = () => ({ errorMessage: "fetch failed" });
	const run = s.start();
	await run.prompt("migrate the billing service");
	await run.prompt("yes, commit it");
	assert.match(s.requests[1].text, /migrate the billing service/);
});

test("T5: a bare skill is named from the skill name without a model call", async () => {
	const s = session();
	await s.start().prompt(skillBlock("review"));
	assert.equal(s.name, 'Run the "review" skill');
	assert.equal(s.requests.length, 0);
});

test("T5: the first prompt with words replaces the provisional name, also after a reload", async () => {
	for (const reload of [false, true]) {
		const s = session();
		let run = s.start();
		await run.prompt(skillBlock("review"));
		if (reload) run = s.start();
		await run.prompt("check the auth change");
		assert.equal(s.name, "Generated title", `reload=${reload}`);
		assert.match(s.requests[0].text, /check the auth change/);
	}
});

test("T5: a failed replacement is retried after a reload", async () => {
	const s = session();
	await s.start().prompt(skillBlock("review"));
	s.reply = () => ({ errorMessage: "fetch failed" });
	await s.start().prompt("check the auth change");
	s.reply = () => ({ text: "Auth check" });
	await s.start().prompt("yes");
	assert.equal(s.name, "Auth check");
	assert.match(s.requests.at(-1)!.text, /check the auth change/);
});

test("T5: a name of the user's own is never replaced", async () => {
	for (const name of ["My own name", 'Run the "deploy" skill']) {
		const s = session();
		await s.start().prompt(skillBlock("review"));
		s.name = name;
		await s.start().prompt("check the auth change");
		assert.equal(s.name, name);
		assert.equal(s.requests.length, 0);
	}
	// The same words as a provisional name, in a session no bare skill started.
	const s = session({ name: 'Run the "review" skill', history: ["check the auth change"] });
	await s.start().prompt("yes, commit it");
	assert.equal(s.name, 'Run the "review" skill');
	assert.equal(s.requests.length, 0);
});

async function debugLines(fn: () => Promise<void>): Promise<string> {
	const write = process.stderr.write;
	let out = "";
	process.env.PI_SESSION_TOPIC_DEBUG = "1";
	process.stderr.write = ((chunk: unknown) => {
		out += String(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		await fn();
	} finally {
		process.stderr.write = write;
		delete process.env.PI_SESSION_TOPIC_DEBUG;
	}
	return out;
}

test("T7: a title model that does not resolve leaves a debug line", async () => {
	process.env.PI_SESSION_TOPIC_MODEL = "fake/typo";
	try {
		const s = session();
		const out = await debugLines(() => s.start().prompt("fix the CI pipeline"));
		assert.equal(s.requests.length, 0);
		assert.match(out, /fake\/typo/);
	} finally {
		delete process.env.PI_SESSION_TOPIC_MODEL;
	}
});

test("T7: /session-topic model warns when the model does not resolve", async () => {
	const s = session();
	const run = s.start();
	try {
		await run.command("session-topic", "model fake/typo");
		assert.match(s.notices.join("\n"), /"fake\/typo" does not resolve/);
		s.notices.length = 0;
		await run.command("session-topic", "model session");
		assert.doesNotMatch(s.notices.join("\n"), /does not resolve/);
	} finally {
		await run.command("session-topic", "reset");
	}
});

test("T8: shutdown aborts the request and counts no failure", async () => {
	const s = session();
	s.reply = (request) =>
		new Promise((resolve) => {
			request.options.signal.addEventListener("abort", () => resolve({ stopReason: "aborted", errorMessage: "Request was aborted" }));
		});
	const out = await debugLines(async () => {
		const run = s.start();
		await run.prompt("fix the CI pipeline");
		assert.equal(s.requests[0].options.signal.aborted, false);
		await run.shutdown();
	});
	assert.equal(s.requests[0].options.signal.aborted, true);
	assert.equal(s.name, undefined);
	assert.doesNotMatch(out, /auto error/);
});
