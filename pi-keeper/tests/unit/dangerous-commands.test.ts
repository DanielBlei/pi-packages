/**
 * Commands auto asks about because of what they destroy or change outside the project (ADR 0005).
 * Run: node --test tests/unit/dangerous-commands.test.ts
 */
import { test } from "node:test";
import { DANGEROUS_COMMANDS } from "../../extensions/modes/dangerous.ts";
import { engineSandbox } from "../mocks/engine.ts";

const { asks, runs, bash } = engineSandbox();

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

test("DANGER-4: the first verb decides, not a word that is only named like one", () => {
	runs([
		"kubectl auth can-i create pods",
		"kubectl logs apply",
		"kubectl get deploy scale",
		"kubectl get pods -n edit",
		"kubectl -n delete get pods",
		"kubectl --context apply get pods",
		"oc explain rollout",
		"oc adm policy who-can create pods",
		"oc policy can-i delete pods",
		"helm get values install",
		"helm -n upgrade list",
		"helm diff upgrade app ./chart",
		"terraform plan -out apply",
		"terraform workspace select destroy",
		"npm view publish",
		"npm install publish",
		"aws s3 ls remove-me",
		"aws ec2 describe-instances --filters delete",
		"gcloud compute instances describe delete-me",
		"az vm show --name delete",
		"pulumi stack select up",
		"cdk diff deploy",
	]);
	asks([
		"kubectl -n get delete pod x",
		"kubectl --unknown-flag get delete pod x",
		"kubectl -n web delete pod get",
		"kubectl apply -f get",
		"oc --loglevel get apply -f x.yaml",
		"helm -n list uninstall app",
		"helm plugin install https://example.com/p",
		"terraform -chdir=infra apply",
		"terragrunt run-all plan",
		"npm --registry view publish",
		"pnpm -r publish",
		"npm -g install x",
		"npm exec -- npm publish",
		"yarn npm publish",
		"aws --profile get s3 rm s3://b/k",
		"aws s3 sync . s3://b --delete",
		"gcloud --project list compute instances delete vm1",
	]);
});

test("DANGER-4: the cluster writes on the closed list ask, the exempt verbs run", () => {
	asks([
		"kubectl set image deploy/x a=b",
		"kubectl -n web set env deploy/x A=1",
		"kubectl autoscale deploy/x --max=3",
		"kubectl expose deploy/x --port=80",
		"kubectl uncordon node1",
		"kubectl certificate approve x",
		"kubectl certificate deny x",
		"oc adm certificate approve x",
		"oc new-app nodejs~.",
		"oc tag a:latest b:latest",
		"oc secrets link default s",
		"oc adm prune builds --confirm",
		"oc adm policy add-cluster-role-to-user cluster-admin x",
		"oc policy add-role-to-user view x",
		"oc policy remove-role-from-user view x",
		"oc adm drain node1",
		"oc adm taint node n a=b:NoSchedule",
		"rtk oc set image deploy/x a=b",
	]);
	runs([
		"kubectl label pod x app=y",
		"kubectl annotate pod x note=delete",
		"kubectl run tmp --image=busybox",
		"kubectl cp ./delete web/x:/tmp/a",
		"oc start-build app",
		"oc import-image app:latest",
		"kubectl certificate --help",
		"oc secrets --help",
		"oc adm top nodes",
		"oc new-app --search php",
		"kubectl config set-context x",
		"kubectl auth whoami",
	]);
});

test("DANGER-4: a dry run changes nothing", () => {
	runs([
		"kubectl create deploy x --image=y --dry-run=client -o yaml",
		"kubectl apply -f x.yaml --dry-run=server",
		"kubectl delete pod x --dry-run",
		"oc new-app nodejs~. --dry-run=client",
		"helm install x y --dry-run",
		"helm upgrade --install x y --dry-run=server",
	]);
	asks([
		"kubectl apply -f x.yaml --dry-run=none",
		"kubectl apply -f x.yaml --dry-run=client --dry-run=none",
		"helm install x y --dry-run=false",
		"helm upgrade --install x y",
		"kubectl apply --dry-run=client -f x.yaml -o yaml | kubectl apply -f -",
		"kubectl create job x --image=y -- sh --dry-run",
	]);
});

