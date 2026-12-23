# pi-rulebook

Rules for what [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)'s model says. When a finished answer matches a rule, the model gets one hidden correction and can fix what it said. Nothing is blocked, and a rule that does not match costs no tokens.

```markdown
---
description: Claims that tests pass need a test run.
condition: (?i)\ball tests pass\b
except: (?i)\b(not|never|yet)\b
unless-ran: \b(pytest|npm (run )?test|make (check|test))\b
---
Run the tests and quote the result line, or say plainly that you did not run them.
```

This rule stays quiet when a matching command succeeded after the last edit.

> **Status:** 0.x. Settings and behavior can change between releases.

## Install

```bash
pi install npm:pi-rulebook
```

Then describe your first rule: `/new-rule never say "should work" without running it`. The model writes the file, and pi-rulebook tells you how many of your recent answers it would have matched.

| Command | What it does |
|---|---|
| `/rules` | List the rules; Enter opens one: settings, statistics, a review by the model |
| `/rules <name>` | Open one rule |
| `/new-rule <what must not happen>` | Have the model write a rule; add `project` for this project only |

| Rules | Folder |
|---|---|
| Yours | `~/.pi/agent/pi-rulebook/rules/*.md` |
| A project's | `<project>/.pi/rulebook/*.md`, loaded after you review them once |

## Coming from pi-keeper

The rulebook was part of [pi-keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/README.md). Your rule files stay where they are and keep working; approvals, statistics and judge settings are copied once. With both packages installed, only pi-rulebook runs the rules. That needs pi-keeper 0.3.0 or later: beside an older one pi-rulebook stays off and asks you to update. Details, and how to go back: [Moving from pi-keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md#moving-from-pi-keeper).

pi-keeper is not required. Neither package depends on the other.

## Limits

- A rule corrects; it does not prevent. To decide what may run, use a permission extension such as pi-keeper.
- A regex sees words, not meaning. Expect to tune a rule; `/rules` shows whether it helps.
- A project rule is text that instructs your model, so read it in the review. Nothing in pi-rulebook stops the model from editing the file that holds your approvals; pi-keeper asks before such a write.
- `judge: evidence` sends the claim, the commands and the end of their output to the judge model's provider. It is off by default.
- Subagents are not checked.

## More

[Guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md) (every field, setting and file, and what to do when a rule misbehaves) · [Decisions](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/adr/README.md) (the exact rules, and how to change them) · [Changelog](CHANGELOG.md)

The rule file's shape is an idea from [oh-my-pi](https://github.com/can1357/oh-my-pi); no code was taken. Not affiliated with or endorsed by oh-my-pi or the pi project.

## License

[Apache-2.0](LICENSE), see also [NOTICE](NOTICE).
