/**
 * Commands auto asks about because of what they destroy or change outside the project (ADR 0005).
 * Run: node --test tests/unit/dangerous-commands.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { engineSandbox } from "../mocks/engine.ts";

const { asks, runs } = engineSandbox();

test("destructive commands that were missing ask", () => {
	asks([
		"docker system prune -af",
		"docker volume rm v",
		"podman image prune",
		"docker compose down -v",
		"gsutil rm -r gs://b",
		"rclone sync a r:b",
		"trash src/a",
		"gio trash src/a",
		"shred src/a",
		"git reflog expire --expire=now --all",
		"git gc --prune=now",
		"git worktree remove x",
		"dropdb prod",
		"redis-cli FLUSHALL",
		"curl -X DELETE https://x/y",
		"psql -c 'drop table users'",
		'mysql -e "TRUNCATE users"',
		"sqlite3 a.db 'delete from t'",
		`node -e 'require("fs").rmSync("/etc/a")'`,
		`node -e 'require("child_process").execSync("git push")'`,
	]);
	runs([
		"docker ps",
		"docker compose down",
		"gsutil ls gs://b",
		"rclone ls r:b",
		"git gc",
		"git worktree list",
		"redis-cli get k",
		"curl https://x/y",
		"psql -c 'select 1'",
		"node -e 'console.log(1)'",
	]);
});

test("one-liners, rimraf, installers and container exec", () => {
	asks([
		"rimraf /home/nobody/x",
		"npx rimraf /home/nobody/x",
		"pnpm dlx rimraf /home/nobody/x",
		"npx del-cli /home/nobody/x",
		"echo x | crontab -",
		"crontab -",
		"pi install npm:x",
		"npm config set registry http://x",
		"pip config set global.index-url http://x",
		"docker exec c rm -rf /data",
		"kubectl exec pod -- rm -rf /data",
		`perl -e 'use File::Path; rmtree("/home/nobody/x")'`,
		`ruby -e 'FileUtils.rm_rf("/home/nobody/x")'`,
		`deno eval 'Deno.removeSync("/home/nobody/x")'`,
		`node -e 'const {rmSync:r}=require("fs"); r("x")'`,
		`node -e 'require("fs").rmSync(dir)'`,
		`node -e 'require("fs").readFileSync(".env","utf8")'`,
	]);
	runs([
		"rimraf dist",
		"npx rimraf dist",
		"crontab -l",
		"pi list",
		"docker exec c ls",
		`node -e 'require("fs").rmSync("dist",{recursive:true,force:true})'`,
		`node -e 'require("fs").renameSync("a","b")'`,
		`node -e 'require("fs").writeFileSync(".eslintrc.json","x")'`,
	]);
});

test("only the rollout subcommand reads; names among the operands don't make it one", () => {
	asks("kubectl rollout restart deployment rollout history");
	asks("kubectl -n web rollout restart deploy/x");
	runs("kubectl rollout status deploy/x");
	runs("kubectl -n web rollout history deploy/delete");
});

test("pip run as a module or through uv is still pip", () => {
	asks("python3 -m pip install --user x");
	asks("python -m pip config set a b");
	asks("python3.12 -m pip install --break-system-packages x");
	asks("uv pip install --system x");
	runs("python3 -m pip install x");
	runs("uv pip install x");
});
