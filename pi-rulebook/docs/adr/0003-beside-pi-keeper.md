# 0003. One engine: pi-keeper, subagents and files

- **Status:** accepted, 0.1.0; amended 0.1.1 (FILE-2)
- **Rules:** OWN, CHILD, FILE, LOCK
- **Context:** pi-keeper 0.3 still has a rulebook of its own. Two active engines
  send two corrections; none sends none. pi can load the two packages in either
  order, and `/reload` can add or remove one.

## Decision

pi-keeper asks who runs the rules, and pi-rulebook answers. The question is one
synchronous event and stores nothing, so there is no state to go stale.

| ID | Rule |
|---|---|
| **OWN-1** | pi-rulebook answers `pi-rulebook.presence.v1` from its factory on: it sets `active` to `true` on the payload when it is responsible for the session. |
| **OWN-2** | It is responsible unless an old pi-keeper is loaded. A subagent child also answers yes, so that pi-keeper does not police it instead. |
| **OWN-3** | An old pi-keeper (0.2.x) is one extension path that owns both `/keeper` and `/rules`, with any `:N` suffix removed. Later versions register `/rules` only after they asked. |
| **OWN-4** | Beside an old pi-keeper, pi-rulebook has no engine, command, template, import or record. It asks once, with a UI, to update pi-keeper. |
| **OWN-5** | `/rules` is registered at `session_start`, and `/new-rule` is offered through `resources_discover`, only when pi-rulebook runs the rules. |
| **OWN-6** | Two copies of pi-rulebook in one session (the user's and the project's) run the rules once: the copy that starts first. The other has no engine and no command, and says once that it is a second copy. |
| **CHILD-1** | A background child: `PI_SUBAGENT_CHILD` is `1`, and `PI_SUBAGENT_RUNNER_PID` is absent or this process. A pi started from a child's shell has another pid and is not a child. |
| **CHILD-2** | A foreground child: print mode, no UI, and a main session registered in this process. Print mode alone is `pi -p`, which is policed. |
| **CHILD-3** | A main session registers itself at `session_start` and leaves at `session_shutdown`, even when OWN-4 keeps it off. A session that a host disposed without that event counts no longer. Two main sessions in one process both keep their rules. |
| **FILE-1** | Config is `<agent dir>/pi-rulebook.json`. State is in `<agent dir>/pi-rulebook/` (0700, files 0600). |
| **FILE-2** | Rules are read from four folders. For one name the first wins, also when it is off or cannot be loaded, and a user's file also when it cannot be read; a project file that is not reviewed, or cannot be read, switches no other rule off. The folders: `<agent dir>/pi-rulebook/rules/`, `<agent dir>/pi-keeper/rules/`, `<project>/.pi/rulebook/`, `<project>/.pi/rules/`. |
| **FILE-3** | New rules go to the pi-rulebook folders. Other packages put every file of `.pi/rules/` into the prompt. `/new-rule` and `/rules` name the agent folder in use, not the default one. |
| **FILE-4** | pi-keeper's config, trust store, statistics and seed marker are never written. A rule file in an old folder changes only when the user edits that rule. |
| **FILE-5** | pi-keeper's judge settings and statistics are copied once, in the first main session that runs the rules. Nothing is overwritten, a broken source is skipped, and the marker is written last. What was skipped is told once, in the first session with a UI. It works on a disk without hard links. |
| **FILE-6** | New session entries are named `pi-rulebook-*`. The entries `pi-keeper-rule*` and `pi-keeper-ran` are still read, so a resumed session does not repeat a correction. |
| **LOCK-1** | Every dialog takes the lock at `Symbol.for("pi.dialog-lock.v1")`, which other extensions can share. It holds `{ tail, queued }` and nothing else. |
| **LOCK-2** | At `session_shutdown` a session ends its own open dialogs, each once, because pi never settles them, and its waiting dialogs give up. Dialogs of another session are not touched. |
| **LOCK-3** | A value of another shape at that key means a private lock. |

## Limits

- An agent that loads pi-rulebook while its parent does not is policed.
- A child of a subagent package with other markers is policed.
- A host that has two print sessions open at once treats the second as a child.
- Statistics that pi-keeper records after the import are not copied.

## Alternatives

- **A flag on `globalThis`.** It survives `/reload`, so an uninstalled package
  would still look active.
- **Reading pi's settings.** A listed package may have failed to load.
- **The `parentSession` of the session header.** `/fork` sets it too.
- **Moving the user's rule files.** Going back to pi-keeper would lose them.
