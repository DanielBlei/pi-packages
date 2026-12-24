# 0009. Subagents

- **Status:** accepted, 0.2.0
- **Context:** Subagents do different work: a `scout` reads, a `worker` writes. A
  child has no UI of its own, and its tool input is as untrusted as the parent's.

## Decision

A child's **lane follows the session's mode, not its role**. pi-keeper can't see
what a role will do, and an agent file's tool list is not a promise, so a `scout`
that only reads never meets a prompt, and a `worker` meets one exactly where the
session's mode says writes need one. The columns are the **session's** mode, for
a child whose asks can reach the user.

| ID | Rule | default | auto | plan |
|---|---|---|---|---|
| **SUB-1** | A child reads and searches the project freely | run | run | run |
| **SUB-2** | A child's writes and non-read-only commands: it works in the session's mode | ask | run | no run |
| **SUB-3** | With the `/keeper` setting "subagents follow auto" turned off, an auto session's children work like default | ask | ask | no run |
| **SUB-4** | Secrets, outside reads and writes, and dangerous commands reach the user as for the session's own calls; privilege escalation is denied | per rule | per rule | per rule |
| **SUB-5** | The child's own scratch dir and report folder are writable | run | run | run |
| **SUB-6** | A child never switches modes, and starts with no more than the session has (`background-auto-fallback` is the opt-in exception) | all | all | all |
| **SUB-7** | Session grants apply to children, except exact-command and workflow grants, and an answer given for a child applies to the session | all | all | all |
| **SUB-8** | Launching a subagent runs; the gate commands and output file it leaves behind are judged as the session's own, by agentic mode's checks too when it is on | run | run | run |
| **SUB-9** | A launch in a local directory where the child would be locked (outside the session's project and its worktrees) is refused, with the correction | no run | no run | no run |

In an agentic session children run in the auto lane, whatever SUB-3's setting says,
and what would ask is blocked and listed instead ([0011](0011-agentic-mode.md),
AGENT-9): a default-lane child would have every edit blocked.

A child with no way to ask (`background asks` off, or a session without UI) has
its asks denied.

The child's own lock stays (SUB-9 only says it earlier): a launch with no tool call
behind it needs it. An agent that is not a pi child has no such lock, but is
refused too, since the call doesn't say which it is.

**Limits:** a temp entry a child creates is not known to the session as its own,
so the session asks before deleting it; and see the report-folder gap below.

## Alternatives

- **A lane per role** (read-only `scout`, writing `worker`). Role names are
  whatever agent files say; a read-only role already meets no prompt.
- **Default-lane children in an auto session** (the earlier default). A worker
  then asks for every edit while the session itself does not: prompts that name
  no harm. It stays available as a setting.

## Subagent relay trust model

Children start in the parent's mode, or a stricter one, and never switch modes themselves: the mode is fixed at launch, and only a background child's asks are judged in the stricter of its mode and the session's current one. Auto is granted only where the child's asks can reach a user (the parent's UI relay, or the mailbox for a background child; `child-auto.ts`): auto means "a trusted task someone is watching", and a child whose asks would be silently denied must not run with that little oversight. Agentic is the exception the user picks by hand: nobody has to watch, because the child's asks are blocked with a reason and listed in the session, not lost. A child with no way to ask runs in default unless `background-auto-fallback` is on, because a default-mode child would deny every write and be useless; auto's fixed ask list still fails closed. Background children use the mailbox described in [Background asks](#background-asks).

The relay is trusted only because it is same-process code: the `Symbol.for` registries exist for foreground children in the parent process. A background child is a separate process and cannot reach them, so its input is untrusted. Everything fails closed: no relay or mailbox, a parent without a UI, a malformed registry or a failing relay denies the ask with a reason the agent can report, and the `subagent` tool is denied in every mode when registration failed.

Answers are shared both ways (session rules, edit flag, outside-read flag, granted directories, fetch hosts) because the user approved them for the session, not for one process. A grant answered for a child is held by the session alone, so removing it there removes it for the child. The parent re-validates anything a child sends back, keeps denying dangerous commands and privilege escalation in plan children, and never offers "switch to auto mode" to a child.

Two tool names mean "launch": `subagent` (one child) and `subagent_launch` (one per workflow child, never declared to the model). Both are in `LAUNCH_TOOLS`. Knowing only the first denied every workflow child in plan mode, where the allowlist is deny-by-default. The nested commands and writes inside a `subagent_launch` input are judged as bash and write calls under the same mode, and the strictest answer stands; a command's `env` and a `cwd` outside the project raise the answer to ask in every mode (`launchNestedHazards`). A single-child `subagent` call carries the same `gate`, `acceptance` and `output` fields and is judged the same way (`singleLaunch`); a `schedule.create` of a workflow asks, since its children launch with no call to judge.

Known gap: a child's report file under `subagent-artifacts/outputs/<id>/` may be written in every mode, but nothing checks that the directory is the child's own, since the artifact id is not its run id. One child can overwrite another's report.

## Background asks

A background child is a detached process with no UI. Denying what it cannot decide makes it useless, and auto mode makes it unsupervised. Neither answers the real question, which is what the user says about this call. So the child files the raw tool call and waits, and the parent's user answers in the dialog they already know. Code: `extensions/ask-mailbox.ts`, `ask-server.ts`, `remote-relay.ts`; tests `tests/integration/background-asks.test.ts`.

**The child asks, the parent decides.** A request is untrusted: the child's model may be prompt-injected, and a file in a shared directory is only as honest as whoever can write it. So the parent believes nothing in a request beyond the tool call, its working directory, a display label and a pid — a claimed scratch dir is verified on disk and used to explain an ask, never to decide one. It re-judges the call with its own rules and grants, answers without a dialog when those settle it, and only an `ask` reaches the user. The reply is `allow`, `deny` or `cancelled`, never a grant: if the user picks a remembering option, the parent applies it and the child sees it through the session-grant snapshot. The mode is the stricter of the parent's assignment and the mode the request claims, so a claim of auto under a default parent is clamped and logged.

**The child's scratch dir.** A child names its scratch dir in the request, so an ask's dialog names only the segments that really need the user: those that touch the dir read as they did where the child judged it (SUB-5), not as blockers. The claim reaches the explanation only (`explainScratchDir`, read by the dialog's reasons and nothing else), never a verdict, an offer or the re-judgment after a grant picked in the dialog — the parent cannot tell the child's own dir from a sibling's, and an accepted "own dir" would put removals, `mv` sources and plan-mode writes into every keeper dir of this user — so what the parent allows, denies or asks stays exactly what it was before the field existed. The claim is the child's word, taken only for a real `pi-keeper-*` temp dir of this user directly under a keeper temp base — no symlink, not group- or world-writable, not the analyzer's `pi-keeper-pyan-*`, not the parent's own — and only with a working directory the cwd gate accepts; anything else is dropped and the dialog reads as before. A child sends the field only when the parent's heartbeat names it, so a parent upgraded mid-session never drops requests it cannot read.

**Why a file mailbox.** The channel must work between two unrelated processes that share only a filesystem and a session id. A socket needs an address, a lifecycle and authentication that peer credentials only partly give. pi's RPC channel connects a process to the client hosting it, and a runner is not one of those. `contact_supervisor` carries words to the parent model, not to the user, so its answer would come from the agent. A file under the agent dir reuses the one trust boundary already there and fails by being absent.

**Hardening.** Every read is `lstat` plus `O_NOFOLLOW`, must be a regular file owned by us, and is size-capped and strictly validated; writes go to a random tmp name and are renamed. Each directory on the path is checked for symlinks. Requests are claimed by rename, so exactly one taker wins. Each request carries a nonce the parent echoes, so a reply pre-created blind, or left from an earlier ask, does not match. Caps and a TTL bound a flood or a dead child. The mailbox guards against accidents and blind writers, not against a same-user process that can already write the agent dir.

**Fast deny and popup.** A child whose parent is not listening (no UI, asks off, stopped) would sit out its whole timeout, so the parent keeps a heartbeat file fresh and the child denies at once when it goes stale. One dialog is open at a time, because pi has one editor slot. `always` opens a dialog as soon as none is open; `idle` waits for an idle point, and `ctx.isIdle()` is false for the whole of any tool call, so an orchestrating parent that waits inside `subagent` calls should use `always`, or its children time out unseen. A request too large to write is denied at once (`request-size`), as are pending ones when asks are turned off (`asks-turned-off`).

Known limits: a reply is seen after up to about 0.5 s (both sides poll); a parent blocked for over 15 s looks gone to its children; a grandchild cannot ask and is denied.
