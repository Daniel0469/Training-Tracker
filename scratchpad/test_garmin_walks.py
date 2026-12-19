#!/usr/bin/env python3
"""Check mcp-garmin's sync links a Garmin walk, as well as a run, to a cardio session waiting
for one, on synthetic data in a fresh process. Reads nothing remote, writes nothing.

    python scratchpad/test_garmin_walks.py
"""
import os, sys, copy, importlib.util

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("ttgarmin", os.path.join(ROOT, "mcp-garmin", "server.py"))
G = importlib.util.module_from_spec(spec); spec.loader.exec_module(G)

STORE = {"people": ["Person B"], "program": {"sessions": {}}, "logs": [
    {"id": "z2", "person": "Person B", "date": "2026-12-01", "sessionName": "Zone 2: Person B",
     "garminWanted": True, "entries": [{"name": "Zone 2 walk or run",
                                        "cols": ["Distance (km)", "Time (mm:ss)", "Pace"], "rows": []}]}]}
written = []
G._github_read_with_sha = lambda: (copy.deepcopy(STORE), "sha", "url", "token")
G._github_write = lambda data, *rest: written.append(data)
G.fetch_hr_zone_times = lambda aid: None
G.fetch_activity_extras = lambda aid: {}

fails = 0
for kind in ("walking", "treadmill_running", "strength_training"):
    written.clear()
    G.fetch_recent_activities = lambda limit, k=kind: [
        {"activityId": 7, "activityType": {"typeKey": k}, "startTimeLocal": "2026-12-01 07:40:00",
         "duration": 1800.0, "distance": 2500.0}]
    res = G.fill_pending("Person B")
    linked = bool(written) and written[0]["logs"][0].get("garminActivityId") == 7
    want = kind != "strength_training"
    good = res["ok"] and linked == want
    print(("PASS " if good else "FAIL ") + "%s %s" % (kind, "links" if want else "is left alone"))
    fails += not good
sys.exit(1 if fails else 0)
