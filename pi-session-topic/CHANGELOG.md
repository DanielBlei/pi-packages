# Changelog

## 0.1.2 - 2026-12-26

- Fix: a name set with `/name` while a title request was running could be
  overwritten, by `/topic` or when a provisional skill title was replaced.
- Fix: a rejected request (a 4xx or an exhausted quota) was retried like a
  network error. It now stops after 2 attempts.
- Fix: the title request no longer sends `temperature`, which some reasoning
  models reject.
- Fix: the automatic title now always comes from the first prompt, also in a
  resumed session or after a failed attempt.
- A bare `/skill:name` start is now named `Run the "name" skill` without a model
  call, and that name is still replaced after a reload.
- Fix: control characters, bidi overrides and `<think>` blocks are removed from
  generated titles.
- A title model that does not resolve now gives a warning in
  `/session-topic model` and a debug line.
- A title request still running when the session ends is aborted.

## 0.1.1 - 2026-12-16

- Fix: a session started by a bare `/skill:name` was titled from the skill's own
  text, or not at all. The expanded skill block is now ignored: a bare skill
  gets a provisional title from its name, the first prompt with the user's own
  words replaces it, and `/topic` skips skill-only messages.

## 0.1.0 - 2026-11-17

First public release.

- Names every pi session with a one-line topic, so `/resume` and `pi -r` show a
  readable title instead of the first prompt.
- `/topic` regenerates the title (also for old sessions) or sets it by hand.
- `/session-topic` shows and changes the settings: on/off, model, title budget
  in terminal cells, debug. `/session-topic reset` writes the defaults.
- Titles are clipped between graphemes, so an emoji or an accented letter is
  never split. A leading label such as `Title:` is removed, but a real word
  such as `Topic-based` is kept.
- Network errors, timeouts, 429 and 5xx stop automatic naming after 5 failures
  per session.
- Settings in `<agent dir>/pi-session-topic.json`, with environment overrides;
  `PI_SESSION_TOPIC_MAX_CELLS` sets the title budget.
