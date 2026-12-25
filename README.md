![pi-packages: small extensions for the pi coding agent](assets/banner.png)

# pi-packages

Small extensions for [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), the terminal coding agent, that I use day to day. Each package installs on its own.

> **Status:** 0.x. Used daily, but settings and behavior can change between releases.

| Package | What it does | Install |
|---|---|---|
| [pi-keeper](pi-keeper) | Permission modes (`default`, `auto`, `agentic`, `plan`) and per-project allow, ask and deny rules that decide every tool call (the main package) | `pi install npm:pi-keeper` |
| [pi-rulebook](pi-rulebook) | Rules for what the model says and runs: a match gets one hidden correction, or blocks a command until you ask; standalone, was part of pi-keeper | `pi install npm:pi-rulebook` |
| [pi-subagents-cache-warm](pi-subagents-cache-warm) | Keeps the prompt cache warm while async pi-subagents run, by steering pi's built-in warmer; a companion to pi-subagents | `pi install npm:pi-subagents-cache-warm` |
| [pi-session-topic](pi-session-topic) | One-line session titles, so `/resume` shows a topic; standalone | `pi install npm:pi-session-topic` |
| [pi-shell-highlight](pi-shell-highlight) | Shell command highlighting for permission dialogs; pi-keeper uses it when loaded | `pi install npm:pi-shell-highlight` |

**New in pi-keeper 0.3.0: [agentic mode](pi-keeper/README.md#agentic-mode).** Leave a goal running: a call pi-keeper recognises as dangerous is blocked and the model is told why, so it can find a safer route. What stays blocked is listed for you at the end. It guards against accidents and is not a sandbox: run unattended work in a container or a VM.

From a checkout: `pi install /path/to/pi-packages/<package>`.

## Risk

Pi extensions run code on your machine. Read the source before you install. These are personal tools, provided "AS IS" (Apache-2.0). pi-keeper is a guard, not a sandbox: see its [security and limitations](pi-keeper/README.md#security-and-limitations).

## Contributing

Issues and patches for the packages above are welcome; this repo only holds my own packages. For anything beyond a small fix, open an issue first so we can agree the approach before you spend an evening on it. Replies are best effort. To report a vulnerability, see [SECURITY.md](SECURITY.md).

```bash
make install   # dev dependencies only (npm ci), not a pi install
make check     # typecheck, lint, format, tests and package contents
```

## Acknowledgements

Credits are in [pi-keeper's README](pi-keeper/README.md#acknowledgements).

## License

[Apache-2.0](LICENSE), see also [NOTICE](NOTICE).
