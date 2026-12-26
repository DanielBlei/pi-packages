# pi-keeper: architecture

How the package is put together and where to change things. Start here for a
task; read [the ADRs](adr/README.md) for *what* is decided and why, and
[guide.md](guide.md) for what the user sees. Code wins over this file:
it names files and symbols, not line numbers, so it stays true longer.

## Highlights

1. **One gate.** Every tool call passes `pi.on("tool_call")` in
   `extensions/keeper/call-events.ts`; the decision comes from `evaluate` in `rules/evaluate.ts`
   over the rule set of the current mode (`MODES` in `modes/table.ts`).
2. **Strictest wins.** deny > ask > allow across all matching rules; the
   mode's fallback applies only when nothing matches.
3. **Fail closed.** Unparseable or unresolvable input is not read-only and not
   covered by a rule (`bash/`).
4. **Approved means unchanged.** After a dialog approves a call its input is
   locked (`lockApprovedInput`); another extension changing it fails the call.
5. **Plan mode writes exactly one project file**, the session plan file;
   `exit_plan_mode` reads that file and asks for approval; when a planning run ends without it, `keeper/plan-fallback.ts` opens the same review.
6. **Everything the model reads from us is catalogued below**
   ([Model-facing text](#model-facing-text)). Change those strings there, in
   the code and in the pinned tests together.
7. **Data vs logic.** `modes/` is tables only; `bash/` analyses commands
   and paths; `rules/` decides; `index.ts` creates the session state and wires `keeper/`, which holds the events, commands and dialogs.

## Module map

| Layer | File | Role |
|---|---|---|
| Wiring | `extensions/index.ts` | Default export `keeperExtension(pi, {childMode})`: creates the state objects of the session and wires the `keeper/` modules, in registration order |
| Wiring | `extensions/keeper/` | `state.ts` (the state interfaces), `create*` factories (grants, modes, lanes, project and rulebook review, background asks, `ask.ts`, `judge.ts`, `/permissions` and `/keeper` logic) and `register*` functions (events, `exit_plan_mode`, commands, shortcuts). Each gets only the state and functions it uses; none holds module-level state |
| Wiring | `extensions/child-plan.ts`, `child-default.ts`, `child-auto.ts` | Entry shims for subagent children (`childMode` forced; `child-auto` picks auto or default by whether the child's asks can reach a user: a UI relay, or the parent's mailbox); not in the pi manifest |
| Data | `extensions/modes/` | `MODES` (default/auto/agentic/plan: tools, rules, fallback, badge, prompt), `GLOBAL_RULES`, `MODE_CYCLE` (the shortcut), `MODE_NAMES` (`/mode`), `MODE_ANNOUNCEMENTS`, `PRIVILEGE_REASON`, every command/path table |
| Analysis | `extensions/python-hazard.ts`, `script-hazard.ts` | Visible effects of inline code as shell lines for the hazard checks |
| Decision | `extensions/rules/` | `evaluate`, the `Matcher` union, `lockApprovedInput`, `commandOf`/`pathOf` |
| Shells | `extensions/utils.ts`, `modes.ts`, `rules.ts`, `project-rules.ts` | Re-export `bash/`, `modes/`, `rules/` and `project-rules/`: `scripts/replay.ts` loads these paths from every tree it compares. New code imports the real files |
| Analysis | `extensions/program/` | The expander: loops, variables and inline python to the text the rules judge (`expandCommand` in `entry.ts`) |
| Analysis | `extensions/bash/` | Tokenizer, read-only classifier, dangerous/privileged/secret detection, outside-cwd checks, prefix derivation and pattern ladder, scratch dir |
| Persistence | `extensions/project-rules/` | `.pi/settings.local.json` parse/compile, trust hash store, atomic save |
| UI | `extensions/settings-panel.ts` | the `/keeper` panel: one tab per section (`flowSections` in `keeper/settings-values.ts`) |
| Persistence | `extensions/config.ts` | `<agent dir>/pi-keeper.json` (`readOnlyTools`, `subagentsFollowAuto`, `projectExactCommands`, `backgroundAutoFallback`, `backgroundAsks`, `backgroundAskTimeoutMs`, `backgroundAskPopup`, `projectCommandApprovals`, `projectReadApprovals`, `modeInstructions`, `modeFlashSecs`, `commandColors`), `backgroundAsksEnabled` (setting + env kill switch), parse with defaults and warnings, merge-save for `/keeper` |
| Prompt | `extensions/child-lane.ts` | `childLaneLine` (the per-lane awareness text appended to every child prompt, computed from mode + relay + actual tools), `childLaneName` (shared with the deny messages), `parentLaneHint` (the one-sentence parent hint: agent roles, background-child behavior, and the workflow-script form that survives a reply which already made a tool call) |
| UI | `extensions/dialog.ts`, `options.ts`, `title.ts`, `preview.ts`, `attention.ts` | Permission dialog (Enter guard, UI-5; `guardedSelect` gives it to the other prompts that open on their own: both project reviews and the pi-cc-extensions fix), option lists, styled titles, diff/command preview, bell; the full-command body takes the `commandColors` slot, or pi's highlighter (`builtin-syntax`), or the renderer `pi-shell-highlight` publishes under `Symbol.for("pi.shell-highlight.v1")` via `shell-highlight-bridge.ts`. `shell-highlight` also paints the one-line `bash: <command>` title (a segment carries its language) and a `bash`/`sh` fence in the plan view (`paintShellLines`, `plan-approval.ts`); lines whose text differs from the command are replaced by pi's highlighter |
| UI | `extensions/rules-view.ts` | The `/rules` view: `rulesRows` (pure), `renderRulesList`/`renderRuleDetail` (pure, narrow theme) and a small `ctx.ui.custom` list that hands back the picked rule; `rulesText` is the plain form for a session without a TUI |
| Rulebook | `extensions/rulebook/` (`rulebook.ts`, `deadline.ts`, `evidence.ts`, `verdict.ts`, `fires.ts`, `edit.ts`, `state.ts`, `session-events.ts`, `edit-shape.ts`, `prompts.ts`, `stats.ts`, `probe.ts`, `probe-events.ts`, `probe-child.ts`, `review.ts`) | The rulebook engine and its files, frozen until 0.4.0 removes it (ADR 0010, "Its own package"): discovery and matching, evidence and the judge, the fire path and outcomes, the regex check on rule-file writes, the Review… request |
| UI | `extensions/keeper/rule-panel.ts`, `extensions/rulebook/edit.ts` | One rule as a settings panel: `applyRuleChange` (testable with fake effects), `setRuleField` and `editRuleFile` (pure / one synchronous read-check-write) |
| Rulebook | `extensions/rulebook-owner.ts`, `extensions/rule-files-notice.ts` | Asks pi-rulebook at `session_start` whether it runs the rules; the notice for a user who has rules and no pi-rulebook |
| UI | `extensions/dialog-lock.ts` | `withDialogLock`/`isDialogLocked`: a FIFO lock so only one dialog is open; every user-facing dialog takes it. The queue is on `globalThis` and pi-rulebook has the same file; `endDialogs` frees it at shutdown, when pi drops open dialogs |
| UI | `extensions/plan-approval.ts` | `PlanView` transcript row and the docked plan selector. With pi-cc-extensions loaded, the plan is a transcript entry of its own (`showPlanRow` in `keeper/plan-fallback.ts`), because that package folds neighbouring tool rows |
| Integration | `extensions/subagents-bridge.ts`, `ui-relay.ts` | pi-subagents registry, parent UI relay for foreground child asks; `relaylessChildMode` (the mode of a child with no UI relay) |
| Integration | `extensions/session-grants.ts`, `session-grant-store.ts` | The parent's session grants published to a per-session file, read by background children |
| Background asks | `extensions/ask-mailbox.ts` | The file mailbox schema and hardened I/O: request, reply and cancel files under `<agent dir>/pi-keeper/asks/<sha256(parent session)>/`, strict validation, claim-by-rename, caps, sweep |
| Background asks | `extensions/ask-server.ts` | Parent side: polls the mailbox, re-judges each request (`judge`), answers the settled ones, queues the rest for the dialog under the popup policy (`mayPopUp`), badge, TTL, drop of dead children, `stop()` denies what is pending |
| Background asks | `extensions/ask-heartbeat.ts` | `<askDir>/alive` (`{v, pid, at}`): the parent writes it while its server runs; the child's `heartbeatFresh` gates asking |
| Background asks | `extensions/remote-relay.ts` | Child side: `askParent` files the request and polls for the reply (fails closed), `parentListening`, `canAskParent`, `sanitizeLabel` |
| Background asks | `extensions/secure-file.ts` | Shared hardened I/O: `writeFileAtomic` (0600, O_EXCL|O_NOFOLLOW, rename), `ensureSecureDir` (0700, ours, symlink walk), `readJsonFile` (lstat, O_NOFOLLOW, owner, size cap), `isPidAlive` |
| Integration | `extensions/rtk-rewrite.ts` | Optional `rtk rewrite` of approved bash |
| Observability | `extensions/telemetry.ts` | `pi-keeper-permission` session entries (never sent to the model) |
| Prompts | `prompts/contract.md`, `plan-mode.md`, `auto-mode.md`, `agentic-mode.md`, `default-mode.md`, `child-plan.md`, `child-default.md`, `child-auto.md` | `contract.md` is the constant system-prompt section; the mode prompts are the first part of the mode message; none load as commands; the one template is `prompt-templates/new-rule.md` (`/new-rule`) |
| Prompt blocks | `extensions/prompt-blocks.ts` | Composes the constant section (with its `{{placement}}` paragraph), the mode message and a child's rules message, and decides what still needs sending (`nextDelivery`: the whole block on any change, a grant included, the context lines' `context` fingerprint); pure, unit-tested |
| Context lines | `extensions/context-line.ts` | The git and date lines for the mode/rules messages: `readGitState` walks up to the first `.git` (a worktree's `gitdir` file and its `commondir` included, never crossing the home directory), `todayLine` states the local date; fail-soft — every git file is read capped and regular-only (`readCappedText`: a FIFO or a link to a device is refused, never read), and a name git could not have written (`isPlausibleBranch`, which also refuses a reftable repo's `.invalid` placeholder) means the part is left out; unit-tested |
| Rulebook | `extensions/rulebook/rulebook.ts` | Behavior rules that fire on the model's finished answer: rule files (`description` + `condition` + body), discovery (user `<agent dir>/pi-keeper/rules`, project `.pi/rules` behind the trust gate), matching the last `RULE_SCAN_CAP` chars (each match grown to its sentence, `except` on it, once while the correction is in context, `firedInContext`), the correction text from `prompts/rule-warning.md`, the fired records read back from the branch, the example rule `ensureUserRuleDir` seeds once (`.example-seeded` marker), and the skip reasons; free of pi types, unit-tested |
| Child thinking | `extensions/thinking.ts` | `THINKING_LEVELS` (pi's order), `childThinkingLevel`: the `/keeper` setting `subagent-thinking` (`follow` = the higher of the child's own level and the parent's, `role` = the child's own), `maxThinking`; pure, unit-tested |
| Scripts | `scripts/extract_flow.py`, `aggregate_failures.py`, `measure_cd.py`, `measure_context.py`, `measure_loops.py`, `exclude_exit_plan_mode.py`, `scripts/charts/` (`lib.ts` reads the charts, `check.ts` renders them) | Rebuild a session's permission flow (`--stats`: aggregate per model); aggregate failures across conversations; count bash calls opening with `cd` into the session cwd, parent vs child; count branch/date-probe bash calls and mode-message deliveries, parent vs child; count runs of consecutive identical tool calls and report the loop-detection gate number, parent vs child (async transcripts included); render the docs' Mermaid charts; pi-cc-extensions renderer opt-out |
| Tests | `tests/unit`, `tests/integration`, `tests/mocks/pi.ts` | See [Testing](#testing) |

## Life of a tool call

1. `tool_call` fires. `decide()` runs `evaluate(MODES[mode].permissions,
   GLOBAL_RULES, call, evalContext)`. The context carries session rules,
   project rules (re-read when the file signature changes, trust gate
   applied), workflow-command grants, MCP read-only hints, read grants, fetch hosts.
2. `allow` returns (a note may be attached for the "why it ran" badge).
   `deny` returns `{block, reason}` where `reason` comes from `denyReason()`;
   privilege escalation also terminates the turn.
3. `ask` joins `dialogsState.queue` (dialogs are serialized). The decision is
   re-evaluated after waiting; if the user already rejected something this
   run (`rejectedThisRun`) the call is auto-rejected without a dialog.
4. `ask()` builds the option list (`options.ts`), the preview, rings the
   attention bell and shows `permissionDialog` under `withDialogLock`. A
   foreground child asks through the UI relay; a background child files the
   call in the parent's mailbox (`askTheParent`, below); with neither, or with
   no UI, the ask is denied.
5. The answer dispatches: allow once, remember for session/project (pattern
   ladder), allow edits, switch to auto, grant a directory, reject, reject with
   feedback. Each branch logs a telemetry entry.
6. On approval of bash the optional rtk rewrite is applied, then the input is
   locked.

### Life of a background ask

```
background child                         <askDir>                       parent (ask-server, every 500 ms)
tool_call -> ask()
  canAskParent? (setting, snapshot,
   fresh heartbeat) else deny at once
  askParent: write requests/<id>.json -->
                                                                        takeRequests: rename -> .taken
                                                                        judge(request): own rules + grants,
                                                                          stricter(own clamp, claimed mode)
                                                                        allow / deny -> reply now
                                                                        ask -> queue; mayPopUp? (popup policy,
                                                                          dialog lock) else badge + /approvals
                                                                        dialog "Background subagent <name>:"
  poll replies/<id>.json (250 ms) <--  replies/<id>.json {nonce, decision} grants applied here, then reply
  allow -> the call runs
  deny/cancelled -> deny text with a reason clause
```

The child also stops waiting when `parentListening` turns false (deny
`parent-gone`, at once), at `backgroundAskTimeoutMs` (deny `timeout`) or when
its abort signal fires (`cancelled`); in the last two it files `cancels/<id>.json`
so the parent closes the dialog. The parent's `stop()` (session end, `/new`,
`/resume`, `background-asks` toggled off) denies everything pending with
`parent-session-ended` (`asks-turned-off` when asks are switched off) and
removes the heartbeat. A request too large to write is denied at once with
`request-size`.

## Rule evaluation

Each mode (`MODES` in `extensions/modes/table.ts`) is a **fallback action** plus a
list of **rules**. Every rule that matches a tool call contributes its
action; `evaluate` in `extensions/rules/evaluate.ts` takes the strictest:
**deny > ask > allow**, the usual precedence for allow/ask/deny rule sets. If nothing matches, the fallback
applies (default: ask, auto: allow, plan: deny). Consequences:

- An allow rule never overrides a dangerous-command ask, a secret ask or the
  privilege deny. `allow Bash(git push *)` still asks.
- Every tool call goes through the rules, including tools from other
  packages, MCP, PowerShell and codemode tools. Hiding a tool is not treated
  as enforcement.
- Matchers are predicates over the call (`outsideCwdRead`,
  `outsideCwdDestructive`, `secretSearch`, ...); the table in `MODES` shows
  which tool kinds and modes each one asks or denies in.

### Mode rule sets, conceptually

- **default:** reads and read-only bash are free; everything else asks;
  rules (session, project, workflow command) can cover bash.
- **auto:** allow by default plus a fixed ask list (see [Auto mode today](#auto-mode-today)). No rule is
  needed to run things.
- **plan:** deny by default plus an allowlist: reads, read-only bash, the plan
  file and scratch dir, read-only MCP tools. Non-read-only bash asks (planning
  sometimes needs a test run); dangerous bash is denied, not asked, because it
  is never context-gathering and a dialog would invite the model to run it.

The charts under "Behavior at a glance" draw these three; agentic uses auto's rules.

### Behavior at a glance

The charts show what the rule tables in `modes/` do. They are drawn as
**layers**, not as an if-chain: `evaluate` takes the strictest matching rule
(deny, then ask, then allow), so an ask below never has to "wait for" an allow
above it, and the order of the rules is not behavior. Read each mode chart as
*any deny rule matches → deny; else any ask rule matches → ask; else any allow
rule matches → allow; else the fallback*. The global rules (first chart) take
part in every mode, so a global deny or ask beats a mode's allow.

Every rule group node names its rules as `matcher: <name>` or `tool: <name>`
(`tool: reads` stands for the read-only built-ins in `READ_TOOLS`). These tags
are what `tests/unit/mode-charts.test.ts` compares with `MODES` and
`GLOBAL_RULES`, layer by layer, so a rule added, moved or removed in
`modes/` fails the test until the chart is updated. The test checks names and
layers, not arrows: re-read the edges when you change one.

**Evaluation core.**

```mermaid
%% chart: core
flowchart TD
    c_call(["tool call"]) --> c_global
    subgraph c_global["Global rules, every mode"]
        subgraph c_global_deny["deny"]
            c_priv["Privilege escalation: sudo, su, doas, pkexec<br/>matcher: privilegedBash"]
            c_bridge["Subagent launch while children would run unchecked<br/>matcher: bridgeInactive"]
            c_pdeny["A deny rule in .pi/settings.local.json<br/>matcher: projectDeny<br/>matcher: projectDenyTool"]
        end
        subgraph c_global_ask["ask"]
            c_pask["An ask rule in .pi/settings.local.json<br/>matcher: projectAsk<br/>matcher: projectAskTool"]
        end
    end
    c_global --> c_merge["Add the matches of the mode's rules<br/>default, auto and plan charts below<br/>strictest wins"]
    c_merge --> c_d{"any deny?"}
    c_d -- yes --> c_denied(["DENY: blocked with the reason from denyReason<br/>privilege escalation also ends the turn"])
    c_d -- no --> c_a{"any ask?"}
    c_a -- yes --> c_asked(["ASK: the dialog flow, next chart"])
    c_a -- no --> c_l{"any allow?"}
    c_l -- yes --> c_allowed(["ALLOW: a note may explain why it ran<br/>no rewrite, no lock: both follow a dialog"])
    c_l -- no --> c_fb["the mode's fallback<br/>default: ask, auto: allow, plan: deny"]
    classDef denyC fill:#fde2e2,stroke:#c0392b,color:#000
    classDef askC fill:#fff4d6,stroke:#d68910,color:#000
    classDef allowC fill:#e0f5e0,stroke:#27ae60,color:#000
    classDef fbC fill:#eeeeee,stroke:#777777,color:#000
    class c_denied denyC
    class c_asked askC
    class c_allowed allowC
    class c_fb fbC
```

**What an ask does.** Option labels are not repeated here: they live in
`options.ts` and `tests/integration/dialogs.test.ts`.

```mermaid
%% chart: ask
flowchart TD
    k_ask(["ASK"]) --> k_queue["Dialogs run one at a time<br/>the decision is re-made after waiting"]
    k_queue --> k_rej{"Did the user already say No<br/>earlier in this run?"}
    k_rej -- yes --> k_auto(["Auto-reject, no dialog"])
    k_rej -- no --> k_ui{"Is there a user to ask?<br/>a subagent child asks through its parent"}
    k_ui -- no --> k_noui(["Deny: no interactive user<br/>the model is told to continue without it"])
    k_ui -- yes --> k_dialog["Permission dialog<br/>options depend on the mode and on why it asked"]
    k_dialog --> k_yes["Yes: run once"]
    k_dialog --> k_rem["Yes and remember<br/>command prefix for the session or the project<br/>exact command: default mode only, no prefix possible, no removal<br/>&nbsp;&nbsp;(project scope too, with the project-exact-commands setting)<br/>all edits this session, a directory for reads"]
    k_dialog --> k_auto2["Yes and switch to auto<br/>default mode only, never for a child"]
    k_dialog --> k_no["No or Esc: stop and wait<br/>later asks in this run are auto-rejected"]
    k_dialog --> k_fb["No with feedback<br/>the model continues with the note"]
    k_yes --> k_run["Allowed: bash is rewritten for rtk if installed<br/>then the input is locked"]
    k_rem --> k_run
    k_auto2 --> k_run
    k_dialog -.-> k_tel["Every answer is logged as a<br/>pi-keeper-permission entry"]
    classDef denyC fill:#fde2e2,stroke:#c0392b,color:#000
    classDef allowC fill:#e0f5e0,stroke:#27ae60,color:#000
    class k_auto,k_noui,k_no,k_fb denyC
    class k_yes,k_run allowC
```

**default** (fallback: ask): reads and read-only bash are free, everything else
asks, and rules you approved cover bash.

```mermaid
%% chart: default
flowchart TD
    d_call(["tool call<br/>the global rules also apply"]) --> d_deny
    subgraph d_deny["1. Deny layer"]
        d_deny_exit["Tools of another mode: ending plan mode, escalating a blocked call<br/>tool: exit_plan_mode<br/>tool: ask_approval"]
    end
    d_deny -- match --> d_r_deny(["DENY"])
    d_deny -- none --> d_ask
    subgraph d_ask["2. Ask layer"]
        d_ask_danger["Dangerous shell command<br/>matcher: dangerousBash"]
        d_ask_write["Edit or write to a protected path or outside the project<br/>matcher: protectedPath<br/>matcher: outsideCwd"]
        d_ask_read["Read safety: secret files, secret environment variables, secret searches,<br/>uploads of a secret, the first read outside the project<br/>matcher: secretFile<br/>matcher: secretBash<br/>matcher: secretSearch<br/>matcher: secretUpload<br/>matcher: outsideCwdRead"]
    end
    d_ask -- match --> d_r_ask(["ASK: the dialog flow"])
    d_ask -- none --> d_allow
    subgraph d_allow["3. Allow layer"]
        d_allow_reads["Reads and launching a subagent (one child, or a workflow child)<br/>tool: reads<br/>tool: subagent<br/>tool: subagent_launch"]
        d_allow_ro["Read-only shell command<br/>matcher: readOnlyBash"]
        d_allow_ok["Approved earlier: session prefix, exact command, project rule<br/>matcher: rememberedBash<br/>matcher: rememberedVerbatim<br/>matcher: projectAllowBash"]
        d_allow_tool["Read-only tools from other packages<br/>matcher: readOnlyTool"]
        d_allow_grant["A tool or gateway call granted for the session or the project<br/>matcher: toolGrant"]
        d_allow_files["The session's own files: plan file, scratch dir, a subagent's report<br/>matcher: planFile<br/>matcher: scratchFile<br/>matcher: subagentArtifact"]
        d_allow_edits["Edits allowed for this session<br/>matcher: sessionEdits"]
        d_allow_child["Subagent protocol tools, inside a child only<br/>matcher: childSession"]
    end
    d_allow -- match --> d_r_allow(["ALLOW"])
    d_allow -- none --> d_fb["fallback: ask"]
    classDef denyC fill:#fde2e2,stroke:#c0392b,color:#000
    classDef askC fill:#fff4d6,stroke:#d68910,color:#000
    classDef allowC fill:#e0f5e0,stroke:#27ae60,color:#000
    classDef fbC fill:#eeeeee,stroke:#777777,color:#000
    class d_deny,d_r_deny denyC
    class d_ask,d_r_ask,d_fb askC
    class d_allow,d_r_allow allowC
```

**auto** (fallback: allow): nearly everything runs; a fixed list asks. **agentic** uses the same rules object, so it has no chart: `judge.ts` blocks where auto asks ([Agentic mode](#agentic-mode)).

```mermaid
%% chart: auto
flowchart TD
    a_call(["tool call<br/>the global rules also apply"]) --> a_deny
    subgraph a_deny["1. Deny layer"]
        a_deny_exit["Ending plan mode while not planning<br/>tool: exit_plan_mode"]
    end
    a_deny -- match --> a_r_deny(["DENY"])
    a_deny -- none --> a_ask
    subgraph a_ask["2. Ask layer"]
        a_ask_danger["Dangerous shell command<br/>matcher: dangerousBash"]
        a_ask_shell["Shell writes or deletes aimed outside the project, and commands run there<br/>matcher: outsideCwdBashWrite<br/>matcher: outsideCwdDestructive<br/>matcher: outsideCwdRun"]
        a_ask_write["Edit or write to a protected path or outside the project<br/>matcher: protectedPath<br/>matcher: outsideCwd"]
        a_ask_read["Read safety: secret files, secret environment variables, secret searches,<br/>uploads of a secret, the first read outside the project<br/>matcher: secretFile<br/>matcher: secretBash<br/>matcher: secretSearch<br/>matcher: secretUpload<br/>matcher: outsideCwdRead"]
    end
    a_ask -- match --> a_r_ask(["ASK: the dialog flow"])
    a_ask -- none --> a_allow
    subgraph a_allow["3. Allow layer"]
        a_allow_files["The session's own files: plan file, scratch dir, a subagent's report<br/>matcher: planFile<br/>matcher: scratchFile<br/>matcher: subagentArtifact"]
    end
    a_allow -- match --> a_r_allow(["ALLOW"])
    a_allow -- none --> a_fb["fallback: allow<br/>everything else runs without a dialog"]
    classDef denyC fill:#fde2e2,stroke:#c0392b,color:#000
    classDef askC fill:#fff4d6,stroke:#d68910,color:#000
    classDef allowC fill:#e0f5e0,stroke:#27ae60,color:#000
    class a_deny,a_r_deny denyC
    class a_ask,a_r_ask askC
    class a_allow,a_r_allow,a_fb allowC
```

**plan** (fallback: deny): an allowlist. Edits, PowerShell and tools nobody
listed are denied by the fallback; a command that is not read-only asks,
because planning sometimes needs a test run.

```mermaid
%% chart: plan
flowchart TD
    p_call(["tool call<br/>the global rules also apply"]) --> p_deny
    subgraph p_deny["1. Deny layer"]
        p_deny_danger["Dangerous bash: the step goes into the plan instead<br/>matcher: dangerousBash"]
    end
    p_deny -- match --> p_r_deny(["DENY"])
    p_deny -- none --> p_ask
    subgraph p_ask["2. Ask layer"]
        p_ask_bash["Bash that is neither read-only nor approved earlier<br/>matcher: unapprovedBash"]
        p_ask_read["Read safety: secret files, secret environment variables, secret searches,<br/>uploads of a secret, the first read outside the project<br/>matcher: secretFile<br/>matcher: secretBash<br/>matcher: secretSearch<br/>matcher: secretUpload<br/>matcher: outsideCwdRead"]
    end
    p_ask -- match --> p_r_ask(["ASK: the dialog flow"])
    p_ask -- none --> p_allow
    subgraph p_allow["3. Allow layer"]
        p_allow_reads["Reads, launching a subagent (one child, or a workflow child), and asking to leave plan mode<br/>tool: reads<br/>tool: subagent<br/>tool: subagent_launch<br/>tool: exit_plan_mode"]
        p_allow_ro["Read-only shell command, or one approved earlier<br/>matcher: readOnlyBash<br/>matcher: rememberedBash"]
        p_allow_tool["Read-only tools from other packages<br/>matcher: readOnlyTool"]
        p_allow_files["The session's own files: plan file, scratch dir, a subagent's report<br/>matcher: planFile<br/>matcher: scratchFile<br/>matcher: subagentArtifact"]
        p_allow_child["Subagent protocol tools, inside a child only<br/>matcher: childSession"]
    end
    p_allow -- match --> p_r_allow(["ALLOW"])
    p_allow -- none --> p_fb["fallback: deny<br/>edits, PowerShell and unlisted tools"]
    classDef denyC fill:#fde2e2,stroke:#c0392b,color:#000
    classDef askC fill:#fff4d6,stroke:#d68910,color:#000
    classDef allowC fill:#e0f5e0,stroke:#27ae60,color:#000
    class p_deny,p_r_deny,p_fb denyC
    class p_ask,p_r_ask askC
    class p_allow,p_r_allow allowC
```

### Read-only MCP tools

A tool runs without a dialog in default and plan when its annotations say
`readOnlyHint: true` and `destructiveHint` is not `true` (pi reports them via
`pi.getAllTools()`; hints are cached per tool name and refreshed when MCP
servers change). A tool without annotations is not read-only. The matcher
(`NEVER_READ_ONLY_TOOLS` in `rules/body.ts`) excludes `bash`, `powershell`, `edit`,
`write` and `exit_plan_mode` regardless of claims. The trust is explicit: the
hints are the tool author's claim and aren't verified, so a server that
mislabels a write tool gets it run unasked. Any ask or deny rule still wins.
In plan mode these tools stay active because every mode declares the same
tools, and tools this package doesn't manage (`MANAGED_TOOLS`) are never swapped.

### Tool grants (default mode)

A tool that is not built in, or a call through the `mcp` gateway, that falls to
default mode's ask offers "don't ask again for `<key>` this session" and, with
`projectCommandApprovals` on, "always allow `<key>` in this project". The key
(`extensions/tool-grants.ts`) is `Tool(<name>)` for a directly registered tool,
`Mcp(<server>/<tool>)` or `Mcp(<tool>)` for a gateway call, and
`Mcp(<server>/catalog)` or `Mcp(catalog)` for a gateway lookup. It matches
exactly: a server-qualified key never covers an unqualified call. The session
grant is shared with every subagent (relay and snapshot, like the fetch hosts);
the project grant is an allow rule in `.pi/settings.local.json`. `Tool(...)` and
`Mcp(...)` ask and deny rules apply in every mode; plan mode and auto mode ignore
allows. Never grantable: `connect`, any `action`, `mcpScript`, unknown gateway
keys, `UNLISTABLE_TOOLS` (compared lowercased, without `_`, `-`, `.`), built-in
tools, and a directly registered tool annotated `destructiveHint: true` (gateway
sub-tools carry no annotations pi-keeper can see). A tool name with a write-like
word gets "(may change data)". Allow keys match exactly; ask/deny rules match
broadly (case-insensitive, server optional, `server_tool` prefixed names, other
gateway keys ignored), so reshaping a call cannot dodge a deny.

### Read-only tools from other packages

Tools from other packages carry no annotations, so `readOnlyTool` also
matches the names in `readOnlyTools` of `<agent dir>/pi-keeper.json`
(`extensions/config.ts`; the defaults in `DEFAULT_READ_ONLY_TOOLS` include `web_search`,
`fetch_content`, the `lsp_*` readers and the MCP resource readers). `mcp` (it runs any
MCP sub-tool, destructive ones included) and `subagent` can't be listed: the
name hides what runs, so config.ts rejects them with a warning and
`NEVER_LISTED_TOOLS` in `rules/body.ts` ignores them anyway. Plan mode used to deny these and tell the model to "add it to the
plan", which small models read as a bug, and default mode asked for every
`lsp_diagnostics` after an edit. The file is global only (a project file could
let a cloned repo grant itself tools), names are exact and `NEVER_READ_ONLY_TOOLS`
still wins. A tool nobody listed is denied in plan with wording that says it
is unavailable, not that it belongs in the plan.

## Read-only classification

A mistake here is a silent action, so the classifier is an allowlist that fails closed: every segment of a compound command must pass, and an unknown flag or an unparsed script is not read-only. Allowing a command means allowing a shape of it (`sort` yes, `sort -o` no). Redirects to files and substitution are rejected wholesale by the classifier itself, and so are heredocs and here-strings except as plain data for a line of a few readers (`stripDataFeeds`, `dataLine`); checksum tools are on the list except with `-c`/`--check`. `xargs` never makes an argument-sensitive tool read-only, because the words it appends are not the ones checked. Code: `isReadOnlyCommand` in `extensions/bash/verdict.ts`, tables in `extensions/modes/`; cases in `tests/unit/bash-*.test.ts`.

**One directory model.** `walkUnits` in `bash/walk.ts` lists every simple command, also inside subshells, substitutions, `sh -c`, `eval` and runners, with the directories it may run in: `cd`, `pushd`, `popd`, `env -C` and the `-C`-style flags of `git`, `make`, `tar` and package managers (`DIR_FLAGS`). A target that is not literal gives an unknown directory. The dangerous, secret, outside-read, write-target and outside-run checks read it; most keep the older flat reading too, which can only add an ask. In an unknown place, a relative name that ends like a secret under home still counts (`endsLikeHomeSecret`). A remembered or project command rule covers a command only when every directory it may work in is in the project, the scratch dir or, for git, a granted repository (`runsAtHome`; [ADR 0004](adr/0004-grants-and-running-elsewhere.md)). One narrow loosening sits on top: a `cd` to a readable directory followed only by directory-neutral readers is no blocker (`readsWhereItLands`); rule coverage and the hazard checks never see it. Cases: `tests/unit/policy-matrix.test.ts`.

The classifier judges the text as written. A step before it, `programOf` in `extensions/program/`, expands a small provable subset of shell into the copies that would run. Each copy is judged by the same rules, the command runs when every copy is read-only or covered, and a prefix grant covers every copy. Allow rules read the expanded text strictly; hazard checks read it more widely ([ADR 0006](adr/0006-unknown-and-inline-code.md)):

- In default and plan, a scanner or deny matcher reads the expanded text when an allow came through it (`viaP` in `rules/`). The secret scanners (`SECRET_SCANNERS`) and project denies read it whenever there is one, so `x=.en; cat "${x}v"` asks in every mode. `secretBash` expands the line with captured credential printers taken out first (`bash/captured.ts`): expansion would turn `x=$(gh auth token)` back into a bare printer.
- In auto, which has no allow rule for an expansion to come through, every hazard check reads it (`everywhere` on the seam), with output redirects kept (`hazard: true`), so `x=push; git $x` and `d=.git; echo > $d/x` ask.
- After a plain shell expansion (variables, loops and `if` only: no python, no `<`), `dangerousBash`, `outsideCwdDestructive` and `secretSearch` judge only the expanded text (`JUDGED_EXPANDED`), which says exactly what runs: `rm -rf cw$n` in a loop runs inside the scratch dir instead of asking as an unresolved delete.
- In auto, the visible effects of inline python are hazard lines too (below).

Cases: `tests/unit/program.test.ts`, `tests/unit/shell-expansion.test.ts`.

- **Expanded:** a `for` over at most 16 literal words (`MAX_LOOP_WORDS`, at most 64 unrolled bodies), literal assignments to a lowercase or single-capital name (brackets only inside quotes), `cmd < file` as `cat file | cmd`, and an unquoted heredoc into the scratch dir whose body has no `$`, backtick or backslash (treated as quoted; `cat >> f <<EOF` as `>`).
- **Glob loops** ask once per session (grant `loopGlobs`, offered by `offerLoopGlobs` in `keeper/ask.ts` only when a dry run with the grant would allow). Hard limits that always ask: a match starting with `-` (unless the glob starts with `./` or contains `/`), an unquoted name with a space, a write or `cd` earlier, a glob in the scratch dir, a body that is not read-only, more than 64 matches (`MAX_GLOB_WORDS`), or none.
- **Inline python** (`python3 -c '...'` or `"..."` when bash passes it on unchanged, `python3 - <<'EOF'`, `cat <<'EOF' | python3 [-]`; `python`, `python3.N` or an absolute path also work, with flags `-uBIEsSq`) is parsed by Python's own `ast` in an isolated interpreter, never run (`extensions/python.ts`). Only allow-listed imports, calls and methods pass. Literal-path reads, non-recursive listings and scratch-dir writes become `cat`/`ls`/`touch` of the same paths, and a recursive name listing (`rglob`, `glob('**/…')`, `os.walk`) becomes `find <root>`: nothing it yields can be folded to a literal, so it never reaches a call that takes a path, and a pattern with a directory part is refused because it could step through a symlink, so the existing read, secret and scratch rules judge them. A `for` over a literal list of names (at most 16, 64 combinations) or over `glob.glob`/`iglob`, `os.listdir`, `Path.glob` or `Path.iterdir` binds the loop variable once per value or, for a listing, to "a match"; the reads become `cat` of the pattern, and the secret, outside-read and symlink checks judge what the pattern matches at check time (dotfile patterns of `listdir`/`iterdir` are expanded against the files present). A write path built from a match asks. A comprehension over a listing, or over a top-level name bound once to one, also adds `ls -- <root> | xargs cat`, so the directory gets the secret walk of a piped list. `yaml`, `sqlite3` and `zipfile` have their own allow-lists per module and per object type (`METHODS`, `check_sql`); `yaml` is modelled without being imported. A `-c` script after a pipe may read `sys.stdin`, and its output may go only to `head` or `tail`. After `cd`, the script's directory must be certain and inside the project or its repository (`pythonRunDir`). `__name__ == "__main__"` is the one allowed dunder. `while` asks once per session (grant `pythonWhile`, `offerPythonWhile`). The first-line tail is limited to `2>&1`, `2>/dev/null`, then `|`, `&&`, `||`, `;` and plain words (no quote, backslash, `#`, `$`, backtick or `<`), so bash cannot move the body or bind a redirect to python. Everything else (unknown import, computed path, recursion that reads, `-m`, a double-quoted `-c` that bash would rewrite, any other script piped into python, an unquoted or `<<-` delimiter, a here-string, python after any other `cd`, a coding declaration or BOM (python decodes file bytes by the cookie, the shell and `-c` do not, so a utf-7 cookie could hide `os.system`), an interpreter inside the run or scratch dir or a pi-keeper temp dir, in a `shims` directory or on a relative `PATH` entry, a `python` that is not Python 3, a `PYTHON*` variable, a shadowing `json.py` in the project dir, no `python3` on PATH) is not expanded and asks.
- **Arguments and script files:** each script becomes a placeholder command while loops and variables are expanded, so `placePython` analyzes it with the literal `sys.argv` of each copy. `python3 FILE` is found there too and read from disk (`readScript`), or from a `cat > FILE <<'D'` earlier in the line. A script that cannot be analyzed stays as typed and sets `Program.problem`; the rest of the line is still expanded. `Program.modules` lists the real directories it would load from.
- **Blocks** (`program/blocks.ts`, BLOCK-1 to BLOCK-4 in [ADR 0006](adr/0006-unknown-and-inline-code.md)): an `if` becomes all its parts in a row, and `… | while read -r x` becomes `… | cat` and its body once, which may only print. A `cd` is refused in any branch that something may follow: the walker would take it as done, and deletes are judged on the expanded text alone.
- **Asks on purpose:** other `while` loops, `until`/`case`/functions (control flow is not followed), `$( )` and backticks (output can become options or commands), `cd` out of the working directory that more than reads follow, a binding after `&&`/`||` (it may be unset), non-ASCII text in an expanded command, a line continued inside a variable name or operator, and other heredocs and here-strings.
- **Where the grants go:** `loopGlobs` and `pythonWhile` are session grants, shared with subagents through the relay and snapshot (`keeper/grants.ts`, `session-grants.ts`).
- **Loop body rules:** shell keywords are never a prefix, so a `for` that still asks offers its body's command (`patternLadder` over the expanded text, `keeper/ask.ts`), covering each copy; a loop that cannot be expanded gets the exact-command options.

## Scratch dir, shared temp dirs and links

Plan mode can write only the plan file, which leaves no room for notes or repros, so each session gets a scratch dir (`createScratchDir` and `isInsideScratch` in `extensions/bash/paths.ts`). Writes there are allowed in every mode, and deleting inside it is free while the dir itself stays dangerous: the files are the session's own, and a dialog per `rm` would be noise. The dir is recorded in the session (`pi-keeper-scratch`, with the session id) and a process that continues the session reuses it after the same on-disk checks as a child's claim (`isClaimableScratchDir`) — so the mode message that names the dir is not re-sent per process — while a fork, whose copied branch carries the old session id, gets a fresh one. The dir is re-checked on every use, the gate's own reads included (`liveScratchDir`): one that vanished or fails the checks stops counting as scratch at the next call, and the parent's next prompt names a fresh `mkdtemp` dir (one resend). A child's dir is named in its forced prompt, so it is never replaced: a vanished one is made again at the same path, a replaced one keeps its name and loses its privileges. Once per process, after startup, a sweep deletes scratch dirs nothing used for 14 days (`sweepStaleScratchDirs`; "used" is a prompt naming it, which refreshes the dir's mtime): only `pi-keeper-XXXXXX` dirs of this user with mode 0700, never one that holds a mount point.

Outside plan mode every trusted `/tmp/pi-keeper-*` dir is writable the same way (`isSharedScratchPath`, `Scratch` in `bash/paths.ts`), so a subagent can write where its parent or a sibling pointed it, and the parent can judge a background child's write without knowing the child's own dir — except a command that `cd`s into it or removes from it, which needs the own dir: the child names it in its ask, the parent checks the claim on disk (`isClaimableScratchDir`, `acceptedChildScratch`) and uses it to explain the ask only, never to decide it. A bare string in `Scratch` still means the session's own dir only; that is what removals, `mv` sources and destructive commands use. Trust is checked on disk: own uid, no group or world write, no symlink or hard link on the way, no protected name below the dir, and no sharing at all for a session whose cwd is under one. The shared form counts only for creating commands (`SHARED_WRITERS`), because a denylist of removing commands misses `rsync --delete`, `ln -f` and the like; `cd` counts only the own dir. A copy into an existing directory is judged on each landing path (`landings`), not on the directory. Because agents write there unasked, analyzed python runs there only when nothing would shadow a module it loads (`shadowProblem`), no other command of the line may write there, and no call still running may (`callsState.running`, kept in `keeper/calls.ts`, and `busyDirs`); an interpreter there is never trusted. A path is never judged by its text alone when that differs from where the kernel goes: a `..` that cancels a symlink, a dangling link, and a write through a link made earlier in the same command are not scratch. Calls that run in parallel are checked before any of them runs, so a link made by one call is invisible to another; only an OS sandbox would close that. The analysis assumes bash: a `shellPath` such as zsh reads some of these differently.

## Auto mode today

The rules are [ADR 0001](adr/0001-ground-rules.md); this is how the code does it.

Auto is "allow everything, except a fixed ask list": the `ask` rules of `MODES.auto` in `extensions/modes/`. Nothing judges the action with a second model, so a match asks at once.

- **The project** is the working directory and its git repository (`isInProject`; never "/", home or its ancestors).
- **Where auto writes without asking:** scratch and trusted pi-keeper temp dirs, a new entry in `$TMPDIR` or `/tmp` and then what the session created there, deletes included (`isAutoWritable`, `isOwnTemp`, `tempEntries`), the plan file and subagent report dirs.
- **Work grant:** `outsideRunDirs`, applied by `evaluate` in auto only; offered by `workGrantOffer` on outside run, write and delete asks.
- **Inline code:** `python-hazard.ts` (python's `ast`, never run) and `script-hazard.ts` (a text scan of `node`, `deno`, `perl`, `ruby` one-liners) turn visible effects into shell lines (`rm -r -- 'p'`, `touch -- 'p'`, `cat -- 'p'`, `env`, the command itself) that only the hazard checks read; `dangerousBash` reads them in every mode. A delete with an unknown target becomes one on `"$PK_UNRESOLVED"`; other unread code is left out. Extracting a zip or tar archive in python is a write to the target directory, and in a place nobody knows (`cd "$X"`, `env -C "$X"`, `os.chdir` to a computed path) each visible effect is judged there too, so a delete or rename asks as the shell's would. With no `python3`, python code asks. Python script files are read the same way (`scriptFiles`); for one of the project, lines with an unresolved target are dropped (RUN-2). Other script files are not read.
- **Secret session "yes":** `secretCallKey` (tool, directory and command, or file); `evaluate` then skips the secret asks for that exact call.

## Agentic mode

The rules are [ADR 0011](adr/0011-agentic-mode.md). `evaluate` still answers `ask`; `unattended()` (`keeper/blocked.ts`) says that nobody is asked, from the parent's mode or, in a child, from the `unattended` flag of the relay or the grants snapshot.

- **Block:** `judge.ts` records the call and returns the block text before the dialog queue, and again after waiting in it, since the mode may have changed. `sudo` and project `deny` are recorded too, marked as never approvable.
- **Escalation:** `ask_approval` (`keeper/ask-approval-tool.ts`) runs `ask()` in the dialog queue, releases the queue, then runs the stored input with pi's `ctx.executeTool`. That nested call passes the gate again: `takeApproval` accepts it once, by parent tool call id and input, and a rule that denies by then wins.
- **Outside reads:** `readUnattended` (`keeper/subject.ts`) and `secretUnderRead` (`keeper/outside-read.ts`): the directories are scanned, then granted for that one judgement. Never `outsideReadsAllowed`, which skips every outside check.
- **Size limits:** `measure` (`keeper/oversize.ts`) looks again at a bash command the rules allow: `programOf(…, roomy)` unrolls loops up to `MAX_ROOMY_BODIES` and the rules judge the result; a larger loop, a python file `unreadScript` finds too large or not read to its end, or a command over `MAX_CHECKED_BYTES` is an ask with the matcher `oversize`.
- **Limits:** `withLimit` (`keeper/blocked.ts`) adds the texts of AGENT-7 (turns in a row, settled at `turn_end`) and AGENT-12 (one reminder per run) to a block, in children too.
- **Subagents:** a foreground child blocks itself and lists the call through `noteBlocked` on the relay; a background child's request is denied and listed by `judgeRemote`.

## Dialog behavior worth knowing

"Why it asks" is built from the same blockers that make a command not read-only (from the expanded program when there is one, or the reason the expansion was refused), so the explanation and the decision cannot drift. *No* ends the turn and queued parallel calls are rejected until the next input; *No, and tell pi* returns your text as the reason so the model keeps working. Code: `extensions/preview.ts` (sanitised, bounded previews), `extensions/attention.ts`.

## Persistence and telemetry

Session rules are never persisted; project rules are, in the project file. Every decision and dialog answer is logged to the session as a `pi-keeper-permission` entry and never sent to the model, which is how a surprising ask or silent allow gets diagnosed after the fact (`extensions/telemetry.ts`; `scripts/extract_flow.py` rebuilds a flow from a session file).

## Cost and performance

Two paths run constantly: a decision on every tool call, and a poll of the empty ask mailbox. `extensions/perf.ts` counts their work, and `tests/unit/perf.test.ts` holds call-count budgets, so a loaded machine cannot fail them. Left alone on purpose: a backoff on the mailbox poll (it would stretch a new child's first ask from about 0.6 s to 1.6 s) and `fs.watch` (it differs per platform).

## Events, tools and commands

| Hook / registration | Purpose |
|---|---|
| `tool_call` | The gate above |
| `before_agent_start` | Sets the constant `pi_keeper` section (the contract), then appends the mode message (a child: the rules message) when it changed; with `modeInstructions: "prompt"` composes contract + mode + rules into the section instead; children get their prompt here; resets `rejectedThisRun`; re-reviews project rules |
| `session_compact` | Re-delivers a mode/rules message a compaction summarized away; steers it when the agent is busy; nothing in prompt placement |
| `input` | A real user message clears `rejectedThisRun` and starts a workflow-command grant |
| `turn_end` | The rulebook (parent only, `outcome` completed): matches the turn's assistant text, keeps an `unless-ran` match quiet when a test passed after the last edit (`extensions/rulebook/evidence.ts`), unless the rule's evidence judge says the last three such tests do not prove the claim or cannot answer (`extensions/rulebook/verdict.ts`, asked only then, each call logged as `pi-keeper-rule-judged`), appends ONE hidden `pi-keeper-rule` correction and one `pi-keeper-rule-fired` card/record per rule fired, and asks for one continuation when the turn had no tool results (bounded by `RULES_PER_RUN_CAP` per prompt, so even a `refire` rule terminates) |
| `tool_result` (rulebook) | Parent only: one `pi-keeper-ran` entry per bash, PowerShell, edit or write call (command capped, `ok`, `edit`; the output's end only for a command a judged rule reads) |
| `agent_settled` (rulebook) | Parent only: one `pi-keeper-rule-outcome` entry per fire of the run; `acted` also counted in `rule-fires.json` |
| `agent_end` | Clears the workflow-command grant; tells the ask server the run ended, so waiting background asks may open |
| `session_start` / `session_tree` | Restore mode and plan file from the branch, reset per-session flags, restore the session's recorded scratch dir (a continuation reuses it; a branch switch keeps the live dir), schedule the scratch sweep (parent only, once per process, on a timer after the restore), sync bridge/relay, (re)start the ask server (parent only) |
| `session_shutdown`, `mcp_servers_change` | Dispose registrations; stop the ask server (denying pending asks); drop cached MCP hints |
| Tool `exit_plan_mode` | Plan approval (`defaultActive: false`; declared in every mode so the tool list never changes, denied by rule outside plan mode) |
| Tool `ask_approval` | Escalates one blocked call in agentic mode (`defaultActive: false`; declared in every mode so the tool list never changes; default and plan deny it, auto answers that it works only in agentic) |
| Command `/blocked`, `agent_settled` | Lists and approves blocked calls; the row at the end of a run (`keeper/blocked-command.ts`) |
| Commands `/mode`, `/plan`, `/permissions`, `/rules`, `/keeper`, `/approvals` | Mode picker, plan file, rule management, the rulebook listing, settings (selector + `<setting> <value>`: on/off, a choice or a duration, persisted to the config file), open the waiting background asks (parent only) |
| Shortcuts Alt+M, Ctrl+Shift+M (`modeShortcuts`, `/keeper`) | Cycle default → auto → agentic → plan |
| Flag `--enable-builtin-tools` | Bring back pi's grep/find/ls |

## State

| State | Lives in | Lifetime / persistence |
|---|---|---|
| Mode, plan file path | closure; session entry `pi-keeper` | Persisted on change, restored per branch; `/new` starts in default |
| Plan file | `~/.pi/agent/plans/<project>-<stamp>.md` | One per session, never deleted |
| Session rules, outside-read flag and dirs, fetch hosts | `grantState`, created per `keeperExtension` call | Reset when a new session starts (`/new`, `/resume`, fork; parent `session_start` only, the child guard is defensive). A child has its own `grantState` and sees the parent's grants only through `sharedRules()`: the UI relay, or the published snapshot for a background child. A background child that outlives a parent `/new` or `/resume` loses them, since the old snapshot is withdrawn; its asks are then denied (`parent-session-ended`) because the mailbox is closed |
| Exact commands approved for the session (`rememberedVerbatim`) | `grantState` | Reset when a new session starts; default mode only; not shared with children |
| `readOnlyTools` | closure, from `<agent dir>/pi-keeper.json` | Re-read on `session_start` |
| Allow-all-edits flag | closure | Reset when a new session starts (`/new`, `/resume`, fork) |
| Workflow-command grant | closure | One run |
| Blocked calls | `blockedState`; session entries `pi-keeper-blocked` (redacted, no input) and `pi-keeper-blocked-row` | Restored per branch; inputs, approvals and counts only in memory |
| Project rules | `<project>/.pi/settings.local.json` | Persistent; allow rules need the trust hash |
| Rulebook rules fired this session | `pi-keeper-rule-fired` session entries, read back on `session_start`/`session_tree` (`firedFromBranch`); the ones still in context (`firedInContext`) also on `session_compact` | In the session file; a resume or a fork cannot re-fire one while its correction is in context |
| `unless-ran` fires of this prompt, fires waiting for an outcome | `rulebookState.runFired`, `rulebookState.pending` | Reset by a user prompt (`runFired`) and at `agent_settled` (`pending`) |
| Rulebook rules (the parsed rules) | `syncRulebook` re-reads both directories per turn and per prompt (`countWork("rulebookSync")`); the parse itself is cached by path, kind and content hash (`parseCached`) | Files are always re-read; only the parse of unchanged content is reused |
| Project rule files the user loaded or ignored this session | `rulebookState` (`reviewKey`, `ignoredKey`, `warnedKey`) | Reset at `session_start` |
| Trust store | `<agent dir>/pi-keeper/trusted-rules.json` | Persistent |
| Scratch dir | `<tmp>/pi-keeper-XXXXXX` (0700) | One per session: recorded in a `pi-keeper-scratch` entry, reused by a continuation of the same session id when it still passes the claim checks (a fork gets a new one); swept (once per process, after startup) when nothing named it for 14 days |
| Session-grant snapshot | `<agent dir>/pi-keeper/session-grants/<sha256(session id)>.json` | Rewritten on every grant change; withdrawn at shutdown or session switch; stale files of dead pids swept at start |
| Ask mailbox | `<agent dir>/pi-keeper/asks/<sha256(session id)>/{requests,replies,cancels}/<uuid>.json` (dirs 0700, files 0600) | A request lives until answered, cancelled, dropped (child gone), or older than `askTtlMs(backgroundAskTimeoutMs)` (timeout + 1 min, at least `ASK_TTL_MS` = 15 min; then swept after a grace); the files are removed by the child in `finally` |
| Ask heartbeat | `<askDir>/alive` | Rewritten every 10 s while the server runs; stale after 15 s; removed at `stop()` |
| Ask server queue, taken map, badge | closure in `ask-server.ts`, `asksState` in `index.ts` (parent only) | Rebuilt at `session_start`; at most `MAX_QUEUE` (100) requests held; the taken map is in memory, so a restarted parent restarts the TTL clock |
| Decision log | session entries `pi-keeper-permission` | In the session file |

## Workflows

> **The mode message, one run.** The system prompt and the tool list never change; what
> varies is appended to the conversation when it changes, so a run either sends nothing
> (`the branch already has this text`) or one hidden message. A rulebook fire adds a
> second kind of hidden message (`pi-keeper-rule`) on the turn it fires — never
> part of the prompt, never part of the mode block.

```mermaid
sequenceDiagram
    participant U as User
    participant P as pi
    participant E as pi-keeper
    participant M as Model
    U->>P: prompt
    P->>E: before_agent_start
    E->>E: sections.pi_keeper = contractSection()
    E->>E: compose mode block and rules line
    alt the branch already carries them
        Note over E: nothing to append
    else new text, or a compaction summarized it away
        E-->>P: message (customType, display false)
    end
    P->>M: unchanged system prompt, unchanged tools, transcript
    Note over E,M: a switch while the agent runs steers the mode block
    Note over E,M: session_compact steers it back when the agent is busy
```

## Model-facing text

Small local models (7-14B) follow short, positive, single-source directions and
lose the thread when a rule is repeated with different wording or contradicted
at the point of use. These are our own rules; other harnesses are comparison
points, not templates. Practices we share with them: a short imperative plan reminder, an approval tool that reads the plan
from a file and says when *not* to use it, an approval result that is one
sentence followed by the plan, and a rejection that says "stop and wait"
(adding the user's words when given).

### Catalogue

| Text | Where | Shown | Job |
|---|---|---|---|
| Contract | `prompts/contract.md` via `contractSection()` | Constant `pi_keeper` section of the system prompt, every mode, every run | The permission layer, where the mode lives and "the newest mode message wins" (`{{placement}}`), one line naming the four modes, the gates that hold in every mode, rejection and privilege handling, the scratch convention, the fresh-shell fact |
| Bash tools line | `BASH_SHELL_FACT` (`prompt-blocks.ts`), appended to `toolSnippets` in `before_agent_start` (`keeper/session-events.ts`) | The `<tools>` section of the system prompt, every mode, parent and child | Every bash call starts in a fresh shell in the working directory; a `cd` does not carry over to the next call |
| Mode prompt | `prompts/<mode>-mode.md`, in the `pi-keeper-mode` message | Conversation, on a switch (or when the prompt file was missing) | Rules and next steps of the mode |
| Plan file line | `planFileLine()` in the mode message (plan only) | Right after the mode prompt | The one statement of the plan path and the write rule, phrased so it does not change when the file appears |
| Search hint | `RTK_SEARCH_HINT` / `BUILTIN_SEARCH_HINT` via `searchHint()`, part of the contract (and of a child's prompt) | Every mode | With rtk installed: use `rtk grep/find/ls`; a curl GET asks until its host is allowed; `rtk grep` drops indentation, so exact edit text comes from `read`. Without rtk: the built-in search tools, else plain `grep`/`find`/`ls` in bash. Chosen once at load (`RTK_INSTALLED`), never per mode |
| Todo path | `TODO_PATH`, part of the contract (and of a child's prompt) | Every mode | Write the steps with `todo`, one in progress at a time; a subagent builds its own list |
| Rules line | `rulesLine()`, last part of the mode message (a child: the `pi-keeper-rules` message) | Conversation, with the whole block when the user's rules change | The user's own rules and this session's grants |
| Git line | `gitLine()` (`context-line.ts`), in the mode message before the rules line; a child: in its `pi-keeper-rules` message | Conversation, with the whole block when the branch or the default branch changes | The session's own branch (a detached HEAD states its short sha) and the repo's default branch when known, read from `.git` files — no `git` call; no dirty flag or status (either would re-send on most turns) |
| Date line | `todayLine()` (`context-line.ts`), with the git line | Conversation, with the whole block when the local date changes | Today's local date and the local timezone name (an IANA zone such as `Europe/Paris`), no time, so it moves at most once a day |
| Closing instruction | `MODE_ANNOUNCEMENTS`, last line of the mode message | On a mode switch | Names the next step ("Continue the task.", "Call `exit_plan_mode`…") |
| Re-entry / left-plan note | `PLAN_REENTRY_NOTE` and the left-plan sentence, in the mode message | Second `/plan` with a plan on disk; leaving plan mode by hand | Read, then update or overwrite; where the plan file is |
| `exit_plan_mode` description and `commands` parameter | `keeper/exit-plan-tool.ts` | In the tool list | When to use it, that it reads the file |
| The answer to a review pi-keeper opened itself | `keeper/plan-fallback.ts` (`pi-keeper-plan-answer`, hidden, starts a run) | On approval or a note | The same text as the `exit_plan_mode` result |
| Approval / feedback / reject / abort / superseded results | `keeper/exit-plan-tool.ts` | Tool result | Tell the model exactly what happens next. A "keep planning" note names both moves — an edit for a change request, a text answer for a question such as "where is the plan?" — and always asks for the tool again, because the review stays open until the user decides |
| Block texts | `keeper/blocked.ts` (`SAFER_ROUTES` and the other texts) | Tool result in agentic mode | The reason, a safer route by matcher, and "don't reach the same effect another way" |
| `ask_approval` description | `keeper/ask-approval-tool.ts` | In the tool list | Last resort, one exact call |
| `/blocked` message | `resumeText` (`keeper/blocked.ts`), hidden, starts a run | After an approval in `/blocked` | Which ids to call `ask_approval` for |
| Deny reasons | `denyReason`, `PRIVILEGE_REASON`, `rejectionReason` | Tool result of a blocked call | Why, and the alternative |
| Child prompts | `prompts/child-*.md` | Subagent system prompt | Permission behavior of a child |
| Rule warning | `prompts/rule-warning.md` via `RULE_WARNING`, filled in by `correctionText()` (`rulebook.ts`) | A hidden `pi-keeper-rule` message, only when a rule fires, once per rule per session | What happened (a rule matched your last message; a warning, not a block), what to do (fix a real violation in your next message, otherwise continue), then the rule's name, description and body |
| Parent lane hint | `parentLaneHint` (`child-lane.ts`), delivered in the parent's mode message only while `subagent` is active | Parent conversation | Agent roles, what a background child can do, and `options.script` for a scripted fan-out (a fenced `js workflow` block is dropped once the reply has made a tool call) |
| Skills catalog | written by pi-subagents from pi's discovery (we do not write it) and by pi's own `formatSkillsForPrompt` for the session | System prompt, parent and child | Which skills exist and the exact file to read; we only *read* it, to learn which skill files are readable (`skillDirsFromPrompt`) |

### Checklist (apply when adding or editing any of the above)

Directions to the model are short, positive and name the next step: models as small as 7B read them.

1. **One home per instruction.** Say it where the model acts on it (tool
   description or result), not in three places with different words.
2. **Say what to do next.** Every deny, rejection and result ends with a verb:
   continue, edit file X then call tool Y, stop and wait.
3. **The path and the tool together.** "Write the plan with `write`/`edit`" and
   the path sit next to each other, up front.
4. **Positive over negative.** At most a few hard NEVERs; the rest is
   phrased as what to do.
5. **No contradiction with the harness.** If a rejection ends the turn
   (`terminate`), the prompt must say "stop and wait", not "keep going".
6. **Same words for the same event** (approved / not approved / mode
   changed). The phrases in `intent.test.ts` are fixed.
7. **Short.** `tests/unit/modes.test.ts` caps the mode prompts, the closing
   instructions and `prompts/contract.md`; do not grow them without removing
   something.
8. **Truthful about the mode.** A child runs the lane its lane line names
   (an auto parent's child runs default rules when `subagentsFollowAuto` is off),
   and the deny text says which lane and, for a background ask, why it got no
   answer.

## How to change X

| Change | Edit | Then |
|---|---|---|
| A read-only command | `READ_ONLY_BASH_COMMANDS` (or per-tool table) in `modes/read-only-commands.ts`; flag rules in `bash/segment.ts` `segmentBlocker` | `bash-*.test.ts` |
| A mode's text or the contract | `prompts/<mode>-mode.md` / `prompts/contract.md`, composed in `prompt-blocks.ts` | `prompt-blocks.test.ts`, `modes.test.ts` (length caps), `mode-prompts.test.ts` (every gate is named); never put mode-specific text in the contract — it is the constant prefix |
| Mode rules | `MODES` in `modes/table.ts` (new matcher: `Matcher` + `matches` in `rules/`) | `rules.test.ts`, `intent.test.ts`; the flowcharts under [Behavior at a glance](#behavior-at-a-glance), which `mode-charts.test.ts` ties to `MODES` and `GLOBAL_RULES` by rule name and layer (re-read the arrows by hand); `npm run check:charts` (in pi-keeper) checks them with Mermaid's own parser |
| A dialog option | `options.ts`, handler in `keeper/ask.ts` `ask()` | `dialogs.test.ts` catalogue, guide.md "The dialogs" |
| Which other-package tools count as read-only | `readOnlyTools` (default list in `config.ts`) | `config.test.ts`, `session-fixes.test.ts` |
| A `/keeper` setting | the `flowSettings()` table in `keeper/flow-settings.ts` (parse/save in `config.ts`) | `config.test.ts`, `subagents.test.ts` |
| What a child may write | matcher `subagentArtifact` (`rules/`, `isSubagentArtifactPath` in `bash/paths.ts`) | `rules.test.ts`, `session-fixes.test.ts` |
| Plan approval wording | `keeper/exit-plan-tool.ts`, `prompts/plan-mode.md` | `flows.test.ts`, `modes.test.ts`, [checklist](#checklist-apply-when-adding-or-editing-any-of-the-above) |
| Plan row rendering | `plan-approval.ts` | `plan-approval.test.ts` |
| Child behavior | `subagents-bridge.ts`, `child-*.md` | `child-relay.test.ts`, `subagents.test.ts` |
| A child's role, skills or thinking | agent files are pi-subagents' own (`~/.pi/agent/npm/node_modules/pi-subagents/agents/*.md`); what we add is settings: `subagents.agentOverrides.<name>` in `~/.pi/agent/settings.json` (for example `inheritSkills: true` for `scout`/`worker`/`reviewer`) plus `/keeper subagent-thinking` | `thinking.test.ts`, `subagent-thinking.test.ts`; check `agentOverrides` first when a role ignores its agent file — an override wins over every definition, package and builtin alike |
| What a read outside the cwd may touch | `PathContext.skillDirs` and `isOutsideCwdRead` in `bash/outside-reads.ts`, `skillDirsFromPrompt` (parses the prompt's `<available_skills>`), `runSystemPrompt` in `index.ts` (captured in `before_agent_start`) | `skill-reads.test.ts`, `read-grants.test.ts` (unit), `read-grants.test.ts` (integration: a skill read without a dialog) |
| Whether an auto parent gets auto children | `subagentsFollowAuto` (`config.ts`), `childModeFor` (`subagents-bridge.ts`), the relay-or-mailbox check in `child-auto.ts` | `subagents-bridge.test.ts`, `subagents.test.ts`, `child-relay.test.ts`, `intent.test.ts` |
| How a background child asks its parent's user | `remote-relay.ts` (`askParent`, `canAskParent`), the `ask()` branch in `keeper/ask.ts`, `ask-mailbox.ts` / `ask-server.ts`, `ask-heartbeat.ts` (the parent's `<askDir>/alive` note: a child asks only while it is fresh) | `remote-relay.test.ts`, `ask-heartbeat.test.ts`, `background-asks.test.ts` |
| Popup policy, badge and `/approvals` | `mayPopUp`, `badgeText`, `openNow` (`ask-server.ts`), `backgroundAskPopup` (`config.ts`), the command in `keeper/mode-commands.ts` | `ask-server.test.ts`, `background-asks.test.ts` |
| Whether a child with no way to ask runs auto instead of default | `backgroundAsks` / `backgroundAutoFallback` (`config.ts`), `relaylessChildMode` (`subagents-bridge.ts`, shared by `child-default.ts`, `child-auto.ts` and the parent's `backgroundChildMode`; read at child launch; the bridge registration is unaffected) | `config.test.ts`, `child-relay.test.ts`, `subagents.test.ts` |
| What a child is told it may do, and what a denial says | `childLaneLine`/`childLaneName`/`parentLaneHint` (`child-lane.ts`), the child branch of `before_agent_start` and `relaylessChildDeny`/`denyReason` (`keeper/denials.ts`) | `child-lane.test.ts`, `child-relay.test.ts`, `subagents.test.ts` |
| A child's thinking level | `subagentThinking` (`config.ts`), `childThinkingLevel`/`maxThinking` (`thinking.ts`), `applyChildThinking` + `currentThinkingLevel` (`keeper/thinking-level.ts`), the level in `UiRelaySessionRules.thinking` (`ui-relay.ts`, published by `session-grants.ts`) | `thinking.test.ts`, `config.test.ts`, `subagent-thinking.test.ts` (integration) |
| Whether exact-command dialogs offer a project rule | `projectExactCommands` (`config.ts`), `exactRuleTokens`/`isRememberableExact` (`bash/prefix-grants.ts`), the option gate in `keeper/ask.ts` `ask()`, the exact-entry check in `parseRule` (`project-rules/parse.ts`) | `bash-*.test.ts`, `project-rules.test.ts`, `dialogs.test.ts`, `intent.test.ts` |
| A rulebook rule's fields (`description`, `condition`) | `splitFrontmatter` / `parseRuleFile` (`rulebook.ts`), the text in `prompts/rule-warning.md` | `rulebook.test.ts`; a new field is one key in the splitter, and the format is documented in guide.md "The rulebook" |
| The token budget of injected text | `prompt-blocks.ts` (`estimateTokens`), `scripts/prompt-weight.ts` (`npm run prompt-weight`), the caps in `tests/unit/prompt-weight.test.ts` | run the script, then pin the new numbers and the file to trim |
| Diagnose a rulebook rule (never fires, fires wrongly, correction cut) | [rulebook.md](rulebook.md) — the debugging tables and the session entries to grep | `npm run rulebook-check`, `npm run rulebook-fires -- --evidence`, `/rules` |
| Diagnose a surprising ask | `python3 scripts/extract_flow.py --latest` | |
| Measure prompt fatigue and plan outcomes over many sessions | `python3 scripts/extract_flow.py --stats ~/.pi/agent/sessions` | |

## Testing

The rules of [ADR 0001](adr/0001-ground-rules.md) have two case tables, and every row cites rule IDs: `tests/fixtures/policy-cases.ts` (behaviour through the real `tool_call` handler: grants, temp entries, dialogs) and `tests/fixtures/policy-engine.ts` (command parsing, judged by `evaluate` with an injected context). A `bug` field records a rule the code does not meet yet; `POLICY_STRICT=1 npm test` shows those red.

`npm test` (`node --test`, TypeScript run directly), `npm run typecheck`. Unit
tests are one file per module. `tests/mocks/pi.ts` is a fake `ExtensionAPI`
that fires events and answers dialogs from a script; integration suites run
user stories (`flows.test.ts`), the dialog catalogue (`dialogs.test.ts`),
child relay and subagents. `intent.test.ts` pins user promises in the user's
words: if it fails, the intent is changing and that is a design decision, not a
test edit. The peer packages (`@earendil-works/*`, `typebox`) come from
the workspace `npm ci`.
