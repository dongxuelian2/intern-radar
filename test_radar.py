import contextlib, io, unittest, sqlite3
from radar import points, classify, internship, db_open, inspect, claim, stats

T='2026-07-26T02:00:00+00:00'
def issue(**kw):
    return dict({'number':'160','state':'open','title':'〖开源实习〗测试','body':'〖任务分值〗10分','labels':[{'name':'intern'}],'created_at':T,'updated_at':T},**kw)
def comment(body,login='openeuler-ci-bot',created_at=T):
    return {'body':body,'user':{'login':login},'created_at':created_at}
class FakeAPI:
    token='test'
    def __init__(self,i,comments=[]): self.i=i; self.comments=comments; self.posts=0
    def pages(self,*a,**kw): yield from self.comments
    def call(self,path,params=None,body=None):
        if body is not None: self.posts+=1; return {'id':99}
        return self.i
class TestRadar(unittest.TestCase):
    def test_bilingual_points(self):
        self.assertEqual(points(issue(body="〖任务分值/Points〗 40")),40)
    def test_two_applicants(self):
        cs=[comment('/intern-assign','a'),comment('/intern-assign','b'),comment('@b , 还未通过开源实习资格申请')]
        self.assertEqual(classify(issue(),cs)[0],'uncertain')
    def test_timeout_intent(self):
        class Timeout(FakeAPI):
            def call(self,path,params=None,body=None):
                if path=='/user':return {'login':'a'}
                if body:self.posts+=1;raise TimeoutError()
                return self.i
        db=db_open(':memory:');api=Timeout(issue())
        with self.assertRaises(RuntimeError):claim(api,db,'o/r','160',True)
        with self.assertRaises(ValueError):claim(api,db,'o/r','160',True)
        self.assertEqual(api.posts,1)
    def test_points(self): self.assertEqual(points(issue()),10)
    def test_unknown(self): self.assertIsNone(points(issue(body='实现10个功能')))
    def test_available(self): self.assertEqual(classify(issue(),[])[0],'available')
    def test_mentor_assignee_stays_available(self):
        i=issue(assignee={'login':'mentor1'},assignees=[{'login':'mentor1'},{'login':'mentor2'}])
        self.assertEqual(classify(i,[])[0],'available')
    def test_unqualified_rejected_stays_available(self):
        cs=[
            comment('/intern-assign','student1','2026-07-26T02:00:00+00:00'),
            comment('[@student1](https://atomgit.com/student1) , 您还未通过开源实习资格申请, 无法领取此任务','openeuler-ci-bot','2026-07-26T02:00:01+00:00'),
        ]
        self.assertEqual(classify(issue(),cs)[0],'available')
    def test_bot_occupied_reply_uncertain(self):
        cs=[
            comment('/intern-assign','student2','2026-07-26T02:00:00+00:00'),
            comment('[@student2](https://atomgit.com/student2) , 您无法认领此任务, 已被他人认领.','openeuler-ci-bot','2026-07-26T02:00:01+00:00'),
        ]
        self.assertEqual(classify(issue(),cs)[0],'uncertain')
    def test_reserved_label(self): self.assertEqual(classify(issue(labels=['intern','intern-task-assign']),[])[0],'reserved')
    def test_approved(self): self.assertEqual(classify(issue(labels=['intern','intern-task-assigned']),[])[0],'approved')
    def test_no_false_available(self): self.assertEqual(classify(issue(),[comment('感谢您认领此任务, 请及时跟导师沟通')])[0],'uncertain')
    def test_attempt_only(self): self.assertEqual(classify(issue(),[comment('/intern-assign','student')])[0],'uncertain')
    def test_release(self): self.assertEqual(classify(issue(),[comment('感谢您认领此任务'),comment('任务已释放')])[0],'available')
    def test_closed(self): self.assertEqual(classify(issue(state='closed'),[])[0],'closed')
    def test_migrated_bot_comments(self):
        cs=[
            {'body':'@user1 , 感谢您认领此任务, 请及时跟导师沟通','created_at':'2024-01-15T11:13:25+08:00'},
            {'body':'@user1 , 恭喜您已成功领取该任务, 请及时处理任务','created_at':'2024-01-15T11:15:07+08:00'},
            {'body':'@user1 , 恭喜您提交的任务成果已通过导师审核, 已获得 50 积分, 谢谢您的参与.','created_at':'2024-07-08T15:40:36+08:00'},
        ]
        st,ev=classify(issue(state='closed'),cs)
        self.assertEqual(st,'closed')
        self.assertEqual([e[0] for e in ev],['reserved','approved','done'])
    def test_migrated_release_does_not_open_issue(self):
        cs=[
            {'body':'@user1 , 感谢您认领此任务','created_at':'2024-01-15T11:13:25+08:00'},
            {'body':'@user1 , 任务已释放','created_at':'2024-01-16T11:13:25+08:00'},
        ]
        st,ev=classify(issue(state='open'),cs)
        self.assertEqual(st,'uncertain')
        self.assertEqual([e[0] for e in ev],['reserved'])
    def test_none_user_login(self):
        st,ev=classify(issue(),[{'body':'/intern-assign','user':{'login':None},'created_at':T}])
        self.assertEqual(st,'uncertain')
        self.assertEqual(ev,[('attempt',T)])
    def test_stats_mean_median_and_since(self):
        db=db_open(':memory:')
        with db:
            db.execute("INSERT INTO tasks VALUES ('r','1','t1',10,'2025-01-01T00:00:00+00:00','2025-01-01T01:00:00+00:00','closed','u',NULL,'2025-01-01T10:00:00+00:00',NULL,NULL,'{}','[]',?)",(T,))
            db.execute("INSERT INTO tasks VALUES ('r','2','t2',10,'2026-07-26T00:00:00+00:00','2026-07-26T01:00:00+00:00','closed','u',NULL,'2026-07-26T01:00:00+00:00',NULL,NULL,'{}','[]',?)",(T,))
            db.execute("INSERT INTO tasks VALUES ('r','3','t3',10,'2026-07-27T00:00:00+00:00','2026-07-27T03:00:00+00:00','closed','u',NULL,'2026-07-27T03:00:00+00:00',NULL,NULL,'{}','[]',?)",(T,))
        buf=io.StringIO()
        with contextlib.redirect_stdout(buf): stats(db)
        out_all=buf.getvalue()
        self.assertIn('4.67/3.00 (n=3)',out_all)
        buf2=io.StringIO()
        with contextlib.redirect_stdout(buf2): stats(db,'2026-01-01')
        out_2026=buf2.getvalue()
        self.assertIn('2.00/2.00 (n=2)',out_2026)
        self.assertNotIn('2025-W01',out_2026)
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
