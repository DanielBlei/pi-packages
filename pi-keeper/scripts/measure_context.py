#!/usr/bin/env python3
"""
Count bash calls that only learn the branch or the date, and the hidden
mode-message deliveries, split parent vs child sessions.

Reads the same session logs as `scripts/extract_flow.py`. A "probe" is a
bash/powershell call whose whole purpose is learning the git branch or today's
date — `git branch --show-current`, `git rev-parse --abbrev-ref HEAD`, `git
symbolic-ref [--short] [HEAD]` or a bare `date` — after stripping one leading
`cd <dir> &&` segment. Both facts travel in the hidden mode message since
extensions/context-line.ts, so probes are calls the message should have saved;
deliveries per session show what that costs (the fingerprint re-sends only when
the branch or the date moves, and once per session right after the upgrade:
entries from before carry no context). Read-only measurement.

Usage:
  python3 scripts/measure_context.py                      # sessions of the last 30 days
  python3 scripts/measure_context.py --since 2026-11-08   # sessions modified since a date
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from extract_flow import SESSIONS_DIR, is_child_session, load_session  # noqa: E402
from measure_cd import lane_child  # noqa: E402

CD_PREFIX = re.compile(r"^\s*cd\s+(?:\"[^\"]*\"|'[^']*'|[^;&|]+?)\s*(?:&&|;)\s*")
GIT_FLAGS = r"(?:-C\s+[^;&|]+\s+)?(?:--no-pager\s+)?"
PROBE = re.compile(
    r"^(?:git\s+" + GIT_FLAGS + r"(?:branch --show-current"
    r"|rev-parse --abbrev-ref HEAD"
    r"|symbolic-ref(?: --short)?(?: HEAD)?)"
    r"|date)$"
)
DEFAULT_WINDOW_DAYS = 30


def is_probe(command: str) -> bool:
    """True when the whole call exists to learn the branch or the date."""
    stripped = CD_PREFIX.sub("", command, count=1).strip()
    return PROBE.match(stripped) is not None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", metavar="YYYY-MM-DD", help="count sessions modified since this date (default: the last 30 days)")
    args = parser.parse_args()

    if args.since is not None:
        cutoff = time.mktime(time.strptime(args.since, "%Y-%m-%d"))
    else:
        cutoff = time.time() - DEFAULT_WINDOW_DAYS * 86_400

    counts = {
        kind: {"sessions": 0, "bash_sessions": 0, "bash": 0, "probe_calls": 0, "mode_deliveries": 0, "rules_deliveries": 0}
        for kind in ("parent", "child")
    }
    delivering_sessions = {"parent": 0, "child": 0}
    # the continued/single split (parents only): a process writes one `phase: "session"` telemetry
    # entry at startup, so the count is the number of processes that opened the session (`pi -c`)
    parents = {"continued": {"sessions": 0, "prompts": 0, "mode_deliveries": 0}, "single": {"sessions": 0, "prompts": 0, "mode_deliveries": 0}}
    examples: dict[str, list[str]] = {"parent": [], "child": []}

    files = [
        path
        for path in glob.glob(os.path.join(SESSIONS_DIR, "**", "*.jsonl"), recursive=True)
        if "/subagent-artifacts/" not in path and os.path.getmtime(path) >= cutoff
    ]
    for path in sorted(files):
        kind = "child" if is_child_session(path) or lane_child(path) else "parent"
        try:
            session = load_session(path)
        except (OSError, json.JSONDecodeError):
            continue
        counts[kind]["sessions"] += 1
        saw_bash = False
        for call in session.calls.values():
            if call.tool not in ("bash", "powershell") or not call.command:
                continue
            if not saw_bash:
                counts[kind]["bash_sessions"] += 1
                saw_bash = True
            counts[kind]["bash"] += 1
            if is_probe(call.command):
                counts[kind]["probe_calls"] += 1
                if len(examples[kind]) < 3:
                    examples[kind].append(call.command[:80])
        deliveries = sum(session.deliveries.values())
        if deliveries > 0:
            delivering_sessions[kind] += 1
            counts[kind]["mode_deliveries"] += session.deliveries.get("pi-keeper-mode", 0)
            counts[kind]["rules_deliveries"] += session.deliveries.get("pi-keeper-rules", 0)
        if kind == "parent":
            processes = sum(1 for event in session.telemetry if event.get("phase") == "session")
            bucket = parents["continued" if processes >= 2 else "single"]
            bucket["sessions"] += 1
            bucket["prompts"] += len(session.user_messages)
            bucket["mode_deliveries"] += session.deliveries.get("pi-keeper-mode", 0)

    report = {}
    for kind in ("parent", "child"):
        c = counts[kind]
        bash_sessions = max(c["bash_sessions"], 1)
        report[kind] = {
            **c,
            "probes_per_100_bash_sessions": round(100 * c["probe_calls"] / bash_sessions, 1),
            "deliveries_per_delivering_session": (
                round((c["mode_deliveries"] + c["rules_deliveries"]) / delivering_sessions[kind], 2) if delivering_sessions[kind] else 0
            ),
        }
    for kind, p in parents.items():
        report[f"parent_{kind}"] = {
            **p,
            "mode_deliveries_per_prompt": round(p["mode_deliveries"] / p["prompts"], 3) if p["prompts"] else 0,
        }

    print(json.dumps(report, indent=2))
    for kind in ("parent", "child"):
        for command in examples[kind]:
            print(f"example probe {kind}: {command}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
