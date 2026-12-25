# pi-keeper

![pi-keeper: permission modes for the pi coding agent](https://raw.githubusercontent.com/DanielBlei/pi-packages/main/pi-keeper/assets/preview.png)

Permission modes for [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), the terminal coding agent: `default`, `auto`, `agentic` and `plan`, with per-project allow, ask and deny rules and a plan → execute handoff. Each mode decides which tool calls run, which ask you, and which are blocked.

**Mission:** keep a well-meaning agent inside what you handed it: ask before it loses, leaks, reaches or disarms something you did not hand over, and otherwise stay out of the way ([why](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/0001-ground-rules.md)).

The exact rules for every mode and for subagents, and the reasons behind them, are in the [decision records](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/README.md).

> A personal project, shared as is. Status 0.x: settings and behavior can change between releases. pi-keeper reduces accidental damage by asking before risky actions. It is not a sandbox or a security boundary. Run untrusted work in a container or a VM.

## Install

```bash
pi install npm:pi-keeper
```

A new session starts in `default`; Alt+M or `/mode` switches. `pi update --extensions` picks up new releases. From a checkout, see [Working from a checkout](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/development.md#working-from-a-checkout).

## Modes

Four modes, from the most supervised to the least:

- **`plan`**: the agent researches and writes a plan. Nothing in the project is edited until you approve it.
- **`default`**: you check the work as it happens. Edits and commands that are not read-only ask first.
- **`auto`**: the agent works on its own and stops to ask only when it sees a danger. For a trusted task you are watching.
- **`agentic`**: `auto` for a goal you leave running, best in a container or a VM. A call it recognises as dangerous is blocked instead of waiting for you, and the model is told why, so it can look for a safer route rather than force the same one.

| Mode | Runs without asking | Asks | Blocked |
|---|---|---|---|
| `plan` (green) | reads, read-only bash, the plan file, the scratch dir | other bash | edits, other tools, dangerous commands, `sudo` & co |
| `default` (blue) | reads, searches, read-only bash (loops and inline python included), anything your rules cover, read-only tools | edits, other bash, other tools | `sudo` & co |
| `auto` (yellow) | almost everything, including deletes inside the project (its git repository) and temp the session created | dangerous commands, protected paths, writes, deletes and runs elsewhere, secrets, the first outside read | `sudo` & co |
| `agentic` (red) | what `auto` runs, and ordinary outside reads (not outside scripts) | nothing by itself; the model may escalate one blocked call | what `auto` asks about, with a reason, and what is too large to check; `/blocked` lists and approves it ([compared to auto](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#agentic-mode)) |

Outside plan mode, agents can also write to private `/tmp/pi-keeper-*` dirs without asking ([temp dirs](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#pi-keeper-temp-dirs)).

In plan mode the agent writes a plan file and calls `exit_plan_mode`; you then pick `auto`, `default` with approval for each edit, or `agentic`. The [guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#modes-at-a-glance) has the full action-by-action matrix.

### Agentic mode

When the goal can't be met without a blocked call, the model can ask you for that one call. The dialog waits two minutes; without an answer the call stays blocked and the work goes on. The run ends with a list of what stayed blocked, and `/blocked` lets you approve entries and have the model finish. `sudo`, your project's `deny` rules, a subagent launch and calls a subagent made can't be approved this way. Use `/blocked` before you leave agentic mode.

It is an accident guard, not a sandbox ([limits](#security-and-limitations)). Details: [guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#agentic-mode), [ADR 0011](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/0011-agentic-mode.md).

## Commands

| Command | What it does |
|---|---|
| **Alt+M**, **Ctrl+Shift+M** | Cycle `default → auto → agentic → plan` (Ctrl+Shift+M needs the kitty keyboard protocol); other keys in `/keeper` → Mode shortcut |
| `/mode [name]` | Pick a mode, or switch to one directly |
| `/plan [prompt\|open\|review]` | Start plan mode, open the plan, or review it |
| `/blocked` | List what agentic mode blocked, approve entries and let the model go on |
| `/permissions` | List every rule with its source; remove the ones you pick |
| `/approvals` | Open the permission asks that background subagents are waiting on |
| `/rules`, `/new-rule` | The rulebook: rules that fire when the model slips. Deprecated here, moved to [pi-rulebook](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/README.md); 0.4.0 removes it here |
| `/keeper [setting value]` | Settings panel, or set one directly |

Dialogs offer *Yes* once, *Don't ask again this session*, or *Always allow … in this project*, for commands as well as MCP and other tools. Project rules are saved to `.pi/settings.local.json` (allow rules count in default mode, `Read(<dir>/**)` rules in every mode). Session answers reach every subagent, except approvals of one exact command. `ask` and `deny` rules apply in every mode; `allow` rules load after you review the file once. Details: [Managing rules](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#managing-rules), [The dialogs](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#the-dialogs), [/keeper](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#keeper).

## Optional companions

| Package | What it adds |
|---|---|
| [pi-subagents](https://www.npmjs.com/package/pi-subagents) | children run in your mode, and background asks reach your dialog ([Subagents](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#subagents-pi-subagents)) |
| [pi-shell-highlight](https://www.npmjs.com/package/pi-shell-highlight) | colored command names and heredocs in the permission dialog |
| [pi-rulebook](https://github.com/DanielBlei/pi-packages/blob/main/pi-rulebook/README.md) | rules for what the model says; replaces the rulebook built into pi-keeper |

Without them pi-keeper works standalone.

## Security and limitations

pi-keeper decides from the command text and tool arguments. A shell is too flexible for that to be complete, so it does not guarantee a harmful command is caught.

- No mode is bulletproof; `auto` and `agentic` let the most through, and `agentic` does it with nobody watching. Prefer `plan` or `default` and add the narrowest rule that works.
- Read each dialog before you approve it, and review changes before you commit, push or deploy.
- For untrusted code or unattended runs, isolate with a container, a VM or a separate user without your credentials.

Use at your own risk. Provided "AS IS", without warranties; see sections 7 and 8 of the [LICENSE](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/LICENSE). Full text: [guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#security-and-limitations).

## Compatibility

Tested with pi 1.5.2, pi-subagents 0.89.0 and pi-cc-extensions 1.0.20; the automated checks run on pi 1.8.0. pi-cc-extensions can hide the plan row: list `exit_plan_mode` under `excludeRenderers` in its settings, or pi-keeper asks once per session. More in the [guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md#compatibility).

pi's idle cache warmer stops without saying so while pi-keeper runs with its default settings ([pi#10956](https://github.com/earendil-works/pi/issues/10956)). The [ways around it](https://github.com/DanielBlei/pi-packages/tree/main/pi-subagents-cache-warm#when-pis-warmer-stops-silently) are in pi-subagents-cache-warm's README.

## More

[Guide](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/guide.md) (every mode, dialog, rule and setting) · [Decisions](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/adr/README.md) (the rules, why, and the threat model) · [Architecture](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/architecture.md) · [Changelog](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/CHANGELOG.md) · [Development](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/docs/development.md)

## Acknowledgements

Rule spellings such as `Bash(git add:*)` and `WebFetch(domain:<host>)` are read for compatibility with the settings format [Claude Code](https://claude.com/claude-code) documents. The modes, the plan flow and everything else are written from scratch; nothing here comes from Claude Code's code or prompts. The command arity table in `extensions/modes/command-names.ts` is adapted from [OpenCode](https://github.com/anomalyco/opencode) (MIT, see [NOTICE](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/NOTICE)). The rulebook's file shape is an idea from [oh-my-pi](https://github.com/can1357/oh-my-pi); no code was taken. Built on [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). Not affiliated with or endorsed by Anthropic, OpenCode, oh-my-pi or the pi project; their names are used only to say what this works with or credits.

## License

Apache-2.0, see [LICENSE](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/LICENSE) and [NOTICE](https://github.com/DanielBlei/pi-packages/blob/main/pi-keeper/NOTICE).
