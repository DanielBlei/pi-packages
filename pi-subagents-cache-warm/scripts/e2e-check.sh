#!/usr/bin/env bash
# End-to-end check for pi-subagents-cache-warm against a real pi session file.
#
# Scenario (see README "Checking it works"):
#   1. Anthropic model, short cache tier, a small main prompt (~20k tokens),
#      /subagents-cache-warm subagents.
#   2. Ask the main agent to launch an async subagent that runs
#      `sleep 700; echo done`, then end the turn.
#   3. Wait for the subagent's answer and the wake-up turn, then 10 more minutes.
#   4. Run: scripts/e2e-check.sh ~/.pi/agent/sessions/<...>/<session>.jsonl
#
# It asserts, from the usage data alone:
#   - at least one forced warm ("extension override") was recorded;
#   - every forced warm read >= 90% of the previous real prompt from cache;
#   - the first real turn after the warms read >= 90% of its prompt from cache;
#   - no forced warm was recorded after that turn (warming stopped).
# Exit status: 0 when every check passed, 1 when one failed or the file could
# not be read, 2 when jq is missing.
# A control run with `/subagents-cache-warm off` should fail the first assertion and show
# a large cacheWrite on the wake-up turn.
set -euo pipefail

file=${1:?usage: e2e-check.sh <session.jsonl>}
command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }

out=$(jq -s -r '
  def prompt(u): (u.input // 0) + (u.cacheRead // 0) + (u.cacheWrite // 0);
  def ratio(r; p): if p > 0 then r / p else 0 end;

  # Walk the entries in order, remembering the last real prompt size.
  reduce .[] as $e (
    {prompt: 0, warms: [], after: null, late: 0};
    if $e.type == "message" and $e.message.role == "assistant" then
      if (.warms | length) > 0 and .after == null then
        .after = ratio($e.message.usage.cacheRead // 0; prompt($e.message.usage))
      else . end
      | .prompt = prompt($e.message.usage)
    elif $e.type == "usage" and $e.kind == "cache_warm" and $e.note == "extension override" then
      if .after != null then .late += 1
      else .warms += [ {ratio: ratio($e.usage.cacheRead // 0; .prompt), cost: ($e.usage.cost.total // 0)} ]
      end
    else . end
  )
  | . as $r
  | [
      (if ($r.warms | length) > 0 then "ok   forced warms: \($r.warms | length), cost $\($r.warms | map(.cost) | add)"
       else "FAIL no forced warm recorded" end),
      (if ($r.warms | length) > 0 and ($r.warms | all(.ratio >= 0.9)) then "ok   every forced warm read >= 90% from cache"
       else "FAIL a forced warm read < 90% from cache: \($r.warms | map(.ratio))" end),
      (if $r.after != null and $r.after >= 0.9 then "ok   wake-up turn read \($r.after * 100 | floor)% from cache"
       else "FAIL wake-up turn read \(($r.after // 0) * 100 | floor)% from cache" end),
      (if $r.late == 0 then "ok   no forced warms after the wake-up turn"
       else "FAIL \($r.late) forced warm(s) after the wake-up turn" end)
    ]
  | .[]
' "$file") || { echo "FAIL could not read $file as a session file (jq failed)" >&2; exit 1; }

printf '%s\n' "$out"
if grep -q '^FAIL' <<<"$out"; then exit 1; fi
exit 0
