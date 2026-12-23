# pi-keeper decisions

These records are the standard for how pi-keeper behaves. The rule tables in
[0001](0001-ground-rules.md), for subagents [0009](0009-subagents.md), for the rulebook [0010](0010-rulebook.md) and for agentic mode [0011](0011-agentic-mode.md) say what happens; the others say why. How the code
does it is in [architecture.md](../architecture.md); what a user sees is in
[guide.md](../guide.md). Where code and a rule disagree, that is a bug, tracked
as `bug` rows in `tests/fixtures/policy-*.ts`.

| ADR | Holds |
|---|---|
| [0001](0001-ground-rules.md) | Mission, principle, the rule table, limits |
| [0002](0002-reading-and-secrets.md) | Reading and secrets |
| [0003](0003-writing.md) | Writing: project, repo, temp, protected paths |
| [0004](0004-grants-and-running-elsewhere.md) | Grants, remembered commands, running elsewhere |
| [0005](0005-dangerous-actions.md) | Dangerous actions, cluster, network |
| [0006](0006-unknown-and-inline-code.md) | Unknown commands, expansion and inline code |
| [0007](0007-trust-boundaries.md) | Trust boundaries: project rules and the rulebook |
| [0008](0008-frozen-prompt-prefix.md) | Plan mode and the frozen prompt prefix |
| [0009](0009-subagents.md) | Subagents: lanes, their rule table, relay and background asks |
| [0010](0010-rulebook.md) | The rulebook (moved to pi-rulebook, frozen here): except, unless-ran, outcomes, intent, the judge, and changing rules in `/rules` |
| [0011](0011-agentic-mode.md) | Agentic mode: what auto asks about is blocked, escalated or listed |

**Changing behaviour:** edit a rule table, add a case that must ask and a case
that must still run to `tests/fixtures/policy-cases.ts`, and update the guide.
