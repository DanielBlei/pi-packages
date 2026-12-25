---
# every field 0.1.0 knew
description: Claims that tests or checks pass need the command and its output.
intent: Do not claim tests pass unless the command and its output are shown.
condition: (?i)\b(all|every|full|whole)\b[^.\n]{0,40}\b(tests?|suite|checks?)\b[^.\n]{0,30}\b(pass\w*|green)\b
except: (?i)\b(not|never|yet|\w+n['’]t)\b
unless-ran: \b(pytest|npm (run )?test|make (check|test))\b
judge: evidence
refire: false
enabled: true
on: answer
fires: All 26 tests pass.
quiet: Not all tests pass yet.
---
Run the command that proves the claim and quote its result line.
