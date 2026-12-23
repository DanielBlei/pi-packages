/** pi-rulebook: behaviour rules for the model's finished answer. The rules of its own behaviour are in docs/adr/. */

import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCards } from "./cards.ts";
import { CONFIG_FILE, loadConfig } from "./config.ts";
import { releaseOpenDialogs } from "./dialog-lock.ts";
import { branchOf, registerEngine } from "./engine.ts";
import { importFromKeeper } from "./import.ts";
import { createOwner } from "./owner.ts";
import { registerRuleProbe } from "./probe-events.ts";
import { ensureUserRuleDir } from "./rulebook.ts";
import { registerRulesCommand } from "./rules-command.ts";
import { createSession, restoreSession } from "./session.ts";
import { sanitizeForTerminal } from "./terminal.ts";
import { createReview } from "./trust-review.ts";

const UPDATE_KEEPER =
	"pi-rulebook is off: this pi-keeper runs its own rulebook and cannot turn it off. Update pi-keeper to 0.3.0 or later, then /reload.";

/** Offered at run time and not in package.json: a template listed there cannot be withdrawn (OWN-5). */
const NEW_RULE_TEMPLATE = fileURLToPath(new URL("../prompt-templates/new-rule.md", import.meta.url));

export default function rulebookExtension(pi: ExtensionAPI): void {
	const owner = createOwner(pi);
	const session = createSession();
	const runs = (ctx: ExtensionContext): boolean => owner.role(ctx) === "main";
	const { readRules, reviewRules } = createReview(session);

	registerCards(pi);
	registerRuleProbe(pi, runs);
	registerEngine({ pi, runs, session, readRules });

	pi.on("session_start", async (_event, ctx) => {
		const role = owner.role(ctx);
		if (role === "yields" && ctx.hasUI) ctx.ui.notify(UPDATE_KEEPER, "warning");
		if (role !== "main") return;
		const agentDir = getAgentDir();
		restoreSession(session, branchOf(ctx));
		registerRulesCommand({ pi, session, cwd: ctx.cwd, readRules });
		const notImported = importFromKeeper(agentDir);
		session.config = loadConfig(agentDir);
		ensureUserRuleDir(agentDir);
		if (ctx.hasUI) {
			if (notImported.length > 0)
				ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: not copied from pi-keeper:\n${notImported.join("\n")}`), "warning");
			if (session.config.warnings.length > 0)
				ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: ${CONFIG_FILE}: ${session.config.warnings.join("; ")}`), "warning");
		}
		await reviewRules(ctx);
	});

	pi.on("resources_discover", (_event, ctx) => (runs(ctx) ? { promptPaths: [NEW_RULE_TEMPLATE] } : undefined));

	// a rule file can change between prompts and between branches
	const review = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		if (runs(ctx)) await reviewRules(ctx);
	};
	pi.on("before_agent_start", review);
	pi.on("session_tree", review);

	pi.on("session_shutdown", () => {
		session.closed.abort();
		if (owner.leave()) releaseOpenDialogs();
	});
}
