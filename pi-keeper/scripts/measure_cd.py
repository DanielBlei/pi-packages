#!/usr/bin/env python3
"""
Count bash calls that open with `cd`, split parent vs child sessions.

Reads the same session logs as `scripts/extract_flow.py` and counts the
bash/powershell calls whose first command segment is a `cd`. Each target is
bucketed: the session's working directory itself, a subdirectory of it, a
pi-keeper scratch dir, or anything else. Sessions split into parent and child
units: a file nested under a run-* directory is a child, and so is a top-level
file whose system prompt carries a lane line. Read-only measurement.

Usage:
  python3 scripts/measure_cd.py                      # sessions of the last 30 days
  python3 scripts/measure_cd.py --since 2026-11-08   # sessions modified since a date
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

CD = re.compile(r"^\s*cd\s+(?:--\s+)?(\"[^\"]*\"|'[^']*'|[^;&|()\s]+)")
SCRATCH = re.compile(r"^/tmp/pi-keeper-[^/]+")
DEFAULT_WINDOW_DAYS = 30


def cd_target(command: str) -> str | None:
    """The target of a leading `cd`, or None when the call does not open with one."""
    match = CD.match(command)
    if not match:
        return None
    return match.group(1).strip("\"'")


def lane_child(path: str) -> bool:
    """A top-level file whose system prompt carries a lane line: a pi-subagents
    child sharing the parent's process writes no run-* directory of its own."""
    with open(path, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if "Your lane:" not in line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("type") != "message":
                continue
            if entry.get("message", {}).get("role") == "system":
                return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", metavar="YYYY-MM-DD", help="count sessions modified since this date (default: the last 30 days)")
    args = parser.parse_args()

    if args.since is not None:
        cutoff = time.mktime(time.strptime(args.since, "%Y-%m-%d"))
    else:
        cutoff = time.time() - DEFAULT_WINDOW_DAYS * 86_400

    counts = {
        kind: {"sessions": 0, "bash": 0, "cd_cwd": 0, "cd_under_cwd": 0, "cd_scratch": 0, "cd_other": 0}
        for kind in ("parent", "child")
    }
    examples: dict[str, list[tuple[str, str]]] = {"parent": [], "child": []}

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
        saw_bash = False
        for call in session.calls.values():
            if call.tool not in ("bash", "powershell") or not call.command:
                continue
            if not saw_bash:
                counts[kind]["sessions"] += 1
                saw_bash = True
            counts[kind]["bash"] += 1
            target = cd_target(call.command)
            if target is None:
                continue
            target = os.path.expanduser(target)
            if not target.startswith("/") and session.cwd:
                target = os.path.normpath(os.path.join(session.cwd, target))
            if SCRATCH.match(target):
                counts[kind]["cd_scratch"] += 1
                if len(examples[kind]) < 3:
                    examples[kind].append((target, call.command[:80]))
            elif session.cwd and target == session.cwd:
                counts[kind]["cd_cwd"] += 1
            elif session.cwd and target.startswith(session.cwd.rstrip("/") + "/"):
                counts[kind]["cd_under_cwd"] += 1
            else:
                counts[kind]["cd_other"] += 1

    print(json.dumps(counts, indent=2))
    for kind in ("parent", "child"):
        for target, command in examples[kind]:
            print(f"example scratch {kind}: {target} :: {command}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
