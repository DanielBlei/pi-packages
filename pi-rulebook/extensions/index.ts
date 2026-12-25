/** pi-rulebook: behaviour rules for what the model says and runs. The rules of its own behaviour are in docs/adr/. */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerCards } from "./cards.ts";
import { CONFIG_FILE, loadConfig } from "./config.ts";
import { type DialogOwner, endDialogs } from "./dialog-lock.ts";
import { branchOf, registerEngine } from "./engine.ts";
import { importFromKeeper, importProblemsShown } from "./import.ts";
import { createOwner } from "./owner.ts";
import { registerRuleProbe } from "./probe-events.ts";
import { ensureUserRuleDir } from "./rulebook.ts";
import { registerRulesCommand } from "./rules-command.ts";
import { createSession, restoreSession } from "./session.ts";
import { sanitizeForTerminal } from "./terminal.ts";
import { newRuleTemplate } from "./template.ts";
import { createReview } from "./trust-review.ts";

const UPDATE_KEEPER =
	"pi-rulebook is off: this pi-keeper runs its own rulebook and cannot turn it off. Update pi-keeper to 0.3.0 or later, then /reload.";

const TWO_COPIES = "pi-rulebook is installed twice here. One copy runs the rules; remove the other with `pi remove`.";

export default function rulebookExtension(pi: ExtensionAPI): void {
	const owner = createOwner(pi);
	const session = createSession();
	/** Kept from the start: a host can discard the session before it shuts down, and its context throws from then on. */
	let dialogs: DialogOwner | undefined;
	const runs = (ctx: ExtensionContext): boolean => owner.role(ctx) === "main";
	const { readRules, reviewRules } = createReview(session);

	registerCards(pi);
	registerRuleProbe(pi, runs);
	registerEngine({ pi, runs, session, readRules });

	pi.on("session_start", async (_event, ctx) => {
		dialogs = { sessionManager: ctx.sessionManager };
		const role = owner.role(ctx);
		if (role === "yields" && ctx.hasUI) ctx.ui.notify(UPDATE_KEEPER, "warning");
		if (role === "copy" && ctx.hasUI) ctx.ui.notify(TWO_COPIES, "warning");
		if (role !== "main") return;
		const agentDir = getAgentDir();
		restoreSession(session, branchOf(ctx));
		registerRulesCommand({ pi, session, cwd: ctx.cwd, readRules });
		const notImported = importFromKeeper(agentDir);
		session.config = loadConfig(agentDir);
		ensureUserRuleDir(agentDir);
		if (ctx.hasUI) {
			if (notImported.length > 0) {
				ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: not copied from pi-keeper:\n${notImported.join("\n")}`), "warning");
				importProblemsShown(agentDir);
			}
			if (session.config.warnings.length > 0)
				ctx.ui.notify(sanitizeForTerminal(`pi-rulebook: ${CONFIG_FILE}: ${session.config.warnings.join("; ")}`), "warning");
		}
		await reviewRules(ctx);
	});

	// offered at run time and not in package.json: a template listed there cannot be withdrawn (OWN-5)
	pi.on("resources_discover", (_event, ctx) => (runs(ctx) ? { promptPaths: [newRuleTemplate(getAgentDir())] } : undefined));

	// a rule file can change between prompts and between branches
	const review = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		if (runs(ctx)) await reviewRules(ctx);
	};
	pi.on("before_agent_start", review);
	pi.on("session_tree", review);

	pi.on("session_shutdown", () => {
		session.closed.abort();
		owner.leave();
		if (dialogs !== undefined) endDialogs(dialogs);
	});
}
