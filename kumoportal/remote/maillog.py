"""Runs ON the KumoMTA host (shipped by the portal). Reads KumoMTA JSON delivery logs
(zstd segments in /var/log/kumomta) for one day and prints a single JSON document:
recent rows (PowerMTA accounting-log style) + counts per IP, sender domain, recipient domain.

Input: env KP_ARGS = base64(JSON {date, find, provider, limit, log_dir})
"""
import base64
import datetime as dt
import glob
import json
import os
import subprocess
import sys
from collections import defaultdict

a = json.loads(base64.b64decode(os.environ["KP_ARGS"]))
day = dt.date.fromisoformat(a.get("date") or dt.date.today().isoformat())
find = (a.get("find") or "").lower()
provider = [p.lower() for p in (a.get("provider") or [])]
limit = int(a.get("limit") or 500)
log_dir = a.get("log_dir") or "/var/log/kumomta"
# Viewer's timezone (minutes east of UTC, e.g. 330 for IST). Dates/times are shown and filtered in it,
# so "today" in the portal is the viewer's today, not the server's (UTC) today.
TZ = dt.timezone(dt.timedelta(minutes=int(a["tz"]))) if a.get("tz") is not None else None

ACTION = {
    "Reception": "received",
    "Delivery": "relayed",
    "Bounce": "failed",
    "AdminBounce": "failed",
    "Expiration": "failed",
    "TransientFailure": "delayed",
}


def segments():
    """Log segment files are named YYYYMMDD-HHMMSS (UTC). Read the day plus its neighbours,
    then filter by the record timestamp in the server's local time."""
    names = set()
    for delta in (-1, 0, 1):
        d = (day + dt.timedelta(days=delta)).strftime("%Y%m%d")
        names.update(glob.glob(os.path.join(log_dir, d + "-*")))
    return sorted(names)


def ts_of(r):
    t = r.get("timestamp")
    try:
        if isinstance(t, (int, float)):
            d = dt.datetime.fromtimestamp(t, dt.timezone.utc)
        elif isinstance(t, str):
            d = dt.datetime.fromisoformat(t.replace("Z", "+00:00"))
            if d.tzinfo is None:
                d = d.replace(tzinfo=dt.timezone.utc)
        else:
            return None
    except (ValueError, OverflowError, OSError):
        return None
    return (d.astimezone(TZ) if TZ else d.astimezone()).replace(tzinfo=None)


def first(v):
    if isinstance(v, list):
        return v[0] if v else ""
    return v or ""


def domain_of(addr):
    addr = str(addr or "")
    return addr.rsplit("@", 1)[-1].lower() if "@" in addr else ""


def is_internal(r):
    # Log-hook / TSA records are KumoMTA talking to itself, not email.
    where = f"{r.get('site', '')} {r.get('queue', '')} {r.get('egress_pool', '')}"
    return "tsa.kumomta" in where or str(r.get("delivery_protocol", "")).lower() == "lua"


rows = []
by_source = defaultdict(lambda: defaultdict(int))
by_sender = defaultdict(lambda: defaultdict(int))
by_rcpt = defaultdict(lambda: defaultdict(int))
totals = defaultdict(int)
scanned = 0
files = segments()

for f in files:
    try:
        proc = subprocess.Popen(["zstdcat", "-q", f], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except FileNotFoundError:
        print(json.dumps({"error": "zstdcat not found - install the 'zstd' package"}))
        sys.exit(0)
    for raw in proc.stdout:
        scanned += 1
        try:
            r = json.loads(raw)
        except ValueError:
            continue
        typ = r.get("type")
        action = ACTION.get(typ)
        if not action or is_internal(r):
            continue
        when = ts_of(r)
        if not when or when.date() != day:
            continue
        rcpt = first(r.get("recipient"))
        sender = r.get("sender") or ""
        src = r.get("egress_source") or ""
        rdom, sdom = domain_of(rcpt), domain_of(sender)

        totals[action] += 1
        if action != "received":
            by_source[src or "(default)"][action] += 1
            by_rcpt[rdom][action] += 1
        by_sender[sdom][action] += 1

        if provider and not any(p in rdom for p in provider):
            continue
        resp = r.get("response") or {}
        report = f"{resp.get('code', '')} {resp.get('content', '')}".strip()
        row = {
            "ts": when.strftime("%Y-%m-%d %H:%M:%S"),
            "source": src,
            "pool": r.get("egress_pool") or "",
            "from": sender,
            "to": rcpt,
            "action": action,
            "report": report[:300],
            "site": r.get("site") or "",
            "tenant": r.get("tenant") or "",
            "id": r.get("id") or "",
        }
        if find and find not in json.dumps(row).lower():
            continue
        rows.append(row)
        if len(rows) > limit * 4:  # keep memory bounded: keep only the newest `limit` rows
            rows.sort(key=lambda x: x["ts"], reverse=True)
            del rows[limit:]
    proc.wait()

rows.sort(key=lambda x: x["ts"], reverse=True)


def plain(d):
    return {k: dict(v) for k, v in d.items()}


top_rcpt = dict(sorted(by_rcpt.items(), key=lambda kv: -sum(kv[1].values()))[:25])
print(json.dumps({
    "date": day.isoformat(),
    "files": len(files),
    "scanned": scanned,
    "totals": dict(totals),
    "by_source": plain(by_source),
    "by_sender_domain": plain(by_sender),
    "by_rcpt_domain": plain(top_rcpt),
    "rows": rows[:limit],
}))
