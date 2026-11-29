# pi-keeper: design

Why the permission model and plan flow look the way they do. Reading order:
[guide.md](guide.md) (what the user sees; [../README.md](../README.md) is the short version) → [architecture.md](architecture.md)
(modules, flows, state, model-facing text, how to change things) → this file
(the reasoning and the threat model). This file does not repeat command lists,
flag tables or dialog labels: those live in code and tests, and each section
says where. When a list and this text disagree, the code wins.

**Non-goals:** containing a hostile model (use a container or VM), judging
whether an action matches the request (there is no classifier), and managing
credentials.

## 1. Mission and principles

**Mission.** pi-keeper keeps a well-meaning agent inside what you handed it.
It asks before the agent loses, leaks, reaches or disarms something you did
not hand over, and otherwise stays out of the way. It is an accident guard,
not a sandbox. Decision record: [ADR 0001](adr/0001-mission.md).

**Handed over:** the project (the working directory; for running commands,
also the git repository it is in), the session scratch dir and trusted
`/tmp/pi-keeper-*` dirs, in auto the temp entries the session creates, the
session plan file, subagent report dirs, and what a grant names.

**The four harms.** Every harm ask names one:

| Harm | What it means | Examples |
|---|---|---|
| **Lose** | delete, move or overwrite something not handed over | `rm -rf ~/x`, `mv ../other /tmp`, `git reset --hard`, `docker volume rm` |
| **Leak** | a secret enters the model's context or leaves the machine | `cat .env`, `printenv`, `gh auth token`, `curl -F f=@.env` |
| **Reach** | change or run things beyond the task: other directories, remote or shared systems | `cd ../other && make`, `git push`, `kubectl apply`, `sudo` |
| **Disarm** | change what governs later behaviour | `.git/hooks`, `.pi/`, shell rc files, `git config core.hooksPath` |

**Decision test.**

1. No harm applies: auto runs the call. Default still asks for edits and
   commands no rule covers, because approving each change is what default is;
   plan stays read-only.
2. A harm clearly applies: ask (deny where no answer can be right:
   privilege escalation everywhere, dangerous commands in plan).
3. Can't tell: in auto, a delete or command whose target or text is
   unresolved asks (`rm $X`, `eval "$x"`, `os.remove(name)`), and a write
   whose target is unresolved runs (`tee $OUT`): writes are the common case,
   and asking for them would defeat auto. Default asks, plan blocks.
4. A grant covers only what its label says. A read grant reads; running
   needs its own grant.
5. A prompt that names no harm is a bug, like a missed harm.

What the checks read is the command as it will run: its text, what variables
and loops expand to, and the visible effects of inline python. Code in files
(scripts, Makefiles, package scripts) is not read; that is the accident-guard
limit, and scanning the scripts the agent writes is planned for 0.1.5.

- **Accident guard, not a sandbox.** It does not contain a hostile model:
  it can't see through `make deploy`, scripts or aliases, and in auto mode
  the model can edit the project rules file with a command. Use a container
  or VM when that matters. Other agent harnesses say the same about
  rule-based asks.
- **Allow rules fail closed.** The read-only classifier, remembered rules,
  grants and the expander allow only what they can read with certainty;
  anything unparsed or unresolved is not read-only and not covered. Hazard
  checks follow the decision test instead: when they can't tell, deletes and
  commands ask and writes run (auto).
- **Strictest wins.** Several things can apply to one call; the harshest
  decision stands, so adding an allow can never loosen a safety check.
- **Ask costs less than a mistake, but prompts are a budget.** Common choices
  are one Enter away, rare ones sit behind *More…*, and remembered rules turn
  repeated asks into silence, within limits that keep them sound.
