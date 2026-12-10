#!/usr/bin/env python3
"""Low-request, read-only AtomGit monitor; persistent SQLite event journal."""
import argparse
import datetime as dt
import email.utils
import http.client
import json
import os
import sqlite3
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from radar import DEFAULT, BLOCKED, NET_ERRORS, internship, path, points, parse

PAGE = 100
RECONCILE = 3600
MIN_INTERVAL = 60
MIN_TOKEN_INTERVAL = 30

def db_open(filename):
    db = sqlite3.connect(filename, timeout=20)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=5000")
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
    CREATE TABLE IF NOT EXISTS radar_seen(
        repo TEXT, number TEXT, snapshot TEXT NOT NULL,
        PRIMARY KEY(repo,number));
    CREATE TABLE IF NOT EXISTS radar_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT, number TEXT,
        kind TEXT, seen_at REAL, snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS radar_meta(
        key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    return db

def get_meta(db, key, default=0):
    r = db.execute("SELECT value FROM radar_meta WHERE key=?", (key,)).fetchone()
    return json.loads(r[0]) if r else default

def set_meta(db, key, value):
    db.execute("INSERT OR REPLACE INTO radar_meta VALUES (?,?)", (key,json.dumps(value)))

def snapshot(i):
    ls = sorted({str((x.get("name") or "") if isinstance(x,dict) else x).lower()
                 for x in (i.get("labels") or [])})
    # Existing parser expects a non-null label array.
    p = points(dict(i, labels=ls))
    relevant = internship(dict(i, labels=ls))
    if not relevant:
        return None
    if i.get("state") != "open":
        state = "not-open"
    elif set(ls) & BLOCKED:
        state = "occupied-indicator"
    else:
        state = "check-comments"
    return {"title": i.get("title") or "", "points": p, "state": state,
            "labels": ls, "created_at": i.get("created_at"),
            "url": i.get("html_url"), "comments": i.get("comments")}

def retry_after(headers, now):
    v = headers.get("Retry-After", "")
    try:
        return max(0, int(v))
    except (ValueError, TypeError):
        try:
            return max(0, email.utils.parsedate_to_datetime(v).timestamp()-now)
        except (ValueError, TypeError, OverflowError, AttributeError):
            return 0

class Client:
    def __init__(self, host, delay=0.5):
        self.host = host.rstrip("/") + "/api/v5"
        self.token = os.getenv("ATOMGIT_TOKEN")
        self.delay = delay
        self.last = 0
    def page(self, repo, n):
        q = urlencode({"state":"all", "sort":"created", "direction":"desc",
                       "page":n, "per_page":PAGE})
        headers = {"Accept":"application/json","User-Agent":"intern-radar-monitor/0.2"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        time.sleep(max(0, self.delay - (time.monotonic() - self.last)))
        self.last = time.monotonic()
        with urlopen(Request(self.host + path(repo) + "?" + q, headers=headers),timeout=25) as r:
            items = json.load(r)
        if not isinstance(items,list) or any(not isinstance(i,dict) or i.get("number") is None for i in items):
            raise ValueError("Invalid issue-list response")
        return items

def poll(client, db, repo, now, full=False):
    key = "reconciled:"+repo
    initialized = bool(get_meta(db,"initialized:"+repo,False))
    full = full or not initialized or now-get_meta(db,key)>=RECONCILE
    known = {r["number"]:json.loads(r["snapshot"]) for r in
             db.execute("SELECT number,snapshot FROM radar_seen WHERE repo=?",(repo,))}
    batch = []
    page = 1
    visited = set()
    prev_date = None
    while True:
        items = client.page(repo,page)
        if not items:
            break
        ids = [str(i["number"]) for i in items]
        if len(set(ids)) != len(ids) or visited.intersection(ids):
            raise ValueError("Unstable or repeated pagination; retry later")
        visited.update(ids)
        batch.extend(items)
        # Verify descending dates before allowing a first-page-only scan.
        for i in items:
            date = parse(i.get("created_at"))
            if date is None or (prev_date and date > prev_date):
                full = True
            prev_date = date
        if not full and not any(n in known for n in ids):
            full = True
        if not full:
            break
        page += 1
        if page>1000:
            raise RuntimeError("Pagination ceiling")
    emitted = []
    with db:
        for i in batch:
            n = str(i["number"])
            s = snapshot(i)
            old = known.get(n)
            # Track all issue IDs, including non-task issues, for overlap.
            encoded = json.dumps(s,ensure_ascii=False,sort_keys=True)
            db.execute("INSERT OR REPLACE INTO radar_seen VALUES (?,?,?)",(repo,n,encoded))
            if s is None or not initialized:
                continue
            kind = None
            if old is None:
                kind = "new-task"
            elif s != old:
                kind = "task-changed"
            if kind:
                cursor = db.execute("INSERT INTO radar_events(repo,number,kind,seen_at,snapshot) VALUES (?,?,?,?,?)",
                                    (repo,n,kind,now,encoded))
                emitted.append({"id":cursor.lastrowid,"repo":repo,"number":n,"kind":kind,**s})
        set_meta(db,"initialized:"+repo,True)
        if full:
            set_meta(db,key,now)
        set_meta(db,"last_ok:"+repo,now)
    return emitted

def event_rows(db, after):
    for r in db.execute("SELECT * FROM radar_events WHERE id>? ORDER BY id",(after,)):
        yield {"id":r["id"],"repo":r["repo"],"number":r["number"],"kind":r["kind"],
               "seen_at":r["seen_at"],**json.loads(r["snapshot"])}

def run_cycle(client,db,repos,now,full=False):
    if now < get_meta(db,"retry_at"):
        return False
    try:
        for repo in repos:
            for e in poll(client,db,repo,now,full):
                print(json.dumps(e,ensure_ascii=False),flush=True)
    except (*NET_ERRORS,ValueError,RuntimeError) as e:
        code = getattr(e,"code",None)
        failures = min(10,int(get_meta(db,"failures"))+1)
        delay = min(3600, 60 * (2**(failures-1)))
        if code == 429:
            delay = max(300,delay,retry_after(getattr(e,"headers",None) or {},now))
        with db:
            set_meta(db,"failures",failures)
            set_meta(db,"retry_at",now+delay)
            set_meta(db,"last_error",str(e))
        print("Monitor error; retry after %.0fs: %s"%(delay,e),file=sys.stderr,flush=True)
        return False
    with db:
        set_meta(db,"failures",0)
        set_meta(db,"retry_at",0)
        set_meta(db,"last_error","")
    return True

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db",default="monitor.sqlite3")
    p.add_argument("--host",default=os.getenv("ATOMGIT_API_HOST","https://api.atomgit.com"))
    p.add_argument("--repo",action="append")
    sub=p.add_subparsers(dest="cmd",required=True)
    w=sub.add_parser("watch"); w.add_argument("--interval",type=int,default=120)
    o=sub.add_parser("once"); o.add_argument("--full",action="store_true")
    e=sub.add_parser("events"); e.add_argument("--after-id",type=int,default=0)
    sub.add_parser("status")
    a=p.parse_args(); repos=a.repo or [DEFAULT]; db=db_open(a.db)
    if a.cmd=="events":
        for event in event_rows(db,a.after_id):
            print(json.dumps(event,ensure_ascii=False))
    elif a.cmd=="status":
        print(json.dumps({"repos":{r:{"last_ok":get_meta(db,"last_ok:"+r),
                                    "last_full":get_meta(db,"reconciled:"+r)}
                                   for r in repos},
                          "retry_at":get_meta(db,"retry_at"),
                          "last_error":get_meta(db,"last_error",""),
                          "latest_event":db.execute("SELECT COALESCE(MAX(id),0) FROM radar_events").fetchone()[0]},
                         ensure_ascii=False))
    elif a.cmd=="once":
        return 0 if run_cycle(Client(a.host),db,repos,time.time(),a.full) else 1
    else:
        min_int=MIN_TOKEN_INTERVAL if os.getenv("ATOMGIT_TOKEN") else MIN_INTERVAL
        if a.interval<min_int:
            p.error(f"Minimum interval is {min_int} seconds")
        client=Client(a.host)
        while True:
            start=time.time()
            run_cycle(client,db,repos,start)
            time.sleep(max(1,a.interval-(time.time()-start),
                           get_meta(db,"retry_at")-time.time()))

if __name__=="__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
