#!/usr/bin/env python3
"""
Count runs of consecutive identical tool calls, split parent vs child sessions.

Reads the same session logs as `scripts/extract_flow.py`, reusing SESSIONS_DIR,
is_child_session and load_session. Because `Call` keeps neither the full
arguments (`command_of_block`) nor successful result text, this script scans
each session file once more for those two fields, joined by toolCallId.
Async subagent transcripts (`subagent-artifacts/*_transcript.jsonl`) are also
measured, as children: `tool_start` carries the full `argsPayload`, and the
`toolResult` message records carry the full result text. Read-only measurement.

A run is 2+ consecutive calls with the same key — the tool name plus the
canonical input (stable JSON of the arguments; for bash/powershell a leading
`cd <session cwd> &&` is dropped from the command and whitespace is collapsed)
— with no user turn between members. Runs are bucketed by length (2/3/4/5+),
by result (identical each time / different / aborted, with all-failing shown
inside the first two), and by what ended them. The gate number — runs of 3+
with identical results per 100 sessions, also printed without exit_plan_mode,
which a shipped detector would exclude — decides nothing here; it is reported
for the reader.

Usage:
  python3 scripts/measure_loops.py                      # sessions of the last 30 days
  python3 scripts/measure_loops.py --since 2026-11-08   # sessions modified since a date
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

from extract_flow import SESSIONS_DIR, is_child_session, load_session, parse_ts, shrink, text_of_content  # noqa: E402

# A leading `cd <dir> &&` (or `cd <dir>;`): target quoted or bare.
CD_PREFIX = re.compile(r"^\s*cd\s+(?:--\s+)?(?P<target>\"[^\"]*\"|'[^']*'|[^;&|]+?)\s*(?:&&|;)\s*")
DEFAULT_WINDOW_DAYS = 30
GATE_PER_100 = 2.0
DENIAL_PREFIX = "User rejected"
EXCLUDED_TOOL = "exit_plan_mode"
EXAMPLES = 5
SKETCH = 160


def strip_cwd_cd(command: str, cwd: str) -> str:
    """Drop a leading `cd <cwd> &&` (any `cd` into another directory stays)."""
    if not cwd:
        return command
    match = CD_PREFIX.match(command)
    if not match:
        return command
    target = match.group("target").strip("\"'")
    target = os.path.expanduser(target)
    if not target.startswith("/"):
        target = os.path.normpath(os.path.join(cwd, target))
    return command[match.end():] if target == cwd else command


def canonical_input(tool: str, args: object, cwd: str) -> str:
    """Stable serialization of a call's input; bash commands lose the cwd-cd
    prefix and collapsed whitespace, everything else stays byte-in."""
    if not isinstance(args, dict):
        args = {} if args is None else {"_raw": args}
    args = dict(args)
    if tool in ("bash", "powershell") and isinstance(args.get("command"), str):
        args["command"] = " ".join(strip_cwd_cd(str(args["command"]), cwd).split())
    return json.dumps(args, sort_keys=True)


def result_of(content: object, is_error: bool) -> dict:
    """Identity of a tool result: canonical content plus the error flag."""
    blocks = content if isinstance(content, list) else [content]
    return {
        "identity": (bool(is_error), json.dumps(blocks, sort_keys=True)),
        "is_error": bool(is_error),
        "denied": text_of_content(content).startswith(DENIAL_PREFIX),
    }


def scan_session_raw(path: str) -> tuple[dict[str, object], dict[str, dict]]:
    """toolCallId -> full arguments, and toolCallId -> result, from raw lines."""
    args_by_id: dict[str, object] = {}
    results_by_id: dict[str, dict] = {}
    with open(path, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("type") != "message":
                continue
            message = entry.get("message", {})
            role = message.get("role")
            if role == "assistant" and isinstance(message.get("content"), list):
                for block in message["content"]:
                    if isinstance(block, dict) and block.get("type") == "toolCall":
                        args_by_id[str(block.get("id", ""))] = block.get("arguments")
            elif role == "toolResult":
                results_by_id[str(message.get("toolCallId", ""))] = result_of(message.get("content"), bool(message.get("isError")))
    return args_by_id, results_by_id


def scan_transcript(path: str) -> tuple[list[dict], list[float], str]:
    """Calls (file order), user-turn timestamps and cwd from an async transcript."""
    order: list[str] = []
    calls: dict[str, dict] = {}
    results: dict[str, dict] = {}
    user_ts: list[float] = []
    cwd = ""
    with open(path, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            kind = record.get("recordType")
            ts = parse_ts(record.get("ts")) or parse_ts(record.get("timestamp"))
            call_id = str(record.get("toolCallId", ""))
            if kind == "tool_start":
                cwd = cwd or str(record.get("cwd", ""))
                calls[call_id] = {"tool": str(record.get("toolName", "?")), "args": record.get("argsPayload"), "ts": ts}
                order.append(call_id)
            elif kind == "message":
                if record.get("role") == "toolResult":
                    results[call_id] = result_of(record.get("text"), bool(record.get("isError")))
                elif record.get("role") == "user":
                    user_ts.append(ts)
    out = []
    for call_id in order:
        call = dict(calls[call_id])
        call["result"] = results.get(call_id)
        out.append(call)
    return out, user_ts, cwd


def session_calls(path: str) -> tuple[list[dict], list[float], str] | None:
    """Ordered calls of one session file via load_session, or None when unreadable."""
    try:
        session = load_session(path)
    except (OSError, json.JSONDecodeError):
        return None
    args_by_id, results_by_id = scan_session_raw(path)
    out = []
    for call_id, call in session.calls.items():
        if not call_id:
            continue
        out.append(
            {
                "tool": call.tool,
                "args": args_by_id.get(call_id),
                "ts": call.ts,
                "result": results_by_id.get(call_id),
            }
        )
    return out, [ts for ts, _ in session.user_messages], session.cwd


def user_turn_between(user_ts: list[float], before: float, after: float) -> bool:
    return any(before < u < after for u in user_ts)


def measure(calls: list[dict], user_ts: list[float], cwd: str) -> list[dict]:
    """Runs of consecutive same-key calls, with category and ender filled in."""
    keys = [(call["tool"], canonical_input(call["tool"], call["args"], cwd)) for call in calls]
    runs: list[dict] = []
    start = 0
    for index in range(1, len(calls) + 1):
        same = index < len(calls) and keys[index] == keys[index - 1] and not user_turn_between(user_ts, calls[index - 1]["ts"], calls[index]["ts"])
        if same:
            continue
        if index - start >= 2:
            runs.append({"start": start, "end": index - 1, "tool": keys[start][0], "input": keys[start][1], "members": calls[start:index]})
        start = index

    for run in runs:
        last = run["members"][-1]
        results = [member["result"] for member in run["members"]]
        identities = [result["identity"] for result in results if result is not None]
        if len(identities) != len(results):
            run["category"] = "aborted"
        elif len(set(identities)) == 1:
            run["category"] = "identical"
        else:
            run["category"] = "different"
        run["failing"] = bool(results) and all(result is not None and result["is_error"] for result in results)
        if run["end"] == len(calls) - 1:
            run["ender"] = "session end"
        elif last["result"] is not None and last["result"]["denied"]:
            run["ender"] = "denial"
        elif run["end"] + 1 < len(calls) and user_turn_between(user_ts, last["ts"], calls[run["end"] + 1]["ts"]):
            run["ender"] = "user turn"
        else:
            run["ender"] = "agent changed approach"
    return runs


def bucket_length(length: int) -> str:
    return str(length) if length < 5 else "5+"


def empty_kind() -> dict:
    return {
        "sessions": 0,
        "calls": 0,
        "runs_by_length": {"2": 0, "3": 0, "4": 0, "5+": 0},
        "runs_by_category": {"identical": 0, "different": 0, "aborted": 0},
        "failing_runs": {"identical": 0, "different": 0},
        "identical_runs_by_length": {"2": 0, "3": 0, "4": 0, "5+": 0},
        "identical_runs_by_tool": {},
        "runs_by_tool": {},
        "enders_runs_ge3": {},
        "enders_identical_ge3": {},
        "identical_calls_wasted": 0,
    }


def add_run(kind: dict, run: dict) -> None:
    length = len(run["members"])
    kind["runs_by_length"][bucket_length(length)] += 1
    kind["runs_by_category"][run["category"]] += 1
    if run["failing"]:
        kind["failing_runs"][run["category"]] += 1
    if run["category"] == "identical":
        kind["identical_runs_by_length"][bucket_length(length)] += 1
        kind["identical_runs_by_tool"][run["tool"]] = kind["identical_runs_by_tool"].get(run["tool"], 0) + 1
        kind["identical_calls_wasted"] += length - 2
    kind["runs_by_tool"][run["tool"]] = kind["runs_by_tool"].get(run["tool"], 0) + 1
    if length >= 3:
        kind["enders_runs_ge3"][run["ender"]] = kind["enders_runs_ge3"].get(run["ender"], 0) + 1
        if run["category"] == "identical":
            kind["enders_identical_ge3"][run["ender"]] = kind["enders_identical_ge3"].get(run["ender"], 0) + 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", metavar="YYYY-MM-DD", help="count sessions modified since this date (default: the last 30 days)")
    args = parser.parse_args()

    if args.since is not None:
        cutoff = time.mktime(time.strptime(args.since, "%Y-%m-%d"))
    else:
        cutoff = time.time() - DEFAULT_WINDOW_DAYS * 86_400

    kinds = {"parent": empty_kind(), "child": empty_kind()}
    examples: list[dict] = []

    files = [
        path
        for path in glob.glob(os.path.join(SESSIONS_DIR, "**", "*.jsonl"), recursive=True)
        if os.path.getmtime(path) >= cutoff
    ]
    for path in sorted(files):
        if path.endswith("_transcript.jsonl"):
            kind = "child"
            calls, user_ts, cwd = scan_transcript(path)
        else:
            kind = "child" if is_child_session(path) else "parent"
            parsed = session_calls(path)
            if parsed is None:
                continue
            calls, user_ts, cwd = parsed
        entry = kinds[kind]
        entry["sessions"] += 1
        entry["calls"] += len(calls)
        for run in measure(calls, user_ts, cwd):
            add_run(entry, run)
            if run["category"] == "identical":
                examples.append(
                    {
                        "length": len(run["members"]),
                        "kind": kind,
                        "tool": run["tool"],
                        "input": shrink(run["input"], SKETCH),
                        "ender": run["ender"],
                        "session": os.path.relpath(path, SESSIONS_DIR),
                    }
                )

    all_kinds = empty_kind()
    for entry in kinds.values():
        for key, value in entry.items():
            if isinstance(value, dict):
                for inner, count in value.items():
                    all_kinds[key][inner] = all_kinds[key].get(inner, 0) + count
            else:
                all_kinds[key] += value
    kinds["all"] = all_kinds

    def gate(entry: dict, without_excluded: bool) -> dict:
        runs3 = sum(entry["identical_runs_by_length"][n] for n in ("3", "4", "5+"))
        if without_excluded:
            runs3 -= entry["identical_runs_by_tool"].get(EXCLUDED_TOOL, 0)
        return {
            "runs_ge3_identical": runs3,
            "per_100_sessions": round(runs3 / entry["sessions"] * 100, 2) if entry["sessions"] else 0.0,
            "identical_runs_len3": entry["identical_runs_by_length"]["3"],
        }

    report = {
        "window_days": DEFAULT_WINDOW_DAYS if args.since is None else f"since {args.since}",
        "kinds": kinds,
        "gate": {
            "threshold_per_100_sessions": GATE_PER_100,
            "all_tools": gate(all_kinds, False),
            "without_exit_plan_mode": gate(all_kinds, True),
            "excluded_tool": EXCLUDED_TOOL,
        },
    }

    print(json.dumps(report, indent=2))
    examples.sort(key=lambda item: item["length"], reverse=True)
    for item in examples[:EXAMPLES]:
        print(f"example identical {item['kind']} :: {item['tool']} len={item['length']} ender={item['ender']} :: {item['input']} :: {item['session']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
