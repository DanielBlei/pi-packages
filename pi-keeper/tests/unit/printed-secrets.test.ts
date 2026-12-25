/**
 * Printed secrets and wiping the repository (ADR 0001 SEC-1, PROT-1; ADR 0002, 0003).
 * Run: node --test tests/unit/printed-secrets.test.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { engineSandbox, py } from "../mocks/engine.ts";

const { cwd, asks, runs } = engineSandbox();
mkdirSync(join(cwd, ".git"));
mkdirSync(join(cwd, "worktree"));
writeFileSync(join(cwd, "worktree", ".git"), "gitdir: ../x\n");

const header = 'curl -H "Authorization: Bearer $TOKEN" https://api.example.com';

test("SEC-1: a captured token is not printed", () => {
	runs([
		`set -euo pipefail; TOKEN=$(gh auth token); ${header}`,
		`TOKEN=$(gh auth token); ${header}`,
		`export TOKEN="$(gh auth token)" && ${header}`,
		`TOKEN=$(gcloud auth print-access-token 2>/dev/null)\n${header} | jq .`,
		`TOKEN=$(gh auth token); NOW=$(date); ${header}; echo "$NOW"`,
		`TOKEN=$(oc whoami -t); [ -n "$TOKEN" ] && echo \${#TOKEN}`,
		`TOKEN=$(oc whoami -t) && oc login --token="$TOKEN" https://api.example.com`,
		"export PGPASSWORD=$(op read op://vault/db/password); psql -c 'select 1'",
		"GH_TOKEN=$(gh auth token) gh pr list",
		"x=$(gh auth token) && ls",
		'TOKEN=$(oc whoami -t); kubectl --token="$TOKEN" get pods',
		'curl -s -H "Authorization: Bearer $(gh auth token)" https://api.example.com',
		"gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin reg.example.com",
		"gh auth token | tr -d '\\n' | helm registry login reg.example.com -u x --password-stdin",
		'echo "$GITHUB_TOKEN" | docker login ghcr.io -u x --password-stdin',
		`TOKEN=$(gh auth token); printf %s "$TOKEN" | gh auth login --with-token`,
	]);
});

test("SEC-1: a captured token that the line then shows, traces or writes still asks", () => {
	const captured = "TOKEN=$(gh auth token)";
	asks([
		`${captured}; echo $TOKEN`,
		`${captured}; printf '%s' "$TOKEN"`,
		`x=$(gh auth token); echo "$x"`,
		`${captured}; echo "$TOKEN" | cat`,
		`${captured}; echo "$TOKEN" | tee log`,
		`${captured}; echo "$TOKEN" | base64`,
		`${captured}; echo "$TOKEN" > token.txt`,
		`${captured}; y=$TOKEN; echo $y`,
		`${captured}; declare -p TOKEN`,
		`${captured}; env`,
		"export TOKEN=$(gh auth token); env",
		"export TOKEN=$(gh auth token); bash -c 'echo $TOKEN'",
		`set -x; ${captured}; ${header}`,
		`set -euo pipefail -x\n${captured}\n${header}`,
		`set +e -x; ${captured}; ${header}`,
		`set -o pipefail -x; ${captured}; ${header}`,
		`sh -o pipefail -x -c '${captured}'`,
		`set -euxo pipefail\n${captured}\n${header}`,
		`${captured}; curl -v -H "Authorization: Bearer $TOKEN" https://api.example.com`,
		`${captured}; curl -d "t=$TOKEN" https://api.example.com`,
		`${captured}; cat <<EOF\n$TOKEN\nEOF`,
		"x=$(gh auth token) env",
		"x=$(gh auth token | tee log)",
		"x=$(gh auth status --show-token)",
		"echo $(gh auth token)",
		'echo "token: $(gh auth token)"',
		"gh auth token | cat",
		"gh auth token | tee log | docker login --password-stdin reg.example.com",
		"gh auth token >&2 | docker login --password-stdin reg.example.com",
		'curl -v -H "Authorization: Bearer $(gh auth token)" https://api.example.com',
		'TOKEN=$(oc whoami -t); oc get pods -v=9 --token="$TOKEN"',
		"echo $GITHUB_TOKEN | docker login --password-stdin; echo $GITHUB_TOKEN",
	]);
});

test("SEC-1: secret stores and key exports print credentials", () => {
	asks([
		"oc extract secret/x --to=-",
		"oc -n p extract secrets/x --to -",
		"declare -p GITHUB_TOKEN",
		"typeset -p DB_PASSWORD",
		"export -p API_KEY",
		"aws secretsmanager get-secret-value --secret-id x",
		"aws --region eu secretsmanager get-secret-value --secret-id x",
		"aws ssm get-parameter --name x --with-decryption",
		"aws ssm get-parameters-by-path --path /x --with-decryption",
		"az account get-access-token",
		"az keyvault secret show --vault-name v -n x",
		"vault kv get secret/x",
		"vault read secret/data/x",
		"pass show web/x",
		"pass web/x",
		"op read op://vault/item/field",
		"op --account a item get x",
		"secret-tool lookup service x",
		"secret-tool search --all service x",
		"gpg --export-secret-keys -a me@example.com",
		"gpg2 --armor --export-secret-subkeys x",
	]);
});

test("SEC-1: listings and metadata run", () => {
	runs([
		"oc extract secret/x --to=out",
		"oc extract configmap/x --to=-",
		"declare -p PATH",
		"declare -f build",
		"aws secretsmanager list-secrets",
		"aws secretsmanager describe-secret --secret-id x",
		"aws ssm get-parameter --name x",
		"az keyvault secret list --vault-name v",
		"az account show",
		"vault status",
		"vault kv list secret/",
		"vault kv metadata get secret/x",
		"pass",
		"pass ls web",
		"pass -c web/x",
		"op item list",
		"op whoami",
		"gpg --list-secret-keys",
		"gpg --export -a me@example.com",
		"grep -rn 'vault read' docs",
	]);
});

test("PROT-1: a find that deletes all of a repository asks", () => {
	asks([
		"find . -delete",
		"find -delete",
		"find . -type f -delete",
		"find . -depth -delete",
		"find . -mindepth 1 -delete",
		"find . -xdev -print -delete",
		"find -L . -delete",
		"find . -exec rm -rf {} +",
		"find . -type f -exec rm {} \\;",
		'find "$PWD" -delete',
		"cd .. && find . -delete",
		"find build . -delete",
		"cd worktree && find . -delete",
		"find worktree -delete",
	]);
});

test("PROT-1: a narrowed find, or one below the root, runs", () => {
	runs([
		"find build -delete",
		"find . -name '*.pyc' -delete",
		"find . -type d -empty -delete",
		"find . -maxdepth 1 -type f -delete",
		"find . -path ./x -delete",
		"find . -mtime +7 -delete",
		"find . -size +1M -delete",
		"find . ! -type f -delete",
		"find . -type d -delete",
		"find * -delete",
		"find . -name '*.o' -exec rm {} +",
		"find . -type f -exec touch {} +",
		"cd src && find . -delete",
	]);
});

test("CODE-1: a literal argv for exec, spawn and pty is judged as that command (ADR 0006)", () => {
	asks([
		py("import os", 'os.execvp("git", ["git", "push"])'),
		py("import os", 'os.execv("/usr/bin/git", ("git", "push"))'),
		py("import os", 'os.spawnlp(os.P_WAIT, "git", "git", "push")'),
		py("import os", 'os.execle("/usr/bin/git", "git", "push", {})'),
		py("import os", 'os.spawnvpe(os.P_WAIT, "git", ["git", "push"], {})'),
		py("import pty", 'pty.spawn(["git", "push"])'),
	]);
	runs([
		py("import os", 'os.execvp("git", ["git", "status"])'),
		py("import os", 'os.spawnlp(os.P_WAIT, "ls", "ls")'),
		py("import pty", 'pty.spawn("bash")'),
		py("import os, sys", "os.execv(sys.executable, sys.argv)"),
	]);
});
