# 0001. Mission: keep the agent inside what you handed it

- **Status:** accepted, 0.1.4
- **Context:** Rules were added one hole at a time, and each new case was argued
  as "allow this or not" with no principle to settle it. Two failure modes cost
  the same: a missed harm, and a prompt in auto that protects nothing. pi-keeper
  can't judge whether an action matches the request (there is no classifier),
  so "what you didn't ask for" has to be read from places and effects.

## Decision

pi-keeper keeps a well-meaning agent inside what you handed it. It asks before
the agent loses, leaks, reaches or disarms something you did not hand over,
and otherwise stays out of the way. It is an accident guard, not a sandbox.

- **Handed over:** the project (the working directory; for running, also its
  git repository), the session scratch dir and trusted pi-keeper temp dirs, in
  auto the temp entries the session creates, the plan file, subagent report
  dirs, and what a grant names.
- **Harms:** Lose (delete, move or overwrite what was not handed over), Leak (a
  secret into the model's context or off the machine), Reach (change or run
  things beyond the task, remote and shared systems included), Disarm (change
  what governs later behaviour: hooks, `.pi/`, shell rc files, tool config).
- **Decision test:** no harm, run (default still asks for edits and uncovered
  commands, plan stays read-only); a clear harm, ask or deny; can't tell, an
  unresolved delete or command asks in auto, an unresolved write runs, default
  asks, plan blocks. A grant covers only what its label says. A prompt naming
  no harm is a bug, like a missed harm.
- **Fail closed** applies to allow rules (classifier, remembered rules, grants,
  expansion), not to the hazard checks, which follow the test above.

Full text: [design.md section 1](../design.md#1-mission-and-principles).

## Consequences

- A new rule, prompt or grant names its harm, or it does not ship.
- Inside the project auto runs deletes and overwrites; outside it, anything that
  may lose, leak, reach or disarm asks.
- Code in files (scripts, Makefiles, package scripts) is not read. Scripts the
  agent writes and runs are planned for 0.1.5 ([ADR 0005](0005-inline-python-by-visible-effects.md)).
- Default mode's "approve each change" contract stays; the harm test adds asks
  there, never removes them.

## Alternatives

- **"Stop what you didn't ask for and can't undo"** (the first draft). Rejected
  as the test: pi-keeper can't see the request, and a leak is not about undo.
  The handed-over places are the readable stand-in for "asked".
- **A classifier that compares the action with the request.** Claude Code's auto
  mode does this: "a background classifier checks that they align with your
  request" (verified, code.claude.com/docs/en/permissions). Out of scope here:
  a second model per call, and a non-goal in design.md.
- **An OS sandbox.** Codex CLI's `workspace-write` confines writes to the
  workspace and extra `writable_roots` (verified, Codex sandboxing docs); that
  network is off by default and `.git` stays read-only there is recalled, not
  verified. pi has no sandbox to build on; pi-keeper says to use a container.
- **Pattern rules only.** OpenCode's permissions are allow/ask/deny rules per
  action and pattern, last match wins, default allow, with `.env` reads asking
  and `external_directory` allowed unless you add a rule (verified,
  opencode.ai/docs/permissions). No notion of harm decides what the defaults
  cover.
