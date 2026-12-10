import http.client
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
import monitor

class FakeAPI:
    def __init__(self, issues=None):
        self.comment_reads=0
        self.issue={"number":1,"state":"open","title":"开源实习","body":"任务积分:10",
                    "labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"}
        self.issues=issues
        self.calls={}
    def pages(self,path,**kwargs):
        if path.endswith("/comments"):
            self.comment_reads+=1
            return iter([])
        return iter(self.issues if self.issues is not None else [self.issue])
    def call(self,path):
        n=path.rsplit("/",1)[-1]
        if n in self.calls:
            v=self.calls[n]
            if isinstance(v,Exception): raise v
            return v
        return self.issue

class TestMonitor(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db=monitor.open_db(str(Path(self.tmp.name)/"tasks.db"))
        self.addCleanup(self.db.close)
        self.api=FakeAPI()
    def test_unchanged(self):
        self.assertEqual(monitor.scan_once(self.api,self.db,["o/r"],100),1)
        self.assertEqual(monitor.scan_once(self.api,self.db,["o/r"],160),0)
        self.assertEqual(self.api.comment_reads,1)
    def test_changed_labels(self):
        monitor.scan_once(self.api,self.db,["o/r"],100)
        self.api.issue["labels"].append("intern-task-assign")
        self.assertEqual(monitor.scan_once(self.api,self.db,["o/r"],160),1)
        self.assertEqual(self.api.comment_reads,2)
    def test_periodic_reconcile(self):
        monitor.scan_once(self.api,self.db,["o/r"],100)
        self.assertEqual(monitor.scan_once(self.api,self.db,["o/r"],3700),1)
    def test_reconcile_limit_spreads_bursts(self):
        issues=[{"number":k,"state":"open","title":"开源实习","body":"任务积分:10","labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"} for k in range(1,8)]
        api=FakeAPI(issues)
        self.assertEqual(monitor.scan_once(api,self.db,["o/r"],100,reconcile_limit=3),7)
        self.assertEqual(monitor.scan_once(api,self.db,["o/r"],3700,reconcile_limit=3),3)
        self.assertEqual(monitor.scan_once(api,self.db,["o/r"],3820,reconcile_limit=3),3)
        self.assertEqual(monitor.scan_once(api,self.db,["o/r"],3940,reconcile_limit=3),1)
    def test_durable_events_lifecycle(self):
        self.api.issues=[
            {"number":1,"state":"open","title":"开源实习1","body":"任务积分:10","labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"},
            {"number":2,"state":"open","title":"开源实习2","body":"任务积分:20","labels":["intern","intern-task-assign"],"updated_at":"2026-12-10T00:00:00Z"},
        ]
        monitor.scan_once(self.api,self.db,["o/r"],100)
        evs=list(monitor.event_rows(self.db,0))
        self.assertEqual([(e["number"],e["kind"]) for e in evs],[("1","available-baseline")])
        self.api.issues.append({"number":3,"state":"open","title":"开源实习3","body":"任务积分:15","labels":["intern"],"updated_at":"2026-12-10T01:00:00Z"})
        self.api.issues[1]["labels"]=["intern"]
        monitor.scan_once(self.api,self.db,["o/r"],200)
        evs2=list(monitor.event_rows(self.db,evs[-1]["id"]))
        self.assertEqual([(e["number"],e["kind"]) for e in evs2],[("2","became-available"),("3","new-task")])
    def test_missing_404_and_relabeled_non_intern(self):
        self.api.issues=[
            {"number":1,"state":"open","title":"开源实习1","body":"任务积分:10","labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"},
            {"number":2,"state":"open","title":"开源实习2","body":"任务积分:10","labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"},
        ]
        monitor.scan_once(self.api,self.db,["o/r"],100)
        self.api.issues=[]
        self.api.calls["1"]=HTTPError("https://example.test",404,"not found",{},None)
        self.api.calls["2"]={"number":2,"state":"open","title":"普通Issue","body":"无","labels":[],"updated_at":"2026-12-10T01:00:00Z"}
        self.assertEqual(monitor.scan_once(self.api,self.db,["o/r"],200),0)
        statuses=dict(self.db.execute("SELECT number,status FROM tasks").fetchall())
        self.assertEqual(statuses,{"1":"missing","2":"non-intern"})
    def test_retry_after(self):
        self.assertEqual(monitor.retry_after("1800",0),1800)
        self.assertEqual(monitor.retry_after("Thu, 01 Jan 1970 00:01:00 GMT",0),60)
    def test_durable_cooldown_and_health_fields(self):
        health=str(Path(self.tmp.name)/"health.json")
        error=HTTPError("https://example.test",429,"limited",{"Retry-After":"1800"},None)
        with patch("monitor.scan_once",side_effect=error) as scan, patch("monitor.time.time",return_value=1000):
            self.assertEqual(monitor.run(self.api,self.db,["o/r"],120,health,True),75)
            self.assertEqual(float(monitor.get_meta(self.db,"resume_at")),2800)
            self.assertEqual(monitor.run(self.api,self.db,["o/r"],120,health,True),75)
            self.assertEqual(scan.call_count,1)
        h=json.loads(Path(health).read_text(encoding="utf-8"))
        self.assertEqual(h["pid"],os.getpid())
        self.assertIn("latest_event_id",h)
    def test_network_disconnect_and_none_headers_cooldown(self):
        health=str(Path(self.tmp.name)/"health.json")
        for exc in (http.client.RemoteDisconnected("closed"), ConnectionResetError("reset"), HTTPError("https://example.test",502,"bad",None,None)):
            db=monitor.open_db(":memory:")
            with patch("monitor.scan_once",side_effect=exc), patch("monitor.time.time",return_value=1000):
                self.assertEqual(monitor.run(self.api,db,["o/r"],120,health,True),75)
                self.assertGreater(float(monitor.get_meta(db,"resume_at")),1000)
            db.close()
    def test_no_mutation(self):
        with self.assertRaises(ValueError):
            monitor.ReadAPI("https://example.test").call("/comments",body={"body":"test"})
