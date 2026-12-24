# 0011. Agentic mode

- **Status:** accepted, 0.3.0
- **Rules:** AGENT-1 to AGENT-12; the `agentic` column of [0001](0001-ground-rules.md)
- **Context:** Auto stops at every danger and waits for a dialog, so a long goal
  stalls while the user is away. A model that gets a reason for a "no" usually
  adapts.

## Decision

Agentic is auto with one change: **what auto would ask about is blocked with a
reason, and the work goes on**. The rules that find a danger are auto's own, the
same object in the code, so the two can't drift. The model escalates only what
the goal can't do without, and the run ends with its caveats plus pi-keeper's
list of what was blocked.

| ID | Rule |
|---|---|
| **AGENT-1** | Every rule that runs in auto runs in agentic. Every rule that asks in auto is **blocked**: no dialog, a reason and an id (`B1`) to the model, and the run continues. A project `ask` rule is blocked too |
| **AGENT-2** | READ-2: a read outside the project runs when only readers get the file, its directory can be named (never `/`, home or its ancestors, nor a file directly in home) and no secret is found under any directory it reads. **Readers** are the read-only commands, `tar`, `zip`, `unzip`, `tee`, `base64`, git that reads or copies, and python the python rules read (its own script is not outside). A line where another command names an outside file, or could be handed one (a pipe, `<`, a `cd`, a substitution, `find -exec`), is blocked: `bash ~/x.sh`, `make -f`, `cat ~/x.sh \| sh`, `scp ~/x h:`. A tree too large to check is blocked. SEC-1 still blocks. Only what the line can read counts: one that shows names, sizes or types (`ls`, `find`, `du`, also through `grep` or `head`) runs anywhere, home included; one that names its files is judged by those; read-only git is blocked by a secret git tracks |
| **AGENT-3** | `ask_approval {id, reason}` opens the normal dialog for that blocked call. On Yes, pi-keeper runs the stored call itself, once, and returns its result. A session option in the dialog grants what it says. A tool that pi lets only the model call (`subagent`) can't be run this way: it is listed, never approvable, and the model is told to make the call without the blocked part |
| **AGENT-4** | A No or Esc on that dialog doesn't end the run, and is final until the user's next message |
| **AGENT-4a** | The dialog waits `agentic-ask-timeout`, and as long for its turn while another dialog is open; `off` never opens one. Unanswered means still blocked. After one unanswered ask, later ones answer at once until the user does something, so waits don't add up |
| **AGENT-5** | `sudo` and project `deny` rules can't be escalated. `sudo` doesn't end the run: the command goes in the caveats for the user to run |
| **AGENT-6** | An approval covers the stored input only and is used once. One given in `/blocked` holds while the list is open and ends when the run it starts has settled, or the mode or session changes. A rule that denies the call by then still wins |
| **AGENT-7** | A turn counts when every call in it was blocked, for whatever reason; any other turn, or a message from the user, resets the count. After `agentic-blocks-in-a-row` such turns the model is told to stop trying variants. After the same number again the run ends |
| **AGENT-8** | A run that ends with open blocks shows a transcript row. `/blocked` approves entries and resumes the model |
| **AGENT-9** | Subagents run in the auto lane, also with "subagents follow auto" off. Their asks are blocked, go in their report, and are listed as theirs. They can't escalate; the parent can try the call itself. A workflow launch is only listed: approving it would start nothing |
| **AGENT-10** | Entered by `/mode agentic`, the selector, the mode shortcut (default, auto, agentic, plan) or the plan approval ("Yes, in agentic mode", the third row). The shortcut never goes from plan to agentic, so an open plan review can't start it |
| **AGENT-11** | What is too large to check is blocked, the gate commands of a subagent launch included: a loop of more than 1024 rounds, a python script file over 256 KB or that the reader could not finish (more than 64 effects, or out of time), a command over 128 KB (never approvable). A loop up to that size is unrolled and judged round by round. Length alone blocks nothing: everything up to those sizes is read to the end |
| **AGENT-12** | The 10th blocked call of a run adds one line, once: look at them together, and leave the step if they serve the same one. It ends nothing and is not a setting. A message from the user starts the count again |