- **Directions to the model are short, positive and name the next step.**
  Everything we send the model (mode prompts, tool descriptions and results,
  deny reasons) is read by models as small as 7B. Each instruction lives in one
  place, the place where the model acts on it, and never contradicts what the
  harness does (a rejection that ends the turn is described as "stop and
  wait"). The catalogue and checklist are in
  [architecture.md](architecture.md#model-facing-text).

## 2. Rule evaluation

Each mode (`MODES` in `extensions/modes.ts`) is a **fallback action** plus a
list of **rules**. Every rule that matches a tool call contributes its
action; `evaluate` in `extensions/rules.ts` takes the strictest:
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
- **auto:** allow by default plus a fixed ask list (section 9). No rule is
  needed to run things.
- **plan:** deny by default plus an allowlist: reads, read-only bash, the plan
  file and scratch dir, read-only MCP tools. Non-read-only bash asks (planning
  sometimes needs a test run); dangerous bash is denied, not asked, because it
  is never context-gathering and a dialog would invite the model to run it.

The charts under "Behavior at a glance" draw all three.

### Behavior at a glance

The charts show what the rule tables in `modes.ts` do. They are drawn as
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
`modes.ts` fails the test until the chart is updated. The test checks names and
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
    c_l -- yes --> c_allowed(["ALLOW: a note may explain why it ran<br/>bash: rtk rewrite if installed, then the input is locked"])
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
        d_deny_exit["Ending plan mode while not planning<br/>tool: exit_plan_mode"]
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

**auto** (fallback: allow): nearly everything runs; a fixed list asks.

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
(`NEVER_READ_ONLY_TOOLS` in `rules.ts`) excludes `bash`, `powershell`, `edit`,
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
`NEVER_LISTED_TOOLS` in `rules.ts` ignores them anyway. Plan mode used to deny these and tell the model to "add it to the
plan", which small models read as a bug, and default mode asked for every
`lsp_diagnostics` after an edit. The file is global only (a project file could
let a cloned repo grant itself tools), names are exact and `NEVER_READ_ONLY_TOOLS`
still wins. A tool nobody listed is denied in plan with wording that says it
is unavailable, not that it belongs in the plan.

## 3. Read safety

Secret files ask in every mode, even where a rule or auto mode would allow the call, because approving a read once does not undo the exfiltration. Recursive searches over a tree that holds a secret, and uploads of a secret file, ask even when a rule covers the command. A secret file that git tracks is repository content and does not ask in searches. Outside-the-project reads can be granted per directory, never for `/` or a home ancestor, since one answer there would cover nearly everything. Code: `extensions/utils.ts` (`isSecretFile`, `readGrantDir`); tests `tests/unit/read-grants.test.ts`.

## 4. Trust boundaries and threat model

Who is trusted, and what each input can do:

- **You** (dialogs, `/permissions`, your hand edits): full authority.
- **The model**: acts within the rules; it can edit files and run commands as
  allowed, including (in auto mode) the project rules file. Its tool input is
  never trusted to be what it looks like (heredocs, wrappers, `$(...)`,
  `xargs`, variable-held `sudo`).
- **A cloned repository**: may ship `.pi/settings.local.json`, prompt
  templates and `.pi` content. It must not be able to pre-approve commands.
- **Another extension**: may rewrite tool input after our decision.
- **A subagent child process**: runs the same code but its registry and UI
  messages are treated as input to be validated by the parent.

### Project rules and the trust gate

pi's own project trust can't protect `.pi/settings.local.json`: projects with
no risky resources are auto-trusted, so a cloned repo could carry `allow`
rules that run silently. Hence the gate (`extensions/project-rules.ts`,
`loadProjectRules`, `recordTrust`, `fileSignature`):

- `<agent dir>/pi-keeper/trusted-rules.json` maps the file's absolute
  path to the sha256 of its content, recorded when this package writes the
  file and when you approve a review. The same store holds the project's
  rulebook files (below): one path-to-hash map for every file that can change
  what the model is told or allowed to do.
- `deny` and `ask` rules load regardless: they only tighten, so a malicious
  file can't gain anything from them. A file that exists but cannot be read or
  is not valid JSON fails closed: the `projectAsk` matcher makes every shell
  command ask, in every mode, until the file is fixed, so a broken file never
  silently drops your rules.
- `allow` rules load only when the hash matches; otherwise a review dialog
  lists them (*Load them* / *Ignore for this session*), checked at session
  start and before every prompt. Without a UI they are ignored.
- The file is re-checked on every decision, so a mid-run change (by the model
  or anything else) leaves new allow rules inactive until reviewed.
- Our own writes record the new hash only if the content they replace was
  already trusted. Otherwise saving one rule would bless every unreviewed
  rule next to it; instead those stay under review and the new rule applies
  for the session only.
- Writes are atomic (temp file + rename), merge into the existing JSON, and
  never overwrite a file that isn't valid JSON. The file path is added to
  `.git/info/exclude` (worktrees and submodules resolved to the common git
  dir; `.gitignore` untouched) so personal permissions don't leak into
  commits.
- Known limit: in auto mode the model can *remove* `deny`/`ask` rules by
  editing the file with a command; that loosening needs no review. Added
  `allow` rules do.

Project `allow` rules are held to the same limits as "Yes, and always allow"
(no interpreters, runners, removals, privilege commands) so a hand-edited rule
can't grant what the dialog would never offer. `ask` rules also match inside
`sh -c`, `eval`, `$(...)` and `rtk proxy`, and skip flags between tokens
(`git -C x push` matches `git push *`), because a deny/ask that a wrapper
bypasses is worthless.

### The rulebook: project text that instructs the model

A project rule file (`.pi/rules/*.md`) is the same threat as a project `allow` rule, aimed at the model, so it gets the same review gate: an unreviewed file is not even parsed into a rule. Code: `extensions/rulebook.ts`.

### Approved means unchanged; the rtk exception

After you approve a bash, PowerShell or file-tool call, its input is locked: a later rewrite by another extension makes the call fail rather than run something you did not see. The one trusted exception is this package's own `rtk rewrite`, because rtk is a semantics-preserving optimizer (`extensions/rtk-rewrite.ts`).

### Subagent relay trust model

Children follow the parent's mode but never exceed it, and never switch modes themselves. Auto is granted only where the child's asks can reach a user (the parent's UI relay, or the mailbox for a background child; `child-auto.ts`): auto means "a trusted task someone is watching", and a child whose asks would be silently denied must not run with that little oversight. A child with no way to ask runs in default unless `background-auto-fallback` is on, because a default-mode child would deny every write and be useless; auto's fixed ask list still fails closed. Background children use the mailbox described in [Background asks](#background-asks).

The relay is trusted only because it is same-process code: the `Symbol.for` registries exist for foreground children in the parent process. A background child is a separate process and cannot reach them, so its input is untrusted. Everything fails closed: no relay or mailbox, a parent without a UI, a malformed registry or a failing relay denies the ask with a reason the agent can report, and the `subagent` tool is denied in every mode when registration failed.

Answers are shared both ways (session rules, edit flag, outside-read flag, granted directories, fetch hosts) because the user approved them for the session, not for one process. The parent re-validates anything a child sends back, keeps denying dangerous commands and privilege escalation in plan children, and never offers "switch to auto mode" to a child.

Two tool names mean "launch": `subagent` (one child) and `subagent_launch` (one per workflow child, never declared to the model). Both are in `LAUNCH_TOOLS`. Knowing only the first denied every workflow child in plan mode, where the allowlist is deny-by-default. The nested commands and writes inside a `subagent_launch` input are judged as bash and write calls under the same mode, and the strictest answer stands; a command's `env` and a `cwd` outside the project raise the answer to ask in every mode (`launchNestedHazards`). A single-child `subagent` call carries the same `gate`, `acceptance` and `output` fields and is judged the same way (`singleLaunch`); a `schedule.create` of a workflow asks, since its children launch with no call to judge.

Known gap: a child's report file under `subagent-artifacts/outputs/<id>/` may be written in every mode, but nothing checks that the directory is the child's own, since the artifact id is not its run id. One child can overwrite another's report.

### Background asks

A background child is a detached process with no UI. Denying what it cannot decide makes it useless, and auto mode makes it unsupervised. Neither answers the real question, which is what the user says about this call. So the child files the raw tool call and waits, and the parent's user answers in the dialog they already know. Code: `extensions/ask-mailbox.ts`, `ask-server.ts`, `remote-relay.ts`; tests `tests/integration/background-asks.test.ts`.

**The child asks, the parent decides.** A request is untrusted: the child's model may be prompt-injected, and a file in a shared directory is only as honest as whoever can write it. So the parent believes nothing in a request beyond the tool call, its working directory, a display label and a pid. It re-judges the call with its own rules and grants, answers without a dialog when those settle it, and only an `ask` reaches the user. The reply is `allow`, `deny` or `cancelled`, never a grant: if the user picks a remembering option, the parent applies it and the child sees it through the session-grant snapshot. The mode is the stricter of the parent's assignment and the mode the request claims, so a claim of auto under a default parent is clamped and logged.

**Why a file mailbox.** The channel must work between two unrelated processes that share only a filesystem and a session id. A socket needs an address, a lifecycle and authentication that peer credentials only partly give. pi's RPC channel connects a process to the client hosting it, and a runner is not one of those. `contact_supervisor` carries words to the parent model, not to the user, so its answer would come from the agent. A file under the agent dir reuses the one trust boundary already there and fails by being absent.

**Hardening.** Every read is `lstat` plus `O_NOFOLLOW`, must be a regular file owned by us, and is size-capped and strictly validated; writes go to a random tmp name and are renamed. Each directory on the path is checked for symlinks. Requests are claimed by rename, so exactly one taker wins. Each request carries a nonce the parent echoes, so a reply pre-created blind, or left from an earlier ask, does not match. Caps and a TTL bound a flood or a dead child. The mailbox guards against accidents and blind writers, not against a same-user process that can already write the agent dir.

**Fast deny and popup.** A child whose parent is not listening (no UI, asks off, stopped) would sit out its whole timeout, so the parent keeps a heartbeat file fresh and the child denies at once when it goes stale. One dialog is open at a time, because pi has one editor slot. `always` opens a dialog as soon as none is open; `idle` waits for an idle point, and `ctx.isIdle()` is false for the whole of any tool call, so an orchestrating parent that waits inside `subagent` calls should use `always`, or its children time out unseen. A request too large to write is denied at once (`request-size`), as are pending ones when asks are turned off (`asks-turned-off`).

Known limits: a reply is seen after up to about 0.5 s (both sides poll); a parent blocked for over 15 s looks gone to its children; a grandchild cannot ask and is denied.

## 5. Read-only classification

A mistake here is a silent action, so the classifier is an allowlist that fails closed: every segment of a compound command must pass, and an unknown flag or an unparsed script is not read-only. Allowing a command means allowing a shape of it (`sort` yes, `sort -o` no). Redirects to files, heredocs and substitution are rejected wholesale by the classifier itself; checksum tools are on the list except with `-c`/`--check`. `xargs` never makes an argument-sensitive tool read-only, because the words it appends are not the ones checked. Code: `isReadOnlyCommand` in `extensions/utils.ts`, tables in `extensions/modes.ts`; cases in `tests/unit/utils.test.ts`.

The classifier judges the text as written. A step before it, `programOf` in `extensions/program.ts`, expands a small provable subset of shell into the copies that would run. Each copy is judged by the same rules, the command runs when every copy is read-only or covered, and a prefix grant covers every copy. Allow rules read the expanded text strictly; hazard checks read it more widely ([ADR 0002](adr/0002-hazards-read-the-expanded-command.md)):

- In default and plan, a scanner or deny matcher reads the expanded text when an allow came through it (`viaP` in `rules.ts`). The secret scanners (`SECRET_SCANNERS`) and project denies read it whenever there is one, so `x=.en; cat "${x}v"` asks in every mode.
- In auto, which has no allow rule for an expansion to come through, every hazard check reads it (`everywhere` on the seam), with output redirects kept (`hazard: true`), so `x=push; git $x` and `d=.git; echo > $d/x` ask.
- After a plain shell expansion (variables and loops only: no python, no `<`), `dangerousBash`, `outsideCwdDestructive` and `secretSearch` judge only the expanded text (`JUDGED_EXPANDED`), which says exactly what runs: `rm -rf cw$n` in a loop runs inside the scratch dir instead of asking as an unresolved delete.
- In auto, the visible effects of inline python are hazard lines too (section 9).

Cases: `tests/unit/program.test.ts`, `tests/unit/holes.test.ts`.

- **Expanded:** a `for` over at most 16 literal words (`MAX_LOOP_WORDS`, at most 64 unrolled bodies), literal assignments to a lowercase or single-capital name (brackets only inside quotes), `cmd < file` as `cat file | cmd`, and an unquoted heredoc into the scratch dir whose body has no `$`, backtick or backslash (treated as quoted; `cat >> f <<EOF` as `>`).
- **Glob loops** ask once per session (grant `loopGlobs`, offered by `offerLoopGlobs` in `index.ts` only when a dry run with the grant would allow). Hard limits that always ask: a match starting with `-` (unless the glob starts with `./` or contains `/`), an unquoted name with a space, a write or `cd` earlier, a glob in the scratch dir, a body that is not read-only, more than 64 matches (`MAX_GLOB_WORDS`), or none.
- **Inline python** (`python3 -c '...'` or `"..."` when bash passes it on unchanged, `python3 - <<'EOF'`, `cat <<'EOF' | python3 [-]`; `python`, `python3.N` or an absolute path also work, with flags `-uBIEsSq`) is parsed by Python's own `ast` in an isolated interpreter, never run (`extensions/python.ts`). Only allow-listed imports, calls and methods pass. Literal-path reads, non-recursive listings and scratch-dir writes become `cat`/`ls`/`touch` of the same paths, and a recursive name listing (`rglob`, `glob('**/…')`, `os.walk`) becomes `find <root>`: nothing it yields can be folded to a literal, so it never reaches a call that takes a path, and a pattern with a directory part is refused because it could step through a symlink, so the existing read, secret and scratch rules judge them. A `for` over a literal list of names (at most 16, 64 combinations) or over `glob.glob`/`iglob`, `os.listdir`, `Path.glob` or `Path.iterdir` binds the loop variable once per value or, for a listing, to "a match"; the reads become `cat` of the pattern, and the secret, outside-read and symlink checks judge what the pattern matches at check time (dotfile patterns of `listdir`/`iterdir` are expanded against the files present). A write path built from a match asks. `while` asks once per session (grant `pythonWhile`, `offerPythonWhile`). The first-line tail is limited to `2>&1`, `2>/dev/null`, then `|`, `&&`, `||`, `;` and plain words (no quote, backslash, `#`, `$`, backtick or `<`), so bash cannot move the body or bind a redirect to python. Everything else (unknown import, computed path, recursion that reads, `python3 x.py`, `-m`, a double-quoted `-c` that bash would rewrite, any other producer piped into python, an unquoted or `<<-` delimiter, a here-string, python after `cd`, a coding declaration or BOM (python decodes file bytes by the cookie, the shell and `-c` do not, so a utf-7 cookie could hide `os.system`), an interpreter inside the run or scratch dir or a pi-keeper temp dir, in a `shims` directory or on a relative `PATH` entry, a `python` that is not Python 3, a `PYTHON*` variable, a shadowing `json.py` in the project dir, no `python3` on PATH) is not expanded and asks.
- **Asks on purpose:** `while`/`if`/`case`/functions (control flow is not followed), `$( )` and backticks (output can become options or commands), `cd` out of the working directory, a binding after `&&`/`||` (it may be unset), backslashes or non-ASCII text in an expanded command, and other heredocs.
- **Where the grants go:** `loopGlobs` and `pythonWhile` are session grants, shared with subagents through the relay and snapshot (`index.ts`, `session-grants.ts`).
- **Loop body rules:** shell keywords are never a prefix, so a `for` that still asks offers its body's command (`patternLadder` over the expanded text, `index.ts`), covering each copy; a loop that cannot be expanded gets the exact-command options.

## 6. Dangerous commands and denied privilege escalation

The category list is `DANGEROUS_COMMANDS` in `extensions/modes.ts`, detected by `isDangerousCommand` in `extensions/utils.ts`. Dangerous commands ask in default and auto but are never remembered: a "don't ask again" on `git push` would turn a one-time decision into a standing one. They are denied in plan, because a plan is research and a dangerous step is never context-gathering. Privilege escalation is denied in every mode, auto included, because the model cannot type a password; you run it yourself. Protected paths (`PROTECTED_DIRS`, `PROTECTED_FILES` in `modes.ts`) ask in auto and default, since editing shell rc files or `.git/` changes how later commands behave.

## 7. Remembered commands

A stored prefix names a command, not a flag set, and the question is when it may silently cover a later command. Prefix matching on flags is unsound (`tsc --noEmit *` would cover `--outDir x`), so only the exact choice names flags. Interpreters, runners and removals are never remembered as prefixes, since a prefix over `python` or `rm` grants arbitrary code; an exact rule can name one, token for token. Shell keywords (`for`, `do`, `if`, ...) are never a remembered root, so a loop is remembered as its exact text: for the session, or as `BashExact(...)` in the project file. Project rules are default-mode only, because planning should not inherit standing write permissions. Code: `patternLadder` and `isCoveredByPrefixes` in `extensions/utils.ts`; tests `tests/unit/utils.test.ts`.

## 8. Scratch dir

Plan mode can write only the plan file, which leaves no room for notes or repros, so each session gets a scratch dir (`createScratchDir` and `isInsideScratch` in `extensions/utils.ts`). Writes there are allowed in every mode, and deleting inside it is free while the dir itself stays dangerous: the files are the session's own, and a dialog per `rm` would be noise. It is never deleted, because its files may be wanted.

Outside plan mode every trusted `/tmp/pi-keeper-*` dir is writable the same way (`isSharedScratchPath`, `Scratch` in `utils.ts`), so a subagent can write where its parent or a sibling pointed it, and the parent can judge a background child's write without knowing the child's own dir. A bare string in `Scratch` still means the session's own dir only; that is what removals, `mv` sources and destructive commands use. Trust is checked on disk: own uid, no group or world write, no symlink or hard link on the way, no protected name below the dir, and no sharing at all for a session whose cwd is under one. The shared form counts only for creating commands (`SHARED_WRITERS`), because a denylist of removing commands misses `rsync --delete`, `ln -f` and the like; `cd` counts only the own dir. A copy into an existing directory is judged on each landing path (`landings`), not on the directory. Because agents write there unasked, nothing under such a dir is run or imported by the python analyzer. A path is never judged by its text alone when that differs from where the kernel goes: a `..` that cancels a symlink, a dangling link, and a write through a link made earlier in the same command are not scratch. Calls that run in parallel are checked before any of them runs, so a link made by one call is invisible to another; only an OS sandbox would close that. The analysis assumes bash: a `shellPath` such as zsh reads some of these differently.

## 9. Auto mode

Auto is "allow everything, except a fixed ask list": the `ask` rules of `MODES.auto` in `extensions/modes.ts`, each a harm from section 1. Nothing judges the action with a second model, so a match asks at once instead of denying and continuing, and the list is an accident guard, not a classifier. Inside the project it is deliberately permissive (`rm -rf src` runs), because the project is under version control. Outside it, deletes and commands with unresolvable targets still ask. For unattended runs use a container or VM.

- **Where auto writes without asking** ([ADR 0003](adr/0003-where-auto-may-write.md)): the project, scratch and trusted pi-keeper temp dirs, a new entry in the OS temp dir and then what the session created there (`isAutoWritable`, `tempEntries`), and from bash the plan file and subagent report dirs. Existing temp entries, reserved names (`jiti`, `node-compile-cache`, `pi-*`, `claude-*`), links and every delete still ask. Only auto has this: `evaluate` sets `tempEntries` when the fallback is allow.
- **Running elsewhere** ([ADR 0004](adr/0004-running-elsewhere-needs-its-own-grant.md)): a command that is not read-only, run in a directory outside the project (`cd ../x && make`, `git -C`, `make -C`, `npm --prefix`), asks (`outsideCwdRun`) and offers a run grant for that directory. A read grant never covers it. The cwd's own git repository counts as the project here.
- **Inline python** ([ADR 0005](adr/0005-inline-python-by-visible-effects.md)): `python-hazard.ts` parses the script with python's `ast` (never runs it) and turns its visible effects into shell lines (`rm -r -- 'p'`, `touch -- 'p'`, `cat -- 'p'`, `env`, the text of `os.system`) that only the hazard checks read. An unresolved delete or command becomes one on `"$PK_UNRESOLVED"` and asks; an unresolved write path is left out. Script files (`python3 x.py`) are not read until 0.1.5.

## 10. Plan mode

Code and flows: `extensions/plan-approval.ts`, `prompts/plan-mode.md`, `tests/integration/flows.test.ts`. The reasons behind the design:

- The plan renders in the transcript, not in a dialog, so it scrolls, is searchable and survives a resume.
- `exit_plan_mode` is an approval tool: the model proposes, the user decides. Its result echoes the approved plan, because compaction can lose the incremental edits that built the file.
- Declining ends the turn, so the model cannot re-ask or push ahead; "keep planning" with feedback is the continue path.
- The one plan file is the only project-adjacent file writable without a dialog, since the model ticks off steps there while executing.

### Why the prefix is frozen

pi renders the system prompt from named sections and appends a system-message
delta whenever a section differs (`diffSystemPromptSections`). On a custom
`anthropic-messages` provider, `supportsMidConvoSystemMessages` defaults to
false, so that delta is folded into the **leading** system prompt: a prefix
change, not an append.

A prefix change has a price on any model. Anthropic documents that a change
to `tools` or `system` invalidates the prompt cache from that level on, and
that signed thinking blocks must be passed back unmodified, with a stable
prefix.

Observed on one machine's setup: behind a custom `anthropic-messages` provider, a changed prefix made
Claude fatal. Extended-thinking blocks are signed and bound to the request
prefix (the top-level `system`, the `tools` set and every message before the
block), and a request whose prefix no longer matched was rejected with a 400
unless the provider may drop the block
(`thinking.block_binding.prefix_mismatch_behavior`, which needs the
`thinking-binding-controls` beta). The block stays in the history, so every
later request failed the same way and the session was unusable; on a gateway
that rejects the beta there is no `models.json` setting that helps. Every
other model pays a cache flush for the same change.

So: freeze `system` and `tools`, and append what varies as messages. That is
also the discipline Anthropic's prompt-caching documentation describes. OpenCode,
for one, injects plan rules as synthetic user messages "near the tail so the
cached prefix stays warm". `prefix.test.ts` is what keeps us
honest about it.

Residual: an MCP server connecting mid-session adds tools, and a tool list we
do not control is a prefix change. Nothing in this package can prevent that.

### Mode awareness

The system prompt is constant (pi's prompt plus `prompts/contract.md`). The mode block and the user's rules travel as a hidden message, appended only when they change, and a mid-run switch steers the new block so a stale "do not retry" belief is superseded at once. Child lanes are the one place the same wording must match the gate: the lane table lives in `extensions/child-lane.ts`, `tests/integration/child-lanes.test.ts` checks the composed prompt against what the gate does to a gated call, and `tests/unit/mode-prompts.test.ts` checks that every allowed tool and rule is named in the mode prompts.

## 11. Dialog behavior worth knowing

"Why it asks" is built from the same blockers that make a command not read-only (from the expanded program when there is one, or the reason the expansion was refused), so the explanation and the decision cannot drift. *No* ends the turn and queued parallel calls are rejected until the next input; *No, and tell pi* returns your text as the reason so the model keeps working. Code: `extensions/preview.ts` (sanitised, bounded previews), `extensions/attention.ts`.

## 12. Persistence and telemetry

Session rules are never persisted; project rules are, in the project file. Every decision and dialog answer is logged to the session as a `pi-keeper-permission` entry and never sent to the model, which is how a surprising ask or silent allow gets diagnosed after the fact (`extensions/telemetry.ts`; `scripts/extract_flow.py` rebuilds a flow from a session file).

## 13. Cost and performance

Two paths run constantly: a decision on every tool call, and a poll of the empty ask mailbox. `extensions/perf.ts` counts their work, and `tests/unit/perf.test.ts` holds call-count budgets, so a loaded machine cannot fail them. Left alone on purpose: a backoff on the mailbox poll (it would stretch a new child's first ask from about 0.6 s to 1.6 s) and `fs.watch` (it differs per platform).

## 14. Testing intent

`tests/integration/intent.test.ts` is the one suite that does not pin code: one `describe` per promise in the user's words, asserting only what the user sees. If one of those fails, the intent is changing and needs a decision, not a test edit.
