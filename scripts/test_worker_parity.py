"""Checks that worker/checker.js decides and words alerts exactly as check_missed.py does.

    python3 scripts/test_worker_parity.py

Runs both over the same made-up logs at thousands of times, both 2026 clock changes included.
"""
import contextlib, datetime as dt, io, json, os, random, subprocess, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_missed as c  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
random.seed(7)


def fv(v):
    return {"mapValue": {"fields": {k: fv(x) for k, x in v.items()}}} if isinstance(v, dict) else {"stringValue": str(v)}


def case(now):
    meds = {}
    if random.random() < .5:
        meds["pet"] = {"name": random.choice(["Biscuit", "A very long pet name indeed, yes"])}
    for k in random.sample(["alpha", "bravo", "charlie", "delta"], random.randint(0, 3)):
        m = {"custom": random.choice(["yes", "yes", "yes", "no"]), "name": k.title(), "form": random.choice(["tablet", "capsule", "ml", "drops", "ointment"]),
             "dose": random.choice(["1", "2", "0.5", "1.5", "0.25", "2.75"]), "slots": ",".join(random.sample([s[0] for s in c.SLOTS], random.randint(0, 5))),
             "added": (now - dt.timedelta(hours=random.uniform(-3, 60))).astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")}
        for f, vals in {"strength": ["5 mg", ""], "eye": ["left", "right", "both"], "stopped": ["yes", "no", "no"], "tell": ["no", "yes", "yes"],
                        "purpose": ["For the heart."], "addedBy": ["Sam"]}.items():
            if random.random() < .6:
                m[f] = random.choice(vals)
        meds[k] = m
    day = lambda b: (now.astimezone(c.TZ) - dt.timedelta(days=b)).date().isoformat()
    days = {day(b): {s[0]: {"at": "x", "by": "Sam"} for s in c.SLOTS if random.random() < .4} for b in (0, 1) if random.random() < .7}
    alerts = [f"{day(b)}_{s[0]}" for b in (0, 1) for s in c.SLOTS if random.random() < .15]
    return {"now": now.isoformat(), "meds": meds, "days": days, "alerts": alerts}


def python_says(x):
    class Store:
        def __init__(self, *a): pass
        def list(self, coll):
            return [{"name": f"x/{k}", **fv(m)["mapValue"]} for k, m in x["meds"].items()] if coll == "meds" else []
        def get(self, path):
            kind, key = path.split("/")
            if kind == "alerts": return {} if False else ({"fields": {"at": {}}} if key in x["alerts"] else None)
            return fv({"slots": x["days"][key]})["mapValue"] if key in x["days"] else None
    c.Store, c.sign_in = Store, lambda k: "t"
    os.environ.update(HOUSEHOLD_CODE="ABCD-EFGH-JKLM-NPQR", DRY_RUN="1", NOW=x["now"])
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        c.main()
    tag = "[dry run] would alert: "
    return [json.loads(l[len(tag):]) for l in err.getvalue().splitlines() if l.startswith(tag)]


JS = """
import { decide } from "%s";
const cases = JSON.parse(await new Promise(r => { let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>r(s)); }));
const out = [];
for (const x of cases) out.push((await decide(Date.parse(x.now), x.meds, async d => x.days[d] || {}, async m => x.alerts.includes(m))).out.map(o => o.payload));
console.log(JSON.stringify(out));
"""
times = [dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc) + dt.timedelta(minutes=random.randint(0, 525000)) for _ in range(3000)]
for start in (dt.datetime(2026, 3, 7, 12, tzinfo=dt.timezone.utc), dt.datetime(2026, 10, 31, 12, tzinfo=dt.timezone.utc)):   # the clock changes
    times += [start + dt.timedelta(minutes=5 * i) for i in range(576)]
cases = [case(t) for t in times]
r = subprocess.run(["node", "--input-type=module", "-e", JS % (ROOT / "worker/checker.js").as_uri()], input=json.dumps(cases), capture_output=True, text=True)
if r.returncode:
    sys.exit(r.stderr)
bad = sent = 0
for x, js in zip(cases, json.loads(r.stdout)):
    py = python_says(x); sent += len(py)
    if py != js:
        bad += 1
        if bad < 4:
            print("DIFFERENT at", x["now"], json.dumps(x)[:900], "\n py", py, "\n js", js)
print(f"{len(cases)} cases, {sent} alerts, {bad} different")
sys.exit(bool(bad))
