# 0003. Where auto may write without asking

- **Status:** accepted, 0.1.4
- **Context:** Auto asked for every write outside the project, including
  `mkdir /tmp/out`, the plan file from bash and subagent reports: prompts naming
  no harm. Temp is shared, though: other sessions' dirs, `jiti` (pi's compiled
  extensions, so a write there changes pi-keeper itself) and links into home.

## Decision

In auto only, a write runs without asking when it lands in:

- the project, the scratch dir or a trusted `/tmp/pi-keeper-*` dir (as before);
- an entry of the OS temp dir that does not exist yet, and afterwards one the
  session created (remembered as `tempEntries` once the call is allowed; still
  owned by you, not a link, the target inside it);
- the session plan file and subagent report dirs, from bash too.

Still asks: existing temp entries, `jiti`, `node-compile-cache`, `pi-*`,
`claude-*`, secret names, anything through a link, and every delete or move
there. No allowance when the temp dir holds the project, home or pi's dir.
Default and plan are unchanged.

## Consequences

- Build output, logs and repro dirs in `/tmp` stop asking in auto.
- Cleaning up a temp entry the session made still asks. The temp allowance is
  keyed by top-level name, and a delete is the harm that can't be undone; the
  scratch dir is where deletes are free.
- Subagents share the parent's `tempEntries`.

## Alternatives

- **All of temp writable.** Lets the agent change `jiti` or another session's
  dir: Disarm and Lose.
- **Keep asking.** Prompts that name no harm.
- **Codex CLI** `workspace-write` lets commands write the workspace and the temp
  dir by default (recall: `/tmp` and `$TMPDIR` writable unless excluded; the
  current docs only confirm `writable_roots`). **Claude Code** auto-approves its
  own plan and memory files and limits file tools to the working directories
  plus `additionalDirectories` (verified).
