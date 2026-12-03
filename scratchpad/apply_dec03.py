"""Daniel's 3 Dec answers: squat and deadlift leave the shared program. Lower A: back squat ->
leg press 2x8-12, single-leg seated leg curl 2 -> 3 sets. Lower B: deadlift out, hip thrust
first at 3 sets. The 200 kg squat and deadlift lines leave Daniel's goals. Backs up first.
    python -X utf8 scratchpad/apply_dec03.py [--write]"""
import os, sys, json, datetime, importlib.util
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
g = importlib.util.spec_from_file_location("ttg", os.path.join(ROOT, "mcp-garmin", "server.py"))
G = importlib.util.module_from_spec(g); g.loader.exec_module(G); G._load_server_env("training-tracker")
sys.path.insert(0, os.path.join(ROOT, "mcp-coach"))
c = importlib.util.spec_from_file_location("ttc", os.path.join(ROOT, "mcp-coach", "server.py"))
C = importlib.util.module_from_spec(c); c.loader.exec_module(C)
WRITE = "--write" in sys.argv
GOALS_GONE = ("200kg squat", "200kg deadlift")

def by_name(exercises, name):
    return next(e for e in exercises if e["name"] == name)

def mutate(data):
    prog = C._prog_of(data, "Daniel")
    a, b = prog["sessions"]["lower2"]["exercises"], prog["sessions"]["lower1"]["exercises"]
    if not any(e["name"] in ("Back squat", "Deadlift") for e in a + b):
        print("nothing to change"); return None
    squat = by_name(a, "Back squat")
    squat.update(name="Leg press", target="2x8-12", warmup="", muscles=["quads", "glutes"])
    curl = by_name(a, "Single-leg seated leg curl")
    curl.update(sets=3, target="3x8-12 each leg")
    b[:] = [e for e in b if e["name"] != "Deadlift"]
    thrust = by_name(b, "Hip thrust")
    thrust.update(sets=3, target="3x8-12")
    b.remove(thrust); b.insert(0, thrust)
    prog["updatedAt"] = C._now_iso()
    i = data["people"].index("Daniel")
    lines = data["goals"][i].split("\n")
    data["goals"][i] = "\n".join(l for l in lines if l.strip().lower() not in GOALS_GONE)
    for k in ("lower2", "lower1"):
        s = prog["sessions"][k]
        print(s["name"], "|", "; ".join("%s %s" % (e["name"], e["target"]) for e in s["exercises"]))
    print("Daniel goals |", data["goals"][i].replace("\n", " / "))
    return True

if not WRITE:
    data, *_ = C._github_read_with_sha()
    mutate(data)
    print("dry run, nothing written")
    sys.exit()
live, *_ = C._github_read_with_sha()
stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
json.dump(live, open(os.path.join(ROOT, "scratchpad", "data-backup-%s.json" % stamp), "w", encoding="utf-8"), indent=1)
print("backed up -> data-backup-%s.json" % stamp)
C._github_update(mutate, "Squat and deadlift out, lower days rebalanced (Daniel, 3 Dec)")
d, *_ = C._github_read_with_sha()
prog = C._prog_of(d, "Daniel")
for k in ("lower2", "lower1"):
    s = prog["sessions"][k]
    print("LIVE", s["name"], "|", ", ".join("%s %dx" % (e["name"], e["sets"]) for e in s["exercises"]))
print("LIVE Daniel goals |", d["goals"][d["people"].index("Daniel")].replace("\n", " / "))
