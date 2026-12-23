/** The `/new-rule` template, naming the agent folder in use (docs/adr/0003-beside-pi-keeper.md, FILE-3). */

import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureStateDir, stateFile, writeFileAtomic } from "./files.ts";

const TEMPLATE = fileURLToPath(new URL("../prompt-templates/new-rule.md", import.meta.url));
const DEFAULT_DIR = "~/.pi/agent";

/** The packaged template, or a copy with the real folder when pi runs with another agent folder. */
export function newRuleTemplate(agentDir: string): string {
	if (resolve(agentDir) === join(homedir(), ".pi", "agent")) return TEMPLATE;
	const file = stateFile(agentDir, join("prompt-templates", "new-rule.md"));
	try {
		const text = readFileSync(TEMPLATE, "utf8").replaceAll(DEFAULT_DIR, () => resolve(agentDir));
		let current: string | undefined;
		try {
			current = readFileSync(file, "utf8");
		} catch {
			/* not written yet */
		}
		if (current !== text) {
			ensureStateDir(agentDir);
			mkdirSync(dirname(file), { recursive: true });
			writeFileAtomic(file, text);
		}
		return file;
	} catch {
		return TEMPLATE;
	}
}
