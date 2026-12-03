/** Protected paths and secret file patterns. */

/**
 * Protected paths (ask in auto). Directories match any path segment;
 * files match the basename. `~/.pi/agent` (pi's own settings, extensions,
 * sessions) is protected separately in bash/paths.ts, except the plan file.
 */
export const PROTECTED_DIRS = new Set([".git", ".husky", ".vscode", ".idea", ".devcontainer", ".pi"]);

export const PROTECTED_FILES = new Set([
	".gitconfig",
	".gitmodules",
	".bashrc",
	".bash_profile",
	".bash_login",
	".bash_aliases",
	".bash_logout",
	".zshrc",
	".zprofile",
	".zshenv",
	".zlogin",
	".zlogout",
	".profile",
	".envrc",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	".mcp.json",
	".pre-commit-config.yaml",
	"lefthook.yml",
	"lefthook.yaml",
	".lefthook.yml",
	".lefthook.yaml",
]);

/**
 * Secret locations under the home directory (ask in every mode, never
 * covered by "allow reads outside the cwd"). Directories cover everything
 * inside them; public keys (`*.pub`) are exempt.
 */
export const SECRET_HOME_PATHS = [
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".config/gcloud",
	".config/gh/hosts.yml",
	".docker/config.json",
	".kube/config",
	".netrc",
	".pgpass",
	".git-credentials",
	".pi/agent/auth.json",
	// package managers, registries and other agent tools keep tokens in these
	".npmrc",
	".pypirc",
	".cargo/credentials",
	".cargo/credentials.toml",
	".config/containers/auth.json",
	".terraform.d/credentials.tfrc.json",
	".claude/.credentials.json",
	".codex/auth.json",
	".local/share/opencode/auth.json",
	".gemini/oauth_creds.json",
	".m2/settings.xml",
	".gem/credentials",
	".composer/auth.json",
	".s3cfg",
	".my.cnf",
	".vault-token",
	".config/rclone/rclone.conf",
	".cache/huggingface/token",
	".config/hub",
	".terraformrc",
];

/** Secret file names anywhere: private keys and certificates bundles. */
export const SECRET_FILE_PATTERNS: RegExp[] = [/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/, /\.(pem|key|p12|pfx|ppk|kdbx)$/];

/** Bash commands that write; with a protected path in the command → ask. */
export const WRITE_INDICATORS: RegExp =
	/(^|[\s;&|])(tee|cp|mv|rm|ln|chmod|chown|truncate|install|rsync|dd)\b|\bsed\s+(-[a-zA-Z]*i|--in-place)|>(?!\s*\/dev\/null)(?!&)/;
