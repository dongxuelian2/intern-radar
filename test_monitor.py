import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
import monitor

class FakeAPI:
    def __init__(self):
        self.comment_reads=0
        self.issue={"number":1,"state":"open","title":"开源实习","body":"任务积分:10",
                    "labels":["intern"],"updated_at":"2026-12-10T00:00:00Z"}
    def pages(self,path,**kwargs):
        if path.endswith("/comments"):
            self.comment_reads+=1
            return iter([])
        return iter([self.issue])
    def call(self,path):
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
    def test_retry_after(self):
        self.assertEqual(monitor.retry_after("1800",0),1800)
        self.assertEqual(monitor.retry_after("Thu, 01 Jan 1970 00:01:00 GMT",0),60)
    def test_durable_cooldown(self):
        health=str(Path(self.tmp.name)/"health.json")
        error=HTTPError("https://example.test",429,"limited",{"Retry-After":"1800"},None)
        with patch("monitor.scan_once",side_effect=error) as scan, patch("monitor.time.time",return_value=1000):
            self.assertEqual(monitor.run(self.api,self.db,["o/r"],120,health,True),75)
            self.assertEqual(float(monitor.get_meta(self.db,"resume_at")),2800)
            self.assertEqual(monitor.run(self.api,self.db,["o/r"],120,health,True),75)
            self.assertEqual(scan.call_count,1)
    def test_no_mutation(self):
        with self.assertRaises(ValueError):
            monitor.ReadAPI("https://example.test").call("/comments",body={"body":"test"})
