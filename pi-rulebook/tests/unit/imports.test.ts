import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, relative, resolve, dirname } from "node:path";

const EXTENSIONS = fileURLToPath(new URL("../../extensions", import.meta.url));
const PI = new Set(["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"]);

// BASE-4
test("the code imports only itself, node and pi", () => {
	const foreign: string[] = [];
	for (const file of readdirSync(EXTENSIONS, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"))) {
		const path = join(EXTENSIONS, file);
		for (const [, from] of readFileSync(path, "utf8").matchAll(/(?:^|[\s;])(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
			const inside = from.startsWith(".") && !relative(EXTENSIONS, resolve(dirname(path), from)).startsWith("..") && !isAbsolute(from);
			if (!inside && !from.startsWith("node:") && !PI.has(from)) foreign.push(`${file}: ${from}`);
		}
	}
	assert.deepEqual(foreign, []);
});