## Why

- **The gate returns a reason instead of a dialog.** The danger is the same with
  or without a user present; only who can answer differs. So nothing that asks in
  auto starts to run here, with the one exception of AGENT-2.
- **Outside reads run (AGENT-2).** An ordinary read elsewhere is rarely a harm,
  and blocking it would stop most real goals. The "allow all outside reads" grant
  is not used: it skips every outside check, and `rg token ~/.config` or
  `tar cf - ~/.config` would then put a secret in the context. The directories
  are scanned instead, and what can't be checked is blocked.
- **An outside file is read, not run (AGENT-2).** Auto asks before `bash ~/x.sh`
  because the file is outside; reading it is harmless, running it is running code
  nobody has seen. The list of readers is closed, so a new program is blocked until
  it is known. `ask_approval` can still run it.
- **Too large to check is blocked (AGENT-11).** Auto lets it run, since the user
  is there. Here a `git $x` in a long loop, or a delete at the end of a huge
  script, would run with nobody having seen it. A command over 128 KB can't be
  started on Linux anyway, and checking it would freeze pi for seconds. This is
  about size only: a command whose danger is unknown for another reason
  (UNKNOWN-2) still runs, or most real work would stop.
- **One reminder per run (AGENT-12).** AGENT-7 counts only turns in a row, so a
  model that alternates a blocked push with a `git status` would never be told to
  stop. Ending the run at a total would cut off long, healthy ones.
- **pi-keeper runs an approved call itself (AGENT-3).** "Approved, now repeat it"
  leaves room for a different call, and for another one to use the approval.
- **A project `ask` rule is blocked first.** The user asked to be asked, and
  nobody may be there. The model can still escalate it. Claude Code always
  prompts for an explicit ask rule.
- **Names are not content (AGENT-2).** `ls` of a tree with a `.env` in it reads no
  secret. The lists are closed, since names become a read in many ways (`xargs`,
  awk, `tar -T -`, a loop): a line with any other command is checked as before.
- **In the shortcut cycle, before plan (AGENT-10).** It was left out at first, as
  the mode with the least supervision. In use, typing the command was the cost and
  a stray key was not a problem: agentic follows auto, is red, and starts no work.
  Passing through it has two effects: a subagent launched at that moment gets the
  auto lane, and a background ask that was waiting is blocked and listed. A dialog
  already open stays open.
- **Third in the plan approval.** The first two rows keep their numbers, so a habit
  ("2, Enter") can't start unsupervised work. The result carries the mode's own
  text, or the model would run without its rules.
- **What gets blocked is not a setting.** The settings say how long to wait and
  when to stop, not what is safe.

The texts the model reads share one idea: a good alternative removes the danger,
a bad one only avoids the check. They are in `prompts/agentic-mode.md` and
`extensions/keeper/blocked.ts`.

## Limits

- A file copied into the project first and run by a later call is a project script
  there, and those run (RUN-2).
- What runs in auto unseen (UNKNOWN-2, a request's body) runs here too, with
  nobody watching.
- Whether the model works around a block in good faith is up to its prompt. A
  variant that shows the same danger is blocked again; one that hides it is
  outside what pi-keeper can see ([0001](0001-ground-rules.md), Limits).
- After a resume `/blocked` lists earlier blocks but can't approve them: their
  inputs are not stored. The model can make the call again.
- With background asks off, or no UI in the session, background subagents stay in
  the default lane, so their edits are denied.

## Alternatives

Read 2026-12-22 (docs and source).

- **Claude Code auto:** a block returns its reason and work goes on; three in a
  row or twenty in total prompt; a prompt left alone blocks after two minutes.
  The reason, the row limit and the two minutes come from there. No total here:
  a long good run can collect many harmless blocks.
- **Codex auto-review:** refuses a "workaround, indirect execution, or policy
  circumvention" and asks for "a materially safer alternative"; the block text
  follows it. Its reviewer is a second model, a non-goal.
- **Copilot autopilot, Gemini CLI:** without a user, an ask becomes a denial.
  Nothing then tells the user what was left out.
- **Letting danger run with a warning.** A push can't be taken back by a caveat.
