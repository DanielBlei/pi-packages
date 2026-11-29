# 0002. Hazard checks read the expanded command; allow rules stay strict

- **Status:** accepted, 0.1.4
- **Context:** The expander (`programOf`) turns variables, loops and inline
  python into the commands that would run. Hazard checks read that text only
  when an allow came through it (`viaP`). Auto has no allow rule for anything
  to come through, so `x=push; git $x` and `d=.git; echo > $d/hooks/x` ran
  unseen: missed Reach and Disarm. In the other direction, `rm -rf cw$n` in a
  loop asked as an unresolved delete although the expansion says exactly what
  it removes: a prompt naming no harm.

## Decision

- Allow rules read the expanded text exactly as before: an allow is granted
  only when every copy is read-only or covered.
- In auto every hazard check reads the expanded text too, with output
  redirects kept. Secret scanners and project denies read it in every mode.
- After a plain shell expansion (variables and loops, no python, no `<`),
  `dangerousBash`, `outsideCwdDestructive` and `secretSearch` judge only the
  expanded text.

## Consequences

- Hazards behind a variable or loop ask in auto; loops over known names inside
  the project or scratch run.
- A shape the expander refuses (a value with a space or a leading `-`,
  `git $x` with `x='push --force'`) is judged as typed, where the variable is
  not a known delete or command. Such hiding is rare in well-meaning work.
- Text the hazard checks read can only add an ask; it never allows.

## Alternatives

- **Keep `viaP` only.** Leaves auto blind to every expansion.
- **Ask for any `$` in a dangerous command's arguments.** Prompts on
  `git commit -m "$msg"` and `oc get pods -n $NS`: prompts naming no harm.
- **Claude Code** matches Bash rules against the command text after splitting
  compound commands and stripping wrappers, and says a rule "isn't a security
  boundary around the program" (verified, code.claude.com/docs/en/permissions).
  It does not expand variables (recall).