test("DANGER-2: publishing and deploying ask, building and reading run", () => {
	asks([
		"npm publish",
		"uv publish",
		"mvn deploy",
		"mvn -B clean deploy",
		"./mvnw deploy:deploy-file -Dfile=a.jar",
		"gradle publish",
		"./gradlew :app:publish",
		"./gradlew publishReleasePublicationToSonatypeRepository",
		"helm push chart.tgz oci://registry.example.com/c",
		"docker buildx build --push -t x .",
		"docker build --push .",
		"docker buildx bake --push",
		"git subtree push --prefix=dist origin pages",
		"git subtree --prefix dist push origin pages",
		"git lfs push origin main",
		"gh repo create x --source . --push",
		"firebase deploy",
		"firebase --project demo deploy --only hosting",
		"netlify deploy --prod",
		"fly deploy",
		"flyctl deploy -a web",
		"wrangler deploy",
		"wrangler pages deploy dist",
		"serverless deploy",
		"sls deploy --stage prod",
		"vercel --prod",
		"vercel deploy --prod",
	]);
	runs([
		"mvn package",
		"mvn -f deploy test",
		"./gradlew build publishToMavenLocal",
		"./gradlew build -x publish",
		"helm package chart",
		"docker buildx build --load -t x .",
		"docker build --push=false .",
		"docker run img build --push",
		"git subtree pull --prefix=dist origin pages",
		"git subtree split --prefix push -b out",
		"git lfs pull",
		"gh repo create x --public",
		"firebase emulators:start",
		"netlify dev",
		"fly logs -a deploy",
		"wrangler tail deploy",
		"serverless package",
		"vercel",
		"vercel build --prod",
		"vercel env pull --prod",
		"skopeo copy docker://a docker://b",
	]);
});

test("DANGER-3: the other spellings of removing volumes", () => {
	asks(["docker volume remove v", "podman volume remove v", "docker-compose down -v", "podman-compose -f c.yaml down --volumes"]);
	runs(["docker-compose down", "podman-compose up -d", "docker volume inspect remove", "kind delete cluster", "minikube delete"]);
});

test("DANGER-5: user-wide installs and global uninstalls ask, project installs run", () => {
	asks([
		"pipx install x",
		"pipx uninstall x",
		"uv tool install ruff",
		"uv tool uninstall ruff",
		"cargo install ripgrep",
		"cargo uninstall ripgrep",
		"go install example.com/cmd/x@latest",
		"go -C tools install example.com/x@v1.2.3",
		"gem install rake",
		"gem uninstall rake",
		"brew install jq",
		"brew uninstall jq",
		"brew remove jq",
		"npm uninstall -g x",
		"npm rm -g x",
		"pnpm remove --global x",
		"yarn global remove x",
		"pip uninstall --break-system-packages x",
	]);
	runs([
		"cargo install --path .",
		"cargo install --path=crates/x",
		"cargo install --list",
		"go install ./...",
		"go install -ldflags '-X main.to=a@b' ./cmd/x",
		"pipx list",
		"pipx run install",
		"uv tool run ruff",
		"uv add ruff",
		"gem list install",
		"brew info install",
		"npm uninstall x",
		"npm ls -g",
		"pip uninstall -y x",
	]);
});

