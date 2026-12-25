# Changelog

## 0.1.2 - 2026-12-25

### Fixed

- A long response no longer triggers a false "warming stopped" and "cache warmer
  went silent" warning; pi#10956 and its fixes are named only when the context
  holds a custom message, compaction or branch summary.
- A subagent that starts after pi already decided not to warm is no longer
  reported as a silent warmer.
- A broken settings file is warned about at session start and is no longer
  overwritten: saving is refused until it is fixed or deleted. The defaults
  apply meanwhile, as before.

### Documentation

- pi-keeper and pi-rulebook can trigger pi#10956 without pi-subagents.

## 0.1.1 - 2026-12-01

### Added

- Detects pi 1.7.0's silently dead cache warmer (earendil-works/pi#10956): any
  extension that handles `turn_end` — pi-subagents always does — makes pi
  rebuild custom messages in the context after every turn, and its warmer stops
  before ever asking for a decision. From the first subagent wake-up on, idle
  warming cannot work on pi 1.7.0 whatever this extension answers. 0.1.1
  diagnoses that; it cannot restore warming.
- An `at risk` status note from the run end on, one warning when pi's warmer
  stays silent through the time its first refresh was due (custom messages
  named, pi#10956 cited), and a one-line cause after pi's own
  "Cache miss after …" notice. Every detector first checks that pi would warm
  at this cache lifetime (with `PI_CACHE_RETENTION=long`, pi by design never
  warms idle waits) and that a turn_end-handling extension is present. A warming
  decision arriving while the risk is armed proves pi's warmer alive and
  silences the diagnostics for the session — so a pi update that fixes #10956
  turns them off by itself.
- The `/subagents-cache-warm` status gains a `cache` row: tier, lifetime and
  expiry countdown from the last cache touch on the branch (survives a resume;
  `cold: model changed` when the last request used another model).
- The `cap` row notes how many forced warms the cache lifetime allows, and
  warns when the cap ends before pi's first refresh.

### Changed

- The status no longer shows `forcing no` while idle (the live row is renamed
  `warming now`), and the `file` row appears only when the settings file exists.
- The `pi warming` row notes `at risk` / `likely at risk` / `silent since` /
  `not needed` states.
- Models pi cannot replay safely (thinking on, `anthropic-messages`, no adaptive
  thinking) now show as `not warmable by pi` instead of being warmed blind.

### Compatibility note

The delay formula, the 30-minute idle limit and the miss detection mirror
pi-ai 1.7.0 internals. A pi release that changes them can make these
diagnostics stale; the decision-based self-correction keeps them from lying
about a healthy warmer.

## 0.1.0 - 2026-11-28

First release.

### Added

- Keeps the main agent's prompt cache warm while async pi-subagents run, by
  answering pi's `cache_warming_decision` with "warm". Sends no requests of
  its own: every warm is pi's built-in replay of the last request.
- Detects running subagents from pi-subagents' bus events and its `status`
  RPC; failed, stopped, paused and timed-out runs count as finished.
- `/subagents-cache-warm-config`: a settings panel for mode, time cap, notices and
  smart saving.
- `/subagents-cache-warm` shows the status in theme colours;
  `/subagents-cache-warm [subagents|on|off] [cap <1-30>|cap max] [notices all|summary|off]`
  changes settings. Default `subagents`, cap 30 minutes from the last real
  request: the most pi allows, since it stops idle warming after 30 minutes.
- Notices (`all`, `summary` or `off`): "Cache warmed ...", "Cache kept warm ...
  avoided ≈ $... miss" at the wake-up turn, and "Cache warming stopped ...";
  a status line while forcing. Warnings that need action always show.
- A forced warm that does not read from cache marks the model unconfirmed and
  stops forcing for the session.
- Smart saving (`smart on|off`, on by default): warns and stops warming until
  the next real turn once the warms would cost as much as a cache miss.
- Models without a pi cache lifetime (OpenAI, most gateways) get the exact
  `models.json` `modelOverrides` / `PI_CACHE_RETENTION` fix instead of blind calls.

### Changed

- The two 30-minute constants live in one place: `policy.ts` owns the limit and
  `config.ts` derives the cap from it.
