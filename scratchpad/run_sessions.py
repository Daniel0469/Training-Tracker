"""The two per-person run sessions - the single source of truth for their shape.

Imported by `proto_run.py`, which writes a LOCAL prototype state and pushes nothing.

Person A: longer reps at a controlled speed with short recoveries (4 x 800m), so the
session raises both speed and duration in small steps.

Person B: the speed is fixed and the progression is reps, then recovery (6 x 400m with
walk recoveries), which keeps total continuous impact low.

Both: the unit is a repeat, and the ladder runs at the rep. The rep exercise is called
"Run reps" for both people and that name must stay stable: records, the Last column and
the progress chart all key on the exercise name, so renaming it per week ("4x800m")
would shred the trend. The prescription lives in `target`, which is what the coach
rewrites each week.

Columns are Distance / Time / Pace rather than a Hard/Easy speed pair, so each rep is
its own row: that is what makes the fade visible in History, and it lets Garmin fill
the reps in automatically.
"""

import re

CORE = [
    {"name": "Plank pull through", "warmup": "", "notes": "", "target": "3x15-20",
     "sets": 3, "cols": ["Weight (kg)", "Reps"], "groupId": "grp-run-core"},
    {"name": "Russian twists", "warmup": "", "notes": "", "target": "3x10-15",
     "sets": 3, "cols": ["Weight (kg)", "Reps"], "groupId": "grp-run-core"},
]

WARMUP_COMMON = """- Easy cardio - 5 min
- Hip CARs - 5 each side
- 90/90 switches - 10 each side
- Glute bridge - 10
- Side-lying abduction - 12 each side
- Hip flexor isometric - 3 x 20s each side
- Ankle circles - 10 each way
- Leg swings, front to back - 10 each leg
- Build to rep speed - 2 x 20s at 11 km/h, walk between"""

def run_session(name, warmup_lead, cooldown, exercises):
    return {"name": "Run: " + name, "day": "Wednesday", "person": name,
            "warmupNote": warmup_lead + "\n\n" + WARMUP_COMMON,
            "cooldownNote": cooldown, "exercises": exercises + CORE}


COOLDOWN = """6 min.

- Walk until your breathing settles - 3 min
- Calf stretch on a step, knee straight then bent - 30s each way, each side
- Quad stretch, standing or seated - 40s each side
- Figure-4 glute stretch - 40s each side. On your back, ankle across the opposite thigh,
  pull the far knee towards your chest. Felt in the BACK of the hip.
- Hamstring stretch - 40s each side, slight knee bend, hinge from the hip, back flat"""

RUN_COLS = ["Distance (km)", "Time (mm:ss)", "Pace"]


def run_sessions(people):
    """The run sessions for the first two people, keyed by session key."""
    a, b = people[:2]
    return {
        "run" + re.sub(r"\W", "", a): run_session(
            a, "10 min, active. The last line matters - don't let rep 1 be the warm-up.", COOLDOWN, [
                {"name": "Run reps", "warmup": "",
                 "notes": "Treadmill 11.0 km/h. Walk the recovery, don't stand on the rails.",
                 "target": "4 x 800m @ 11.0 km/h, 90s walk",
                 "sets": 4, "cols": RUN_COLS, "garminRun": True},
                {"name": "Easy jog", "warmup": "", "notes": "Time on feet, not pace. Conversational.",
                 "target": "10 min easy", "sets": 1, "cols": RUN_COLS, "garminRun": True}]),
        "run" + re.sub(r"\W", "", b): run_session(
            b, "10 min, active. If anything talks to you here, say so and we drop reps, not speed.",
            COOLDOWN, [
                {"name": "Run reps", "warmup": "",
                 "notes": "Treadmill 11.0 km/h, every rep. Same speed on rep 6 as on rep 1 - that IS the "
                          "session. Walk the recovery.",
                 "target": "6 x 400m @ 11.0 km/h, 90s walk",
                 "sets": 6, "cols": RUN_COLS, "garminRun": True},
                {"name": "Incline walk", "warmup": "", "notes": "Your Zone 2, kept.",
                 "target": "10 min @ 4-6%", "sets": 1, "cols": ["Min", "Notes"]}]),
    }


RETIRE = "Cardio: Speed + Core"      # removed from the program; its logs keep the name
OPTIONAL = "Cardio: Endurance + Core"  # day -> Optional, so it stays pickable but never auto-opens
# The kept-as-backup Zone 2 run gets a row per km of its 5km target. Blank rows
# are dropped when you save, so the "wear the watch, leave it empty, Garmin fills
# the splits" path is exactly as it was - the rows are there for the day you run
# without the watch and want to type your own splits, plus "+ set" for more.
ZONE2_EX, ZONE2_SETS = "Easy run (Zone 2)", 5


def apply_to_program(prog, people=("Person A", "Person B")):
    """Mutate `prog` in place. Idempotent. Returns a list of what changed."""
    changed = []
    sessions, order = prog["sessions"], prog.setdefault("order", [])

    for key, sess in run_sessions(people).items():
        if sessions.get(key) != sess:
            sessions[key] = {k: (v if not isinstance(v, list) else [dict(e) for e in v])
                             for k, v in sess.items()}
            changed.append(("added" if key not in order else "updated") + " " + sess["name"])
        if key not in order:
            order.append(key)

    for key, s in list(sessions.items()):
        if (s or {}).get("name") == RETIRE:
            del sessions[key]
            if key in order:
                order.remove(key)
            changed.append("retired " + RETIRE + " (its logged history keeps the name)")
        elif (s or {}).get("name") == OPTIONAL:
            if s.get("day") != "Optional":
                s["day"] = "Optional"
                changed.append(OPTIONAL + ": Wednesday -> Optional (pickable, never auto-opened)")
            for e in s.get("exercises") or []:
                if e.get("name") == ZONE2_EX and e.get("sets") != ZONE2_SETS:
                    e["sets"] = ZONE2_SETS
                    changed.append("%s: %s now draws %d rows, one per km"
                                   % (OPTIONAL, ZONE2_EX, ZONE2_SETS))

    return changed