test("DANGER: the command inside a container is judged as a command of its own", () => {
	asks([
		'docker exec db psql -c "DROP TABLE users"',
		"docker exec db dropdb prod",
		"docker exec -it -u postgres db dropdb prod",
		"docker exec -itu postgres -w /srv db dropdb prod",
		"docker exec --env A=1 --user=postgres db dropdb prod",
		"docker --context x container exec db dropdb prod",
		"podman exec --latest dropdb prod",
		'docker compose -f c.yaml exec -T db psql -c "DROP TABLE users"',
		"docker-compose exec db dropdb prod",
		"kubectl exec db-0 -- dropdb prod",
		"kubectl -n web exec -it db-0 -c pg -- sh -c \"psql -c 'drop table users'\"",
		"oc exec db-0 -- timeout 5 redis-cli FLUSHALL",
		"kubectl exec pod -- kubectl delete pod y",
		"docker exec app git push",
		"docker exec app rm -rf /data",
	]);
	runs([
		"docker exec app npm test",
		"docker exec app ls",
		'docker exec db psql -c "select 1"',
		"docker exec -u dropdb app ls",
		"docker exec dropdb ls",
		"docker compose exec -e dropdb app ls",
		"kubectl exec db-0 -- cat app.log",
		"kubectl exec deploy/dropdb -- ls",
		"docker exec app rm /tmp/a.txt",
		"docker exec app find /tmp/cache -name '*.tmp' -delete",
		"docker run --rm app ls",
	]);
});

test("DANGER-5: inside a container, changes to that container run; data loss, publishing and the cluster ask", () => {
	runs([
		"docker exec app npm install -g x",
		"docker exec app npm config set registry http://x",
		"docker exec app pnpm add -g x",
		"docker exec app yarn global add x",
		"docker exec app pip install --user x",
		"docker exec app python3 -m pip install --user x",
		"docker exec app uv tool install x",
		"docker exec app cargo install x",
		"docker exec app gem install x",
		"docker exec app brew install x",
		"docker exec app go install example.com/x@latest",
		"docker exec app apt-get install -y x",
		"docker exec app chown -R node /app",
		"kubectl exec web -- chmod -R 777 /app",
		"docker exec app systemctl restart nginx",
		"docker exec app git config --global safe.directory /app",
	]);
	asks([
		"docker exec app npm publish",
		"docker exec app cargo publish",
		"docker exec app uv publish",
		"docker exec app gem push x.gem",
		"docker exec app npx wrangler deploy",
		"docker exec app redis-cli FLUSHALL",
		"docker exec app kubectl delete pod y",
		"docker exec app git push",
		"docker exec app git reset --hard",
	]);
});

test("DANGER-4: oc adm prune only previews without --confirm", () => {
	runs(["oc adm prune builds", "oc adm prune images --confirm=false", "oc adm prune deployments --keep-complete=2"]);
	asks(["oc adm prune images --confirm", "oc adm prune builds --confirm=true"]);
});

test("DANGER-4: a known option without a value doesn't turn a read into a write", () => {
	runs([
		"kubectl -A get deploy scale",
		"kubectl --all-namespaces get pods edit",
		"kubectl --insecure-skip-tls-verify logs apply",
		"helm --debug get values install",
		"npm -s view publish",
		"pnpm -r view publish",
		"terraform -no-color plan -out apply",
		"aws --no-cli-pager s3 ls remove-me",
		"gcloud --quiet compute instances describe delete-me",
	]);
	asks(["kubectl -A delete pods --all", "helm --debug upgrade a b", "aws --debug s3 rm s3://b/k"]);
});

test("DANGER-2: a publish dry run uploads nothing", () => {
	runs([
		"npm publish --dry-run",
		"npm publish --dry-run=true",
		"pnpm -r publish --dry-run",
		"yarn npm publish --dry-run",
		"cargo publish --dry-run",
	]);
	asks([
		"npm publish --dry-run=false",
		"cargo publish --dry-run=false",
		// yarn classic has no dry run: it would publish
		"yarn publish --dry-run",
		// the script gets to run
		"npm run publish --dry-run",
		"npm unpublish x --dry-run",
	]);
});

test("DANGER-2: a package launcher is judged as the command it launches", () => {
	asks([
		"npx wrangler deploy",
		"npx firebase deploy",
		"npx vercel --prod",
		"npx terraform apply",
		"npx -y wrangler@latest deploy",
		"npx --yes firebase-tools deploy",
		"npx -p firebase-tools firebase deploy",
		"npx --package=netlify-cli netlify deploy",
		"pnpm dlx vercel@latest --prod",
		"pnpm exec wrangler deploy",
		"pnpm --filter web exec wrangler deploy",
		"yarn dlx netlify-cli deploy",
		"bunx wrangler deploy",
		"npm exec wrangler deploy",
		"npm exec -- firebase deploy",
		"npm x -- wrangler deploy",
	]);
	runs([
		"npx tsc",
		"npx wrangler dev",
		"npx -y wrangler@latest dev",
		"npx vitest run deploy",
		"pnpm exec tsc --noEmit",
		"yarn dlx firebase-tools emulators:start",
		"npm exec -- eslint .",
		"npx rimraf dist",
	]);
});

