# 0005. How rules are made and improve

- **Status:** accepted, 0.1.1
- **Rules:** LEARN
- **Context:** Many agent tools now learn from corrections: they save memories,
  promote rules or let a model rewrite its own instructions. This record says how far
  pi-rulebook goes, so that a new idea is measured against it and not against fashion.

## Decision

The user decides what is a rule. pi-rulebook brings the evidence: what fired, what the
model did next, and what a change would have done on past sessions.

| ID | Rule |
|---|---|
| **LEARN-1** | pi-rulebook never adds, changes or turns off a rule by itself, however often one fires. The model writes a rule file only at the user's request (RB-20, RB-27). The one file it writes unasked is the example, once, switched off. |
| **LEARN-2** | A rule reaches the model only when it matches, at that moment. No rule and no list of rules is put into the prompt. |
| **LEARN-3** | A correction rests on something outside the model's opinion of itself: a pattern the user wrote, a command that ran, a message the user typed. No model is asked whether an answer was good; the judge reads only commands and their output (RB-8). |

## Why

- **Close to the act.** Agents broke a policy they could still see in 33% of runs when it
  stood earlier in the conversation, 38% from an AGENTS file, and 2% when it came right
  before the task ([2612.09551](https://arxiv.org/abs/2612.09551); one main model, tasks
  chosen to provoke it). Context files in general add cost without better results, but do
  help to state unusual practices ([2602.11988](https://arxiv.org/abs/2602.11988)).
- **Outside evidence.** Models struggle to correct their reasoning without external
  feedback, and sometimes get worse ([2310.01798](https://arxiv.org/abs/2310.01798)).
- **The user's words.** Skills that models rewrote round after round without feedback lost
  value, first the knowledge the model did not have itself
  ([2611.25534](https://arxiv.org/abs/2611.25534)).
- **The right target.** In 20,574 real sessions, broken constraints and wrong self-reports
  were a growing share of what users pushed back on, and 91% of the visible fixes needed
  the user ([2605.29442](https://arxiv.org/abs/2605.29442)).

None of these tested a tool like this one. They support the direction, not a number.

## Next, not decided

In this order. Each needs its own rule rows before code, and must keep LEARN-1 to LEARN-3.

1. **Learn from each fire.** The user marks a fire as wrong; a match that returns after its
   correction is counted, also when nothing is sent. Both feed Review the rule….
2. **Find rules in my history.** On request, corrections that the user keeps repeating
   become a few suggested rules, each with what it would have caught. Repeated corrections
   can be turned into checks ([2606.13174](https://arxiv.org/abs/2606.13174)). Their words
   are private: examples are rewritten, not copied.
3. **Rules on file edits.** Likely to fire wrongly more often than rules on commands.

## Alternatives

- **Save or promote rules automatically.** One user gives few signals, and a wrong rule
  interrupts work or blocks a command.
- **Load the learned rules into every prompt.** It costs tokens on every turn, and the
  rule stands far from the act.
- **Ask the model to review each answer,** or watch it with a second model. It costs a call
  per turn, and rests on opinion.
- **Change a command silently** instead of blocking it. The model and the user would not
  know what ran.
