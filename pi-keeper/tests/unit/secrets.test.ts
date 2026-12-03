/**
 * Secrets and credentials: reading, printing, uploading them, and how far a session "yes" reaches (ADR 0002).
 * Run: node --test tests/unit/secrets.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODES } from "../../extensions/modes/table.ts";
import { secretCallKey } from "../../extensions/rules/evaluate.ts";
import { secretUploads } from "../../extensions/bash/uploads.ts";
import { test } from "node:test";
import { engineSandbox, py } from "../mocks/engine.ts";

const { root, cwd, ctx, call, bash, asks, runs } = engineSandbox();

test("commands that print credentials ask", () => {
	asks([
		"gh auth token",
		"gh auth status --show-token",
		"oc whoami -t",
		"oc get secret db -o yaml",
		"kubectl get secrets -o json",
		"kubectl config view --raw",
		"gcloud auth print-access-token",
		"aws configure get aws_secret_access_key",
		"aws configure export-credentials",
		"git credential fill",
		"ps eww",
		"ps auxe",
		"node -e 'console.log(process.env)'",
		"node -e 'console.log(process.env.GITHUB_TOKEN)'",
		"perl -e 'print %ENV'",
	]);
	runs([
		"gh auth status",
		"oc whoami",
		"oc get secret db",
		"oc get pods -o yaml",
		"kubectl config view",
		"aws configure get region",
		"ps -ef",
		"ps aux",
		"node -e 'console.log(process.env.HOME)'",
	]);
});

test("only npm's config listing is known to hide tokens", () => {
	assert.equal(bash("default", "npm config list"), "allow");
	for (const command of ["yarn config list", "pnpm config list"]) assert.notEqual(bash("default", command), "allow", command);
	asks("yarn config get npmAuthToken");
	asks("pnpm config get //registry.npmjs.org/:_authToken");
});

test("a python script that reads a secret and writes still asks in every mode", () => {
	const command = py(`d = open(".env").read()`, `open("src/x", "w").write(d)`);
	for (const mode of ["default", "plan", "auto"] as const) assert.notEqual(bash(mode, command), "allow", mode);
});

test("the read tool's retry spellings are judged as the file they open", () => {
	// a neutral typed name whose on-disk counterpart is a link to a secret
	symlinkSync(join(cwd, ".env"), join(cwd, "report PM.txt"));
	symlinkSync(join(cwd, ".env"), join(cwd, "bob’s.txt"));
	for (const path of ["report PM.txt", "bob's.txt"]) assert.equal(call("auto", "read", { path }), "ask", path);
	assert.equal(call("auto", "read", { path: "nothing here PM.txt" }), "allow");
});

test("scp of a tree holding a secret asks", () => {
	const project = mkdtempSync(join(tmpdir(), "pk-scp-"));
	writeFileSync(join(project, ".env"), "K=1\n");
	try {
		asks(["scp -r . host:/x"], { cwd: project });
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
	runs(["scp -r src host:/x"]);
});

test("scp -r follows links and skips no directory", () => {
	const tree = join(root, "tree");
	mkdirSync(join(tree, "node_modules"), { recursive: true });
	writeFileSync(join(tree, "node_modules", ".env"), "K=1\n");
	assert.notDeepEqual(secretUploads(`scp -r ${tree} host:/x`, ctx), [], "a skipped directory");
	const linked = join(root, "linked");
	mkdirSync(linked);
	symlinkSync(join(cwd, ".env"), join(linked, "settings"));
	assert.notDeepEqual(secretUploads(`scp -r ${linked} host:/x`, ctx), [], "a link to a secret");
});

test("a tree too deep to check asks instead of passing", () => {
	let at = join(root, "deep");
	for (let k = 0; k < 40; k++) at = join(at, "d");
	mkdirSync(at, { recursive: true });
	assert.notDeepEqual(secretUploads(`scp -r ${join(root, "deep")} host:/x`, ctx), []);
});

test("a secret answer's key can't be built from a different directory and command", () => {
	const auto = MODES.auto.permissions;
	const a = secretCallKey(auto, { toolName: "bash", input: { command: "env cat .env" } }, "/repo/a");
	const b = secretCallKey(auto, { toolName: "bash", input: { command: "cat .env" } }, "/repo/a env");
	assert.notEqual(a, b);
});

test("a secret answered in default does not lift plan's own checks", () => {
	const typed = { toolName: "bash", input: { command: "cat .env > copy.txt" } };
	const secretCalls = [secretCallKey(MODES.default.permissions, typed, cwd)];
	assert.equal(bash("default", typed.input.command, { secretCalls }), "allow");
	assert.notEqual(bash("plan", typed.input.command, { secretCalls }), "allow");
});
