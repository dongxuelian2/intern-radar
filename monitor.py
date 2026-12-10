#!/usr/bin/env python3
"""Persistent read-only monitoring with incremental snapshots and durable cooldown."""
import argparse
import datetime as dt
import email.utils
import json
import logging
import os
from pathlib import Path
import sqlite3
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

import radar

LOG = logging.getLogger("intern-radar")
MIN_INTERVAL = 60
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
    tmp.write_text(json.dumps({"time": time.time(), **state}, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, p)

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
            observed REAL NOT NULL, PRIMARY KEY(repo,number));
        CREATE TABLE IF NOT EXISTS monitor_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    return db

def get_meta(db, key, default="0"):
    row = db.execute("SELECT value FROM monitor_meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else default

def set_meta(db, key, value):
    with db:
        db.execute("INSERT OR REPLACE INTO monitor_meta VALUES (?,?)", (key, str(value)))

def refresh(api, db, repo, issue, clock):
    n = str(issue["number"])
    fp = fingerprint(issue)
    old = db.execute("SELECT fingerprint,observed FROM monitor_snapshot WHERE repo=? AND number=?",
                     (repo,n)).fetchone()
    task = db.execute("SELECT status FROM tasks WHERE repo=? AND number=?", (repo,n)).fetchone()
    if old and task and old["fingerprint"] == fp and clock - old["observed"] < RECONCILE:
        return False
    status = radar.inspect(api, db, repo, issue)
    with db:
        db.execute("INSERT OR REPLACE INTO monitor_snapshot VALUES (?,?,?,?)", (repo,n,fp,clock))
    if not old:
        LOG.info("DISCOVERED %s#%s | %s points | %s | %s",
                 repo, n, radar.points(issue), status, issue.get("title",""))
    elif task and task["status"] != status:
        LOG.info("STATE %s#%s | %s -> %s", repo,n,task["status"],status)
    return True

def scan_once(api, db, repos, clock=None):
    clock = time.time() if clock is None else clock
    changed = 0
    for repo in repos:
        seen = set()
        # Fully enumerate open issues to avoid missing updates at pagination boundaries.
        # Only changed/new/stale internship issues require comment requests.
        for issue in api.pages(radar.path(repo), state="open", sort="updated", direction="desc"):
            if not radar.internship(issue):
                continue
            n = str(issue["number"])
            seen.add(n)
            changed += refresh(api, db, repo, issue, clock)
        # An absent issue might be closed or relabeled: fetch it before marking it closed.
        for row in db.execute("SELECT number FROM tasks WHERE repo=? AND status!='closed'", (repo,)).fetchall():
            n = row["number"]
            if n in seen:
                continue
            issue = api.call(radar.path(repo)+"/"+quote(n,safe=""))
            changed += refresh(api, db, repo, issue, clock)
    return changed

def run(api, db, repos, interval, health, once=False):
    failures = int(get_meta(db, "failures"))
    while True:
        current = time.time()
        resume = float(get_meta(db, "resume_at"))
        if resume > current:
            write_health(health, status="cooldown", resume_at=resume,
                         last_success=float(get_meta(db,"last_success")), failures=failures)
            if once:
                return 75
            time.sleep(min(interval, resume-current))
            continue
        write_health(health, status="scanning",
                     last_success=float(get_meta(db,"last_success")), failures=failures)
        try:
            changed = scan_once(api, db, repos)
        except (HTTPError, URLError, TimeoutError, ValueError, RuntimeError) as exc:
            failures += 1
            cooldown = min(3600, interval * 2 ** min(failures, 6))
            if isinstance(exc, HTTPError):
                cooldown = max(cooldown, retry_after(exc.headers.get("Retry-After"), time.time()))
                if exc.code in (401, 403, 429):
                    cooldown = max(cooldown, 900)
            resume = time.time() + cooldown
            set_meta(db, "resume_at", resume)
            set_meta(db, "failures", failures)
            write_health(health, status="cooldown", resume_at=resume,
                         last_success=float(get_meta(db,"last_success")), failures=failures)
            LOG.warning("Scan failed: %s; next attempt after %ds", type(exc).__name__, cooldown)
            if once:
                return 75
        else:
            failures = 0
            set_meta(db,"failures",0)
            set_meta(db,"resume_at",0)
            set_meta(db,"last_success",time.time())
            write_health(health,status="healthy",last_success=float(get_meta(db,"last_success")),
                         failures=0,changed=changed)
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
    p.add_argument("--host", default=os.getenv("ATOMGIT_API_HOST","https://api.atomgit.com"))
    a = p.parse_args()
    if a.interval < MIN_INTERVAL:
        p.error("interval must be at least 60 seconds")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    db = open_db(a.db)
    try:
        return run(ReadAPI(a.host), db, a.repo or [radar.DEFAULT], a.interval, a.health, a.once)
    except KeyboardInterrupt:
        return 0
    finally:
        db.close()

if __name__ == "__main__":
    raise SystemExit(main())
