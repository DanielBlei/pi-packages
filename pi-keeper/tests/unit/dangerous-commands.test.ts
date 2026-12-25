/**
 * Commands auto asks about because of what they destroy or change outside the project (ADR 0005).
 * Run: node --test tests/unit/dangerous-commands.test.ts
 */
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

test("DANGER-1: git's global options don't hide the subcommand", () => {
	asks([
		"git --work-tree . push",
		"git --work-tree=. push",
		"git --git-dir .git push",
		"git --git-dir=.git push",
		"git --namespace x push origin",
		"git --config-env a=B push",
		"git --config-env=a=B push",
		"git --attr-source HEAD push",
		"git --work-tree . clean -fdx",
		"git --work-tree . rebase main",
		"git --no-pager -C . --git-dir .git reset --hard",
		"rtk git --work-tree . push",
	]);
	runs([
		"git --work-tree . status",
		"git --git-dir .git log --grep push",
		"git --namespace push log",
		"git --attr-source push diff",
		"git -C push status",
	]);
});

test("DANGER-1: the force spellings that throw work away", () => {
	asks([
		"git checkout -f",
		"git checkout --force main",
		"git checkout -qf main",
		"git checkout ./",
		"git switch -f main",
		"git switch --force main",
		"git switch --discard-changes main",
		"git restore ./",
		"git restore :/",
		"git restore --worktree .",
		"git restore --staged --worktree .",
		"git restore -S -W .",
		"git restore -SW .",
		"git branch --delete --force x",
		"git branch -d --force x",
		"git branch -df x",
	]);
	runs([
		"git checkout -b fix-f",
		"git checkout -bfix",
		"git checkout feature/-f",
		"git checkout -- -f",
		"git checkout ./src/a.ts",
		"git switch f-branch",
		"git switch -cfix",
		"git switch -c discard-changes",
		"git restore --staged .",
		"git restore -S ./",
		"git restore --staged --source HEAD~1 .",
		"git restore -sWIP --staged .",
		"git restore ./src/a.ts",
		"git branch --delete x",
		"git branch -d fix",
	]);
});

test("DANGER-1: skipping hooks asks, a message that mentions -n does not", () => {
	asks([
		"git commit -n -m x",
		"git commit -nm x",
		"git commit -anm x",
		"git commit -m x -n",
		"git -c core.hooksPath=/dev/null commit -m x",
		"git -c core.hookspath= commit -m x",
		"git --config-env core.hooksPath=HOOKS commit -m x",
		"git --config-env=core.hooksPath=HOOKS commit -m x",
		"git -c core.fsmonitor=./watch.sh status",
		"git -c alias.x='!sh run.sh' x",
	]);
	runs([
		"git commit -m -n",
		"git commit -mn",
		"git commit -am 'explain the -n flag'",
		"git commit --message -n",
		"git commit -F -n",
		"git commit -m x -- -n",
		"git merge -n topic",
		"git cherry-pick -n abc",
		"git -c user.name=x commit -m x",
		"git -c core.pager=cat log",
		"git -c core.pager=less log",
		"git --config-env core.pager=PAGER log",
		"git -c core.editor=true rebase --continue",
		"git -c core.fsmonitor=false status",
		"git -c credential.helper= fetch",
	]);
});
