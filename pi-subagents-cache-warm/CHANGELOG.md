# Changelog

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
