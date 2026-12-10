#!/usr/bin/env python3
"""Persistent read-only monitoring with incremental snapshots and durable cooldown."""
import argparse
import datetime as dt
import email.utils
import http.client
import json
import logging
import os
from pathlib import Path
import sqlite3
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

import radar

LOG = logging.getLogger("intern-radar")
MIN_INTERVAL = 60
MIN_TOKEN_INTERVAL = 30
RECONCILE = 3600

def retry_after(value, current):
    if not value:
        return 0
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, email.utils.parsedate_to_datetime(value).timestamp() - current)
        except (TypeError, ValueError, OverflowError):
            return 0

def write_health(filename, **state):
    p = Path(filename)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps({"time": time.time(), "pid": os.getpid(), **state}, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, p)

def health_fields(db):
    eid = db.execute("SELECT COALESCE(MAX(id), 0) FROM monitor_events").fetchone()[0]
    avail = db.execute("SELECT COUNT(*) FROM tasks WHERE status='available' AND points IS NOT NULL").fetchone()[0]
    return {"latest_event_id": eid, "available_count": avail}

def fingerprint(issue):
    return json.dumps([issue.get("updated_at"), issue.get("state"),
                       sorted(radar.labels(issue)), issue.get("comments"),
                       issue.get("comments_count"), issue.get("assignee"),
                       issue.get("assignees"), issue.get("title"), issue.get("body")],
                      sort_keys=True, ensure_ascii=False)

