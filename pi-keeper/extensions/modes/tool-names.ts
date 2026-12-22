/** Tool name in a rule that matches every tool (only with a matcher that narrows it). */
export const ANY_TOOL = "*";

/** Tool that ends plan mode (registered in keeper/exit-plan-tool.ts). */
export const EXIT_PLAN_TOOL = "exit_plan_mode";

/** Escalates one call that agentic mode blocked (registered in keeper/ask-approval-tool.ts). */
export const ASK_APPROVAL_TOOL = "ask_approval";

/**
 * Tools that never change anything. `questionnaire` is the current pi name;
 * `ask_user_question` is kept for older builds (unknown names are ignored).
 */
export const READ_TOOLS = ["read", "grep", "find", "ls", "questionnaire", "ask_user_question"];

/**
 * pi-subagents' launcher. Allowed in every mode, but only while its children
 * are guaranteed to load this extension (subagents-bridge.ts); see the
 * bridgeInactive rule in GLOBAL_RULES.
 */
export const SUBAGENT_TOOL = "subagent";

/**
 * The call pi-subagents makes before each workflow child starts (a `workflow`,
 * `parallel`, `tasks` or `chain` child; pi-subagents 0.85 and newer). It is
 * not declared to the model, and the model only sees the `subagent` call that
 * started the workflow, so the same rules must cover this name too.
 *
 * Its input carries what the parent runs after the child stops: the child's
 * `gate` and `acceptance.verify` shell commands (`commands`) and the file the
 * child's `output` writes (`output`). The gate (keeper/subject.ts, `decide`) judges
 * each of them with the mode's own bash and write rules.
 */
export const SUBAGENT_LAUNCH_TOOL = "subagent_launch";

/** Every pi-subagents launch tool: one name for a single child, one per workflow child. */
export const LAUNCH_TOOLS = [SUBAGENT_TOOL, SUBAGENT_LAUNCH_TOOL];

/**
 * Tools pi-subagents gives its children: escalating to the parent
 * (`contact_supervisor`), returning schema-checked output (`structured_output`)
 * and waiting for background runs (`bg_wait`). Allowed only in a child session.
 */
export const CHILD_PROTOCOL_TOOLS = ["contact_supervisor", "structured_output", "bg_wait"];

/**
 * Built-in search tools. Off by default: search goes through `rtk grep` /
 * `rtk find` / `rtk ls` in bash (compact output, one less tool schema per
 * request). `pi --enable-builtin-tools` activates them in every mode; they
 * are always allowed by the rules, so enabling them via pi's `defaultTools`
 * works too.
 */
export const BUILTIN_SEARCH_TOOLS = ["grep", "find", "ls"];

export const BUILTIN_TOOLS_FLAG = "enable-builtin-tools";
