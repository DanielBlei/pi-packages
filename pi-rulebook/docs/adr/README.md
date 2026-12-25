# pi-rulebook decisions

These records are the standard for how pi-rulebook behaves. The rule tables say
what happens; the text around them says why. Where code and a rule disagree, that
is a bug.

| ADR | Holds |
|---|---|
| [0001](0001-ground-rules.md) | Mission, harms, the rules everything else follows |
| [0002](0002-rules-and-evidence.md) | The rule format, evidence, the judge, outcomes, `/rules` |
| [0003](0003-beside-pi-keeper.md) | pi-keeper, subagents, files and the import, the dialog lock |
| [0004](0004-trust.md) | Project rules and the review |
| [0005](0005-how-rules-improve.md) | Who makes and changes rules, what a correction rests on, what comes next |

**Changing behaviour**, in this order:

1. Edit a rule table, or add a rule with the next free number. Never reuse a number.
2. Add a test that cites the rule ID, one for what must fire and one for what must stay quiet.
3. Change the code.
4. Update the README or the guide when a user can see the change.

A decision that needs its own reasons gets a new record: `NNNN-short-name.md`,
with status, context, decision, limits and alternatives. A replaced record stays,
with the status `superseded by NNNN`.

`tests/unit/adr-lint.test.ts` fails when an ID is used twice, when a test cites an
unknown ID, when a rule has no test, and when a record is missing from the table above.