class ReadAPI(radar.API):
    """No mutating endpoints, no hidden retries. One durable backoff in run()."""
    def call(self, p, params=None, body=None):
        if body is not None:
            raise ValueError("monitor is read-only")
        url = self.host + p + ("?" + urlencode(params) if params else "")
        headers = {"Accept":"application/json", "User-Agent":"intern-radar-monitor/0.2"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        time.sleep(max(0, self.delay - (time.monotonic() - self.last)))
        self.last = time.monotonic()
        with urlopen(Request(url, headers=headers), timeout=25) as response:
            return json.load(response)

def open_db(filename):
    db = radar.db_open(filename)
    db.execute("PRAGMA busy_timeout=5000")
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS monitor_snapshot(
            repo TEXT NOT NULL, number TEXT NOT NULL, fingerprint TEXT NOT NULL,
            observed REAL NOT NULL, last_status TEXT, PRIMARY KEY(repo,number));
        CREATE TABLE IF NOT EXISTS monitor_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS monitor_events(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            repo TEXT NOT NULL,
            number TEXT NOT NULL,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            points INTEGER,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            created_at TEXT,
            seen_at REAL NOT NULL);
    """)
    cols = {r[1] for r in db.execute("PRAGMA table_info(monitor_snapshot)")}
    if "last_status" not in cols:
        db.execute("ALTER TABLE monitor_snapshot ADD COLUMN last_status TEXT")
    return db

def event_rows(db, after_id=0):
    for r in db.execute("SELECT * FROM monitor_events WHERE id>? ORDER BY id", (after_id,)):
        yield {
            "id": r["id"], "repo": r["repo"], "number": r["number"],
            "kind": r["kind"], "status": r["status"], "points": r["points"],
            "title": r["title"], "url": r["url"], "created_at": r["created_at"],
            "seen_at": r["seen_at"],
        }

def get_meta(db, key, default="0"):
    row = db.execute("SELECT value FROM monitor_meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default

def set_meta(db, key, value):
    with db:
        db.execute("INSERT OR REPLACE INTO monitor_meta VALUES (?,?)", (key, str(value)))

def refresh(api, db, repo, issue, clock, baseline=False, reconcile_budget=None):
    n = str(issue["number"])
    fp = fingerprint(issue)
    old = db.execute("SELECT fingerprint,observed,last_status FROM monitor_snapshot WHERE repo=? AND number=?",
                     (repo,n)).fetchone()
    task = db.execute("SELECT status FROM tasks WHERE repo=? AND number=?", (repo,n)).fetchone()
    if old and task and old["fingerprint"] == fp:
        if clock - old["observed"] < RECONCILE:
            return False
        if reconcile_budget is not None:
            if reconcile_budget[0] <= 0:
                return False
            reconcile_budget[0] -= 1
    status = radar.inspect(api, db, repo, issue)
    pts = radar.points(issue)
    title = issue.get("title") or ""
    url = issue.get("html_url") or f"https://atomgit.com/{repo}/issues/{n}"
    prev_status = (old["last_status"] if old and old["last_status"] else (task["status"] if task else None))
    kind = None
    if not old:
        if baseline:
            if status == "available" and pts is not None:
                kind = "available-baseline"
        else:
            kind = "new-task"
    elif prev_status != status:
        kind = "became-available" if status == "available" else "state-changed"
    eid = None
    with db:
        db.execute("INSERT OR REPLACE INTO monitor_snapshot(repo,number,fingerprint,observed,last_status) VALUES (?,?,?,?,?)",
                   (repo,n,fp,clock,status))
        if kind:
            cur = db.execute(
                "INSERT INTO monitor_events(repo,number,kind,status,points,title,url,created_at,seen_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (repo, n, kind, status, pts, title, url, issue.get("created_at"), clock),
            )
            eid = cur.lastrowid
    if not old:
        LOG.info("DISCOVERED %s#%s | %s points | %s | %s",
                 repo, n, pts, status, title)
    elif prev_status and prev_status != status:
        LOG.info("STATE %s#%s | %s -> %s", repo,n,prev_status,status)
    if eid is not None:
        LOG.info("EVENT #%d %s %s#%s | %s pts | %s | %s | %s", eid, kind, repo, n, pts, status, title, url)
    return True

def scan_once(api, db, repos, clock=None, reconcile_limit=5):
    clock = time.time() if clock is None else clock
    changed = 0
    for repo in repos:
        initialized = get_meta(db, "initialized:" + repo, "0") == "1"
        reconcile_budget = [reconcile_limit]
        seen = set()
        # Fully enumerate open issues to avoid missing updates at pagination boundaries.
        # Only changed/new/stale internship issues require comment requests.
        for issue in api.pages(radar.path(repo), state="open", sort="updated", direction="desc"):
            if not radar.internship(issue):
                continue
            n = str(issue["number"])
            seen.add(n)
            changed += refresh(api, db, repo, issue, clock, baseline=not initialized, reconcile_budget=reconcile_budget)
        # An absent issue might be closed or relabeled: fetch it before marking it closed.
        for row in db.execute("SELECT number FROM tasks WHERE repo=? AND status NOT IN ('closed','missing','non-intern')", (repo,)).fetchall():
            n = row["number"]
            if n in seen:
                continue
            try:
                issue = api.call(radar.path(repo)+"/"+quote(n,safe=""))
            except HTTPError as exc:
                if exc.code == 404:
                    with db:
                        db.execute("UPDATE tasks SET status='missing', checked=? WHERE repo=? AND number=?", (radar.now(), repo, n))
                        db.execute("UPDATE monitor_snapshot SET last_status='missing', observed=? WHERE repo=? AND number=?", (clock, repo, n))
                    LOG.warning("Issue %s#%s returned 404; marked missing", repo, n)
                    continue
                raise
            if not radar.internship(issue):
                with db:
                    db.execute("UPDATE tasks SET status='non-intern', checked=? WHERE repo=? AND number=?", (radar.now(), repo, n))
                    db.execute("UPDATE monitor_snapshot SET last_status='non-intern', observed=? WHERE repo=? AND number=?", (clock, repo, n))
                LOG.info("Issue %s#%s no longer matches internship filter; archived as non-intern", repo, n)
                continue
            changed += refresh(api, db, repo, issue, clock, baseline=not initialized, reconcile_budget=reconcile_budget)
        set_meta(db, "initialized:" + repo, "1")
    return changed

def run(api, db, repos, interval, health, once=False):
    failures = int(get_meta(db, "failures"))
    while True:
        current = time.time()
        resume = float(get_meta(db, "resume_at"))
        if resume > current:
            write_health(health, status="cooldown", resume_at=resume,
                         last_success=float(get_meta(db,"last_success")), failures=failures, **health_fields(db))
            if once:
                return 75
            time.sleep(min(interval, resume-current))
            continue
        write_health(health, status="scanning",
                     last_success=float(get_meta(db,"last_success")), failures=failures, **health_fields(db))
        try:
            changed = scan_once(api, db, repos)
        except (*radar.NET_ERRORS, ValueError, RuntimeError) as exc:
            failures += 1
            cooldown = min(3600, interval * 2 ** min(failures, 6))
            if isinstance(exc, HTTPError):
                headers = getattr(exc, "headers", None) or {}
                cooldown = max(cooldown, retry_after(headers.get("Retry-After"), time.time()))
                if exc.code in (401, 403, 429):
                    cooldown = max(cooldown, 900)
            resume = time.time() + cooldown
            set_meta(db, "resume_at", resume)
            set_meta(db, "failures", failures)
            write_health(health, status="cooldown", resume_at=resume,
                         last_success=float(get_meta(db,"last_success")), failures=failures, **health_fields(db))
            LOG.warning("Scan failed: %s; next attempt after %ds", type(exc).__name__, cooldown)
            if once:
                return 75
        else:
            failures = 0
            set_meta(db,"failures",0)
            set_meta(db,"resume_at",0)
            set_meta(db,"last_success",time.time())
            write_health(health,status="healthy",last_success=float(get_meta(db,"last_success")),
                         failures=0,changed=changed,**health_fields(db))
            LOG.info("Scan complete; %d refreshed", changed)
            if once:
                return 0
        time.sleep(interval)

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db", default="intern.sqlite3")
    p.add_argument("--health", default="health.json")
    p.add_argument("--repo", action="append")
    p.add_argument("--interval", type=int, default=120)
    p.add_argument("--once", action="store_true")
    p.add_argument("--events-after", type=int, default=None, help="Print durable events with id > N as JSONL and exit")
    p.add_argument("--status", action="store_true", help="Print monitor health, event cursor, and available tasks JSON")
    p.add_argument("--host", default=os.getenv("ATOMGIT_API_HOST","https://api.atomgit.com"))
    a = p.parse_args()
    db = open_db(a.db)
    try:
        if a.events_after is not None:
            for ev in event_rows(db, a.events_after):
                print(json.dumps(ev, ensure_ascii=False))
            return 0
        if a.status:
            hp = Path(a.health)
            health_obj = json.loads(hp.read_text(encoding="utf-8")) if hp.exists() else None
            avail = [
                {"repo": r["repo"], "number": r["number"], "points": r["points"], "title": r["title"], "url": r["url"]}
                for r in db.execute("SELECT repo,number,points,title,url FROM tasks WHERE status='available' ORDER BY points DESC, created DESC")
            ]
            print(json.dumps({
                "health": health_obj,
                "latest_event_id": db.execute("SELECT COALESCE(MAX(id), 0) FROM monitor_events").fetchone()[0],
                "failures": int(get_meta(db, "failures")),
                "resume_at": float(get_meta(db, "resume_at")),
                "last_success": float(get_meta(db, "last_success")),
                "available": avail,
            }, ensure_ascii=False))
            return 0
        min_int = MIN_TOKEN_INTERVAL if os.getenv("ATOMGIT_TOKEN") else MIN_INTERVAL
        if a.interval < min_int:
            p.error(f"interval must be at least {min_int} seconds" + (" (set ATOMGIT_TOKEN to allow 30s)" if min_int > MIN_TOKEN_INTERVAL else ""))
        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
        return run(ReadAPI(a.host), db, a.repo or [radar.DEFAULT], a.interval, a.health, a.once)
    except KeyboardInterrupt:
        return 0
    finally:
        db.close()

if __name__ == "__main__":
    raise SystemExit(main())
