# pi-rulebook

![pi-rulebook: behavior rules for the pi coding agent](https://raw.githubusercontent.com/DanielBlei/pi-packages/main/pi-rulebook/assets/preview.png)

Rules for what [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)'s model says. When a finished answer matches a rule, the model gets one hidden correction and can fix what it said. Nothing is blocked, and a rule that does not match costs no tokens.

**Mission:** tell the model, once and out of sight, when its finished answer breaks a rule you wrote, and otherwise stay out of the way ([why](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/adr/0001-ground-rules.md)).

The exact rules for how it behaves, and the reasons behind them, are in the [decision records](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/adr/README.md).

> A personal project, shared as is. Status 0.x: settings and behavior can change between releases. pi-rulebook corrects what the model says; it does not prevent what the model does.

## Install

```bash
pi install npm:pi-rulebook
```

`pi update --extensions` picks up new releases. From a checkout: `pi -e ./pi-rulebook` for one run, or `pi install "$PWD/pi-rulebook"`.

Then describe your first rule: `/new-rule never say "should work" without running it`. The model writes the file, and pi-rulebook tells you how many of your recent answers it would have matched.

## A rule

```markdown
---
description: Claims that tests pass need a test run.
condition: (?i)\ball tests pass\b
except: (?i)\b(not|never|yet)\b
unless-ran: \b(pytest|npm (run )?test|make (check|test))\b
---
Run the tests and quote the result line, or say plainly that you did not run them.
```

This rule stays quiet when a matching command succeeded after the last edit. Every field is in the [guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md#a-rule-file).

| Rules | Folder |
|---|---|
| Yours | `~/.pi/agent/pi-rulebook/rules/*.md` |
| A project's | `<project>/.pi/rulebook/*.md`, loaded after you review them once |

## Commands

| Command | What it does |
|---|---|
| `/rules` | List the rules; Enter opens one: settings, statistics, a review by the model |
| `/rules <name>` | Open one rule |
| `/new-rule <what must not happen>` | Have the model write a rule; add `project` for this project only |

## Coming from pi-keeper

The rulebook was part of [pi-keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/README.md). Your rule files stay where they are and keep working; statistics and judge settings are copied once, and a project's rules are reviewed once more, with their whole text. With both packages installed, only pi-rulebook runs the rules. That needs pi-keeper 0.3.0 or later: beside an older one pi-rulebook stays off and asks you to update. Details, and how to go back: [Moving from pi-keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md#moving-from-pi-keeper).

pi-keeper is not required. Neither package depends on the other.

## Security and limitations

- A rule corrects; it does not prevent. To decide what may run, use a permission extension such as pi-keeper.
- A regex sees words, not meaning. Expect to tune a rule; `/rules` shows whether it helps.
- A project rule is text that instructs your model, so read it in the review. Nothing in pi-rulebook stops the model from editing the file that holds your approvals; pi-keeper asks before such a write.
- `judge: evidence` sends the claim, the commands and the end of their output to the judge model's provider. It is off by default.
- Subagents are not checked.

Use at your own risk. Provided "AS IS", without warranties; see sections 7 and 8 of the [LICENSE](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/LICENSE).

## Compatibility

The automated checks run on pi 1.8.0, alone and beside pi-keeper 0.3.0 and 0.2.4. No other package is needed.

## More

[Guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/guide.md) (every field, setting and file, and what to do when a rule misbehaves) · [Decisions](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/docs/adr/README.md) (the exact rules, and how to change them) · [Changelog](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/CHANGELOG.md)

## Acknowledgements

The rule file's shape is an idea from [oh-my-pi](https://github.com/can1357/oh-my-pi); no code was taken. Built on [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). Not affiliated with or endorsed by oh-my-pi or the pi project.

## License

Apache-2.0, see [LICENSE](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/LICENSE) and [NOTICE](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/NOTICE).
