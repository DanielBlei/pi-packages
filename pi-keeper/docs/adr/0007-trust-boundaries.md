# 0007. Trust boundaries and threat model

- **Status:** accepted, 0.2.0; amended 0.3.1
- **Rules:** UI-3, UI-4 ([0001](0001-ground-rules.md))

## Who is trusted

Who is trusted, and what each input can do:

- **You** (dialogs, `/permissions`, your hand edits): full authority.
- **The model**: acts within the rules; it can edit files and run commands as
  allowed, except the project rules file, which asks (PROT-1). Its tool input is
  never trusted to be what it looks like (heredocs, wrappers, `$(...)`,
  `xargs`, variable-held `sudo`).
- **A cloned repository**: may ship `.pi/settings.local.json`, prompt
  templates and `.pi` content. It must not be able to pre-approve commands.
- **Another extension**: may rewrite tool input after our decision.
- **A subagent child process**: runs the same code but its registry and UI
  messages are treated as input to be validated by the parent.

## Project rules and the trust gate

pi's own project trust can't protect `.pi/settings.local.json`: projects with
no risky resources are auto-trusted, so a cloned repo could carry `allow`
rules that run silently. Hence the gate (`extensions/project-rules/`,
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
  lists every one of them (*Load them* / *Ignore for this session*), checked at session
  start and before every prompt; its Enter is guarded (UI-5 in
  [0001](0001-ground-rules.md)). Without a UI they are ignored.
- The file is re-checked on every decision, so a mid-run change (by the model
  or anything else) leaves new allow rules inactive until reviewed.
- Our own writes record the new hash only if the content they replace was
  already trusted. Otherwise saving one rule would bless every unreviewed
  rule next to it; instead those stay under review and the new rule applies
  for the session only.
- Writes are atomic (temp file + rename), merge into the existing JSON, and
  never replace a file that cannot be read or isn't valid JSON: only a missing
  file counts as empty. Nothing is written or recorded as trusted, and you are
  told the change was not saved. The file path is added to
  `.git/info/exclude` (worktrees and submodules resolved to the common git
  dir; `.gitignore` untouched) so personal permissions don't leak into
  commits.
- Known limit: editing the file asks first, because `.pi/` is a protected path
  (PROT-1). Once approved, `deny`/`ask` rules can be removed without the trust
  review; added `allow` rules still need it.

Project `allow` rules are held to the same limits as "Yes, and always allow"
(no interpreters, runners, removals, privilege commands) so a hand-edited rule
can't grant what the dialog would never offer. `ask` rules also match inside
`sh -c`, `eval`, `$(...)` and `rtk proxy`, and skip flags between tokens
(`git -C x push` matches `git push *`), because a deny/ask that a wrapper
bypasses is worthless.

## The rulebook: project text that instructs the model

A project rule file (`.pi/rules/*.md`) is the same threat as a project `allow` rule, aimed at the model, so it gets the same review gate: an unreviewed file is not even parsed into a rule. Code: `extensions/rulebook/rulebook.ts`.

A rule's optional evidence judge ([0010](0010-rulebook.md)) sends the matched claim, the command that ran and the end of its output to the provider of the judge's model. That can be a different provider from the session's, so the model is named only in the user's own `pi-keeper.json`, never in a rule file. Command output is untrusted: it can try to steer the judge into answering "yes", which silences the fire. A judge that fails or replies unclearly never silences a rule: the rule fires. A steered "yes" can: that is accepted, because a rule only warns and never blocks.

A rule can have its own judge model, again only in `pi-keeper.json` and keyed by the rule file's path, so a cloned repo's rule never inherits a model chosen for another rule (0010, RB-17). When the user changes a project rule's fields in `/rules`, the new content counts as approved, because the user made the change. A change made any other way, the model's included, needs the review again (RB-19). `/rules` writes only a regular file inside its rules folder, never through a symlinked file or folder, and checks the folders again right before the rename (RB-18).

## Approved means unchanged; the rtk exception

After you approve a bash, PowerShell or file-tool call, its input is locked: a later rewrite by another extension makes the call fail rather than run something you did not see. The one trusted exception is this package's own `rtk rewrite`, because rtk is a semantics-preserving optimizer (`extensions/rtk-rewrite.ts`).

How subagents are trusted and gated is [0009](0009-subagents.md).
