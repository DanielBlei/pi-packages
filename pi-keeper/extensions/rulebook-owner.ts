/**
 * Who runs the rulebook. It has its own package now, pi-rulebook (docs/adr/0010-rulebook.md): when that one is
 * loaded, this extension's rulebook is off. The question is one synchronous event and stores nothing, so the answer
 * is right in every load order and after `/reload`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PRESENCE = "pi-rulebook.presence.v1";

/** Whether pi-rulebook answers for this session's rules. Ask at `session_start`: every extension is loaded then. */
export function rulebookElsewhere(pi: Pick<ExtensionAPI, "events">): boolean {
	const question = { active: false };
	pi.events.emit(PRESENCE, question);
	return question.active;
}
