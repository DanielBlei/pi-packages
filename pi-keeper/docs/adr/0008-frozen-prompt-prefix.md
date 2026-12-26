# 0008. Plan mode and the frozen prompt prefix

- **Status:** accepted, 0.2.0. PLAN-1 to PLAN-4 since 0.2.4; PLAN-3 amended 0.3.1.

## Plan mode

Code and flows: `extensions/plan-approval.ts`, `prompts/plan-mode.md`, `tests/integration/flows.test.ts`. The reasons behind the design:

- The plan renders in the transcript, not in a dialog, so it scrolls, is searchable and survives a resume.
- `exit_plan_mode` is an approval tool: the model proposes, the user decides. Its result echoes the approved plan, because compaction can lose the incremental edits that built the file.
- Models sometimes finish a plan, or ask for the go-ahead in text, without calling the tool. pi-keeper then opens the same review itself (PLAN-1 to PLAN-4, `keeper/plan-fallback.ts`). The trigger is the settled run and the plan file, never the wording of the answer: asking for approval can be phrased in any way or not at all. The tool stays, because it answers within the run and carries the commands to pre-approve. Codex CLI has no such tool: its client asks when a turn produced a plan (verified, `tui/src/chatwidget/turn_runtime.rs`).
- Declining ends the turn, so the model cannot re-ask or push ahead; "keep planning" with feedback is the continue path.
- The one plan file is the only project-adjacent file writable without a dialog, since the model ticks off steps there while executing.

Putting the plan to the user, in plan mode only:

| ID | Rule |
|---|---|
| **PLAN-1** | `exit_plan_mode` opens the review. A run that ends without it opens the same review when the run is over (settled, nothing queued, no background subagent running), the plan is complete (an open step and a verification or test heading, outside code fences) and the user has not decided on it (ticked boxes are no change). A plan sent back with a note is undecided until the next answer |
| **PLAN-2** | It does not open by itself after an aborted, failed or cut-off run, after a rejected call, while the prompt editor holds text, without a UI, or in a subagent. One notice says why and names `/plan review` |
| **PLAN-3** | A review pi-keeper opens shows the plan: a transcript row in the TUI, the dialog text elsewhere. It starts on the note field, so a stray Enter approves nothing. The review `exit_plan_mode` opens starts on the first Yes row, where Enter is guarded (UI-5) |
| **PLAN-4** | `/plan review` opens the review for any plan while no run is active |

## Why the prefix is frozen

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

So: freeze `system` and `tools`, and append what varies as messages.
Two exceptions: the setting `modeInstructions: "prompt"` puts the mode text in the system
prompt, and a child whose parent leaves is told so, because a stale lane line would be wrong. That is
also the discipline Anthropic's prompt-caching documentation describes. OpenCode,
for one, injects plan rules as synthetic user messages "near the tail so the
cached prefix stays warm". `prefix.test.ts` is what keeps us
honest about it.

The same rule governs the one change we make to pi's own sections: the bash
line of the `<tools>` section states that every call starts in a fresh shell
in the working directory and a `cd` does not carry over (the models `cd` into
the session cwd on about half of their bash calls; an instruction to stop did
not move the number). It is appended in `before_agent_start` to the per-run
copy of `toolSnippets`, as a constant, so a new session bakes it into its
first system message and only a session resumed from before the change pays
the one-time delta every prompt edit costs. The tools array sent to providers
stays untouched.

A child's scratch path is part of its forced prompt, so a child's dir is never replaced: a vanished one is made again at the same path, and one that fails its checks keeps its name in the prompt and loses its own-dir treatment (`ensureScratch` in `keeper/subject.ts`).

Residual: an MCP server connecting mid-session adds tools, and a tool list we
do not control is a prefix change. Nothing in this package can prevent that.

## Mode awareness

The system prompt is constant (pi's prompt plus `prompts/contract.md`). The mode block and the user's rules travel as a hidden message, appended only when they change, and a mid-run switch steers the new block so a stale "do not retry" belief is superseded at once. Child lanes are the one place the same wording must match the gate: the lane table lives in `extensions/child-lane.ts`, `tests/integration/child-lanes.test.ts` checks the composed prompt against what the gate does to a gated call, and `tests/unit/mode-prompts.test.ts` checks that every allowed tool and rule is named in the mode prompts.
