---
description: Write a rulebook rule from a description of what the model must not say or do
argument-hint: "<what must not happen> [project] [from-last]"
---
Create a pi-rulebook rule for this: $@

A rule is one Markdown file. It fires when the model's finished answer matches its regex, and the body is the correction the model then receives.

Where to save it:
- Default: `~/.pi/agent/pi-rulebook/rules/<short-kebab-name>.md` (all projects).
- If my request says "project": `<project root>/.pi/rulebook/<short-kebab-name>.md` instead (pi-rulebook asks me to review it once).

Format (the file name, without `.md`, is the rule name):

```markdown
---
description: One line on what must not happen. Shown by /rules and on the card.
intent: What the rule is for, in plain English, with its exceptions.
condition: (?i)\bshould work\b
except: (?i)\b(not|never)\b
fires: It should work now.
fires: This should work fine.
quiet: It should not work without the flag.
quiet: Run it to see whether it works.
---
Do not say the change "should work". Run it and quote the result, or say plainly
that you did not run it.
```

How to write it well:
1. Write `intent` first: what the rule is for and when it does not apply ("a small change needs no proof").
2. `condition` is one JavaScript regex, matched against the end of the answer's text blocks (not thinking, not tool arguments). A leading `(?i)` makes it case-insensitive. Use `\b` at both ends. Aim at the claim, not the topic.
3. Put negations and other exceptions in `except`, a regex tested only on the sentence that matched, instead of lookbehinds in `condition`. Write contractions as `\w+n['’]t` (can't, won't, isn't): `\bn't\b` never matches.
4. If a command proves the claim (a test run proves "tests pass"), add `unless-ran:` with a regex for that command, matched from the start of the command: the rule then stays quiet when it succeeded after the last edit. Say in the body to run it on its own: a pipe or a trailing `; echo $?` hides its exit code, and it does not count.
5. Add at least two `fires:` lines (sentences that must fire) and two `quiet:` lines (sentences that must not). pi-rulebook checks them every time it loads the rule and skips a rule that breaks them.
6. If my request says "from-last", take the sentence from your previous answer that this rule is about and make it the first `fires:` line, word for word.
7. The body says what to do instead, in one or two short sentences. A forgiving body ("if you did run it, quote the line") is better than a stern one.
8. Leave out `judge:`, `refire:` and `enabled:` unless I ask for them (`judge: evidence` has a model check that the command that ran really proves the claim; `refire: true` fires on every match instead of once).
9. When you save the file, pi-rulebook checks it against recent answers and tells you how many it fires on, quoting a few. Show me that result. If it fires on answers it should not, tighten `condition` or add an `except` and save again.

Then write the file, tell me its full path, and say that `/rules` lists it. Do not edit other files.
