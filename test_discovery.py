import http.client
import unittest
from urllib.error import HTTPError
from discovery import db_open, poll, event_rows, get_meta, run_cycle, retry_after, snapshot

REPO = "openeuler/opensource-intern"
def issue(n, labels=None, state="open"):
    return {"number":str(n),"title":"开源实习","body":"任务积分：10分",
            "created_at":"2026-12-10T10:00:00+08:00",
            "labels":labels or [],"state":state,"comments":0}

class Fake:
    def __init__(self,pages): self.pages=pages; self.calls=[]
    def page(self,repo,n):
        self.calls.append(n)
        return self.pages.get(n,[])

class Limited:
    def page(self,repo,n):
        raise HTTPError("https://api.atomgit.com",429,"limit",{"Retry-After":"900"},None)

class Disconnected:
    def page(self,repo,n):
        raise http.client.RemoteDisconnected("closed")

class Tests(unittest.TestCase):
    def setUp(self): self.db=db_open(":memory:")
    def test_baseline_silent(self):
        api=Fake({1:[issue(1)],2:[issue(2)]})
        self.assertEqual(poll(api,self.db,REPO,10000),[])
        self.assertEqual(api.calls,[1,2,3])
    def test_one_page_and_dedupe(self):
        poll(Fake({1:[issue(1)]}),self.db,REPO,10000)
        api=Fake({1:[issue(2),issue(1)]})
        self.assertEqual(poll(api,self.db,REPO,10060)[0]["kind"],"new-task")
        self.assertEqual(api.calls,[1])
        self.assertEqual(poll(api,self.db,REPO,10120),[])
        self.assertEqual(len(list(event_rows(self.db,0))),1)
        self.assertEqual(list(event_rows(self.db,1)),[])
    def test_changed_label_is_not_verified_availability(self):
        poll(Fake({1:[issue(1,["intern-task-assigned"])]}),self.db,REPO,10000)
        event=poll(Fake({1:[issue(1)]}),self.db,REPO,10060)[0]
        self.assertEqual(event["state"],"check-comments")
        self.assertEqual(event["kind"],"task-changed")
    def test_mentor_assignee_and_non_intern_filter(self):
        i=issue(1)
        i["assignee"]={"login":"mentor"}
        i["assignees"]=[{"login":"mentor"}]
        self.assertEqual(snapshot(i)["state"],"check-comments")
        non_intern={"number":"99","title":"Fix bug","body":"任务积分：10分","labels":[],"state":"open","comments":0}
        self.assertIsNone(snapshot(non_intern))
    def test_no_overlap_catchup(self):
        poll(Fake({1:[issue(1)]}),self.db,REPO,10000)
        api=Fake({1:[issue(3)],2:[issue(2),issue(1)]})
        self.assertEqual(len(poll(api,self.db,REPO,10060)),2)
        self.assertEqual(api.calls,[1,2,3])
    def test_hourly_full(self):
        poll(Fake({1:[issue(2)],2:[issue(1)]}),self.db,REPO,10000)
        api=Fake({1:[issue(2)],2:[issue(1,["intern-task-assign"])]})
        events=poll(api,self.db,REPO,13600)
        self.assertEqual(len(events),1)
        self.assertEqual(events[0]["state"],"occupied-indicator")
    def test_limit_persisted(self):
        self.assertFalse(run_cycle(Limited(),self.db,[REPO],10000))
        self.assertEqual(get_meta(self.db,"retry_at"),10900)
        api=Fake({})
        self.assertFalse(run_cycle(api,self.db,[REPO],10060))
        self.assertEqual(api.calls,[])
    def test_remote_disconnected_persisted(self):
        self.assertFalse(run_cycle(Disconnected(),self.db,[REPO],10000))
        self.assertEqual(get_meta(self.db,"retry_at"),10060)
    def test_retry_http_date(self):
        self.assertEqual(retry_after({"Retry-After":"Thu, 01 Jan 1970 00:10:00 GMT"},100),500)
    def test_pagination_failure_is_atomic(self):
        with self.assertRaises(ValueError):
            poll(Fake({1:[issue(1)],2:[issue(1)]}),self.db,REPO,10000)
        self.assertFalse(get_meta(self.db,"initialized:"+REPO))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM radar_seen").fetchone()[0],0)
if __name__=="__main__": unittest.main()
