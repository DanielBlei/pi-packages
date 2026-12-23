/** Sandboxes and rule files the integration tests share. */
import { after, afterEach } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assistantMessage, type Harness, makeSandbox, type Sandbox, startPi, type StartOptions } from "./pi.ts";

const sandboxes: Sandbox[] = [];
const running: Harness[] = [];
after(() => {
	for (const sandbox of sandboxes) sandbox.cleanup();
});
afterEach(async () => {
	for (const harness of running.splice(0)) await harness.shutdown();
});

export function sandboxed(): Sandbox {
	delete process.env.TMPDIR;
	const sandbox = makeSandbox();
	sandboxes.push(sandbox);
	return sandbox;
}

/** A harness that is shut down after the test. */
export async function start(sandbox: Sandbox, options: Omit<StartOptions, "sandbox"> = {}): Promise<Harness> {
	const h = await startPi({ sandbox, ...options });
	running.push(h);
	return h;
}

export const userRules = (sandbox: Sandbox): string => join(sandbox.agentDir, "pi-rulebook", "rules");
export const projectRules = (sandbox: Sandbox): string => join(sandbox.cwd, ".pi", "rulebook");
export const stateOf = (sandbox: Sandbox, name: string): string => join(sandbox.agentDir, "pi-rulebook", name);

/** Write a rule file; `dir` is the user's folder unless given. */
export function writeRule(sandbox: Sandbox, name: string, fields: string, body: string, dir = userRules(sandbox)): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, name);
	writeFileSync(file, `---\n${fields}\n---\n${body}\n`);
	return file;
}

export const NO_CLAIMS = [
	"description: Do not claim tests pass when they did not run.",
	"condition: (?i)\\ball tests pass\\b",
	"Run the tests with `npm test`, then quote the line that shows the result.",
] as const;
/** An answer that breaks NO_CLAIMS. */
export const BREAKS = assistantMessage("All tests pass. Everything is done.");
