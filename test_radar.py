import unittest, sqlite3
from radar import points, classify, internship, db_open, inspect, claim

T='2026-07-26T02:00:00+00:00'
def issue(**kw):
    return dict({'number':'160','state':'open','title':'〖开源实习〗测试','body':'〖任务分值〗10分','labels':[{'name':'intern'}],'created_at':T,'updated_at':T},**kw)
def comment(body,login='openeuler-ci-bot'):
    return {'body':body,'user':{'login':login},'created_at':T}
class FakeAPI:
    token='test'
    def __init__(self,i,comments=[]): self.i=i; self.comments=comments; self.posts=0
    def pages(self,*a,**kw): yield from self.comments
    def call(self,path,params=None,body=None):
        if body is not None: self.posts+=1; return {'id':99}
        return self.i
class TestRadar(unittest.TestCase):
    def test_points(self): self.assertEqual(points(issue()),10)
    def test_unknown(self): self.assertIsNone(points(issue(body='实现10个功能')))
    def test_available(self): self.assertEqual(classify(issue(),[])[0],'available')
    def test_reserved_label(self): self.assertEqual(classify(issue(labels=['intern','intern-task-assign']),[])[0],'reserved')
    def test_approved(self): self.assertEqual(classify(issue(labels=['intern','intern-task-assigned']),[])[0],'approved')
    def test_no_false_available(self): self.assertEqual(classify(issue(),[comment('感谢您认领此任务, 请及时跟导师沟通')])[0],'uncertain')
    def test_attempt_only(self): self.assertEqual(classify(issue(),[comment('/intern-assign','student')])[0],'uncertain')
    def test_release(self): self.assertEqual(classify(issue(),[comment('感谢您认领此任务'),comment('任务已释放')])[0],'available')
    def test_closed(self): self.assertEqual(classify(issue(state='closed'),[])[0],'closed')
    def test_dry_run_and_dedup(self):
        db=db_open(':memory:'); api=FakeAPI(issue())
        claim(api,db,'openeuler/opensource-intern','160',False); self.assertEqual(api.posts,0)
        claim(api,db,'openeuler/opensource-intern','160',True); self.assertEqual(api.posts,1)
        with self.assertRaises(ValueError): claim(api,db,'openeuler/opensource-intern','160',True)
        self.assertEqual(api.posts,1)
    def test_block_claim(self):
        db=db_open(':memory:'); api=FakeAPI(issue(labels=['intern','intern-task-assigned']))
        with self.assertRaises(ValueError): claim(api,db,'openeuler/opensource-intern','160',True)
        self.assertEqual(api.posts,0)
if __name__=='__main__': unittest.main()