test("a directory only the shell can name does not stop the judge", () => {
	const root = '"$(git rev-parse --show-toplevel)"';
	runs([
		`git -C ${root} status`,
		`git -C ${root} diff | head`,
		`git -C ${root} commit -m x`,
		"git -C $(pwd) add a",
		"git -C",
		"git -c",
		"git --git-dir",
	]);
	asks([`git -C ${root} push`, "git -C $(pwd) push"]);
});

test("a command cut off after a flag never stops the judge", () => {
	const flags =
		"-C -c --git-dir --work-tree --namespace --config-env --attr-source -n --context --kubeconfig -s --server -v -f --file -p -P -x -e -u -w -H -R -a -l -t -D -gs -rf -pl --env --user --workdir --profile --region --project --directory --filter --prefix --registry --workspace --package --prefix --stage --app --config --target --manifest-path -- --dry-run -m -F".split(
			" ",
		);
	const tools = [
		...Object.keys(DANGEROUS_COMMANDS),
		"npx",
		"bunx",
		"npm exec",
		"pnpm dlx",
		"yarn dlx",
		"yarn workspace",
		"docker exec",
		"docker compose",
		"docker compose exec",
		"kubectl exec",
		"rtk git",
	];
	for (const tool of tools) {
		for (const command of [tool, ...flags.map((flag) => `${tool} ${flag}`)]) bash("auto", command);
	}
});

test("DANGER-2: a workspace's name is not the verb", () => {
	asks([
		"yarn workspace docs publish",
		"yarn workspace docs npm publish",
		"yarn workspace test publish",
		"yarn workspace docs exec wrangler deploy",
		"yarn workspaces foreach -A npm publish",
		"yarn workspaces foreach --include docs npm publish",
		"pnpm --filter docs publish",
		"pnpm -F docs exec wrangler deploy",
		"npm -w docs publish",
		"npm --workspace=docs publish",
	]);
	runs(["yarn workspace docs install", "yarn workspace publish test", "yarn workspaces list", "pnpm --filter publish test"]);
});

test("DANGER-4: set that only lists or works on a file changes nothing", () => {
	runs([
		"kubectl set env deploy/x --list",
		"oc set env dc/x --list=true",
		"kubectl set image -f x.yaml a=b --local -o yaml",
		"oc set resources -f x.yaml --limits=cpu=1 --local=true",
	]);
	asks(["kubectl set env deploy/x A=1", "kubectl set image deploy/x a=b --local=false", "oc set env dc/x --list=false A=1"]);
});

test("DANGER-2: a dry run of a deploy or publish changes nothing", () => {
	runs([
		"wrangler deploy --dry-run",
		"npx wrangler -e prod deploy --dry-run --outdir dist",
		"uv publish --dry-run",
		"gradle publish --dry-run",
		"./gradlew publish -m",
	]);
	asks([
		"wrangler deploy --dry-run=false",
		"firebase deploy",
		"firebase deploy --dry-run",
		"uv publish",
		"gradle publish -x test",
		"netlify deploy --dry-run",
		"wrangler pages deploy dist --dry-run",
	]);
});

test("DANGER-2: the other spellings of a production deploy or a publish", () => {
	asks([
		"vercel deploy --prod=true",
		"vercel --target production",
		"vercel deploy --target=production",
		"poetry -C x publish",
		"poetry --project x publish",
		"docker compose -f a.yml push",
		"docker compose --project-name p push web",
	]);
	runs([
		"vercel --prod=false",
		"vercel --target preview",
		"vercel pull --target production",
		"vercel build --target=production",
		"poetry -C publish build",
		"docker compose -f push up -d",
	]);
});
