# 0001. Ground rules

- **Status:** accepted, 0.1.0
- **Context:** The rulebook grew inside pi-keeper, a permission extension. It
  decides nothing about permissions, and people may want it without them.

## Mission

pi-rulebook tells the model, once and out of sight, when its finished answer
breaks a rule you wrote. It otherwise stays out of the way.

| Harm | Meaning |
|---|---|
| Nag | A correction for an answer that was fine, or the same correction twice |
| Miss | A rule you wrote stops working and nothing says so |
| Hijack | Text you did not write or review instructs the model |

A change names the harm it guards against. When two conflict: Hijack first, then
Miss, then Nag.

## Rules

| ID | Rule |
|---|---|
| **BASE-1** | A rule corrects. It never blocks a call, never interrupts an answer and never changes what the user sees of it. |
| **BASE-2** | Doubt fires: a command that cannot be read is no evidence, and a judge without a verdict does not silence a rule. |
| **BASE-3** | No failure of a file, the config, the import or the judge stops the engine. It becomes one warning. |
| **BASE-4** | The package works alone. It imports nothing from another extension, and no other extension needs it. |
| **BASE-5** | A `turn_end` result has `continue` only when it is `true`. An explicit `false` would cancel another extension's continuation. |

The other tables: [0002](0002-rules-and-evidence.md) (RB),
[0003](0003-beside-pi-keeper.md) (OWN, CHILD, FILE, LOCK) and
[0004](0004-trust.md) (TRUST).
