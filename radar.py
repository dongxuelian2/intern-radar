#!/usr/bin/env python3
"""openEuler internship issue tracker. Python 3.10+, standard library only."""
import argparse, csv, datetime as dt, json, os, re, sqlite3, statistics, sys, time
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from collections import defaultdict

UTC = dt.timezone.utc
BOT = 'openeuler-ci-bot'
DEFAULT = 'openeuler/opensource-intern'
BLOCKED = {'intern-task-assign','intern-task-assigned','intern-task-rewiew','intern-task-review','intern-task-done','intern-task-completed'}

def now(): return dt.datetime.now(UTC).isoformat()
def parse(s):
    if not s: return None
    try:
        x = dt.datetime.fromisoformat(s.replace('Z','+00:00'))
        return x if x.tzinfo else None
    except (ValueError, AttributeError): return None

def path(repo):
    owner, name = repo.rsplit('/',1)
    return '/repos/'+quote(owner,safe='')+'/'+quote(name,safe='')+'/issues'

class API:
    def __init__(self, host, delay=0.5):
        self.host=host.rstrip('/')+'/api/v5'; self.token=os.getenv('ATOMGIT_TOKEN'); self.delay=delay; self.last=0
    def call(self,p,params=None,body=None):
        url=self.host+p+('?' + urlencode(params) if params else '')
        headers={'Accept':'application/json','User-Agent':'intern-radar/0.1'}
        if self.token: headers['Authorization']='Bearer '+self.token
        if body is not None: headers['Content-Type']='application/json'
        for attempt in range(4 if body is None else 1):
            time.sleep(max(0,self.delay-(time.monotonic()-self.last))); self.last=time.monotonic()
            try:
                with urlopen(Request(url,headers=headers,data=None if body is None else json.dumps(body).encode()),timeout=25) as r:
                    return json.load(r)
            except HTTPError as e:
                if body is not None or e.code not in (429,500,502,503,504) or attempt==3: raise
                retry=e.headers.get('Retry-After',''); time.sleep(max(2**(attempt+1),int(retry) if retry.isdigit() else 0))
            except (URLError,TimeoutError):
                if body is not None or attempt==3: raise
                time.sleep(2**(attempt+1))
    def pages(self,p,**params):
        seen=set()
        for page in range(1,10001):
            items=self.call(p,dict(params,page=page,per_page=100))
            if not isinstance(items,list): raise ValueError('Unexpected API response (expected array)')
            if not items: return
            ids=tuple(str(x.get('id',x.get('number'))) for x in items)
            if ids in seen: raise ValueError('API repeated a page')
            seen.add(ids)
            yield from items
        raise RuntimeError('Pagination limit exceeded')

def labels(i): return {str(x.get('name','') if isinstance(x,dict) else x).strip().lower() for x in i.get('labels',[])}
def points(i):
    for source in (i.get('body') or '',i.get('title') or ''):
        m=re.search(r'(?:任务分值|任务积分|任务分数|积分值|积分)\s*[〗】\]：:]*\s*(?:\*\*)?\s*(\d{1,3})\s*分?',source)
        if m: return int(m[1])
    for x in labels(i):
        m=re.fullmatch(r'(?:openatom|intern(?:-task)?|points?|score)[-_ ](\d{1,3})',x)
        if m: return int(m[1])
    return None

def internship(i):
    l=labels(i); return 'intern' in l or any(x.startswith('intern-task-') for x in l) or '开源实习' in (i.get('title') or '')

def classify(i,comments):
    events=[]
    for c in sorted(comments,key=lambda c:parse(c.get('created_at')) or dt.datetime.min.replace(tzinfo=UTC)):
        b=(c.get('body') or '').strip(); u=(c.get('user') or {}).get('login') or ''; t=c.get('created_at')
        if not parse(t): continue
        if u.lower()==BOT:
            if '感谢您认领此任务' in b: events.append(('reserved',t))
            elif '成功领取该任务' in b: events.append(('approved',t))
            elif re.search(r'已获得\s*\d+\s*积分',b): events.append(('done',t))
            elif re.search(r'任务(?:已|被|已被)?释放|重新开放认领|取消认领成功|成功取消认领',b): events.append(('released',t))
        elif re.fullmatch(r'/intern-assign',b,re.I): events.append(('attempt',t))
    ls=labels(i); last=next((e[0] for e in reversed(events) if e[0]!='attempt'),None)
    if i.get('state')!='open': status='closed'
    elif ls & {'intern-task-rewiew','intern-task-review','intern-task-done','intern-task-completed'}: status='review'
    elif 'intern-task-assigned' in ls: status='approved'
    elif 'intern-task-assign' in ls: status='reserved'
    elif last in ('reserved','approved','done') or i.get('assignee') or i.get('assignees'): status='uncertain'
    elif any(x.startswith('intern-task-') for x in ls): status='uncertain'
    elif last=='released' or not any(e[0]=='attempt' for e in events): status='available'
    else: status='uncertain'
    return status,events

def db_open(filename):
    db=sqlite3.connect(filename); db.row_factory=sqlite3.Row
    db.executescript('''CREATE TABLE IF NOT EXISTS tasks(repo TEXT, number TEXT, title TEXT, points INTEGER, created TEXT, updated TEXT, status TEXT, url TEXT, first_attempt TEXT, first_reserved TEXT, first_approved TEXT, done TEXT, raw TEXT, events TEXT, checked TEXT, PRIMARY KEY(repo,number));
    CREATE TABLE IF NOT EXISTS claims(repo TEXT, number TEXT, sent TEXT, PRIMARY KEY(repo,number));'''); return db

def inspect(api,db,repo,i):
    n=str(i['number']); comments=list(api.pages(path(repo)+'/'+quote(n,safe='')+'/comments'))
    status,ev=classify(i,comments)
    first=lambda k:next((t for e,t in ev if e==k),None)
    old=db.execute('SELECT status FROM tasks WHERE repo=? AND number=?',(repo,n)).fetchone()
    row=(repo,n,i.get('title',''),points(i),i.get('created_at'),i.get('updated_at'),status,i.get('html_url') or f'https://atomgit.com/{repo}/issues/{n}',first('attempt'),first('reserved'),first('approved'),first('done'),json.dumps({'issue':i,'comments':comments},ensure_ascii=False),json.dumps(ev),now())
    with db: db.execute('INSERT OR REPLACE INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',row)
    if status=='available' and (not old or old['status']!='available'):
        print(f'AVAILABLE | {row[3]} pts | {repo}#{n} | {row[2]} | {row[7]}',flush=True)
    return status

def scan(api,db,repos,history=False,since=None):
    for repo in repos:
        params={'state':'all' if history else 'open','sort':'updated','direction':'desc'}
        if since: params['created_after']=since
        for i in api.pages(path(repo),**params):
            if not internship(i): continue
            old=db.execute('SELECT updated,status FROM tasks WHERE repo=? AND number=?',(repo,str(i['number']))).fetchone()
            if old and i.get('updated_at') and old['updated']==i['updated_at'] and old['status'] not in ('uncertain','available','reserved','approved','review'): continue
            # Recheck available and active tasks in incremental scans, even if comment changes do not update issue timestamp.
            if old and i.get('updated_at') and old['updated']==i['updated_at'] and history: continue
            inspect(api,db,repo,i)
        # Fetch previously active issues not in the open list (e.g. closed since last scan).
        if not history:
            for r in db.execute("SELECT number FROM tasks WHERE repo=? AND status!='closed'",(repo,)).fetchall():
                n=r['number']; checked=db.execute('SELECT checked FROM tasks WHERE repo=? AND number=?',(repo,n)).fetchone()['checked']
                if (dt.datetime.now(UTC)-parse(checked)).total_seconds()<60: continue
                i=api.call(path(repo)+'/'+quote(n,safe=''))
                inspect(api,db,repo,i)

def stats(db):
    groups=defaultdict(list)
    for r in db.execute('SELECT * FROM tasks'): groups[r['points']].append(r)
    print('points | tasks | available | reserved/approved evidence | median first request(h) | median first reserve(h) | median first approval(h) | median award(h)')
    for p,rows in sorted(groups.items(),key=lambda x:(x[0] is None,x[0] or 0)):
        def med(field):
            vals=[]
            for r in rows:
                a,b=parse(r['created']),parse(r[field])
                if a and b and b>=a: vals.append((b-a).total_seconds()/3600)
            return f'{statistics.median(vals):.2f} (n={len(vals)})' if vals else 'NA'
        print(f'{p if p is not None else "unknown"} | {len(rows)} | {sum(r["status"]=="available" for r in rows)} | {sum(bool(r["first_reserved"] or r["first_approved"]) for r in rows)} | '+ ' | '.join(med(k) for k in ('first_attempt','first_reserved','first_approved','done')))
    print('Medians use observed bot events only (except first request); missing/censored cases are not zero.')
    weekly=defaultdict(lambda:[0,0])
    for r in db.execute('SELECT created,points FROM tasks'):
        d=parse(r['created'])
        if d:
            y,w,_=d.astimezone(UTC).isocalendar(); k=(y,w,r['points']); weekly[k][0]+=1; weekly[k][1]+=r['points'] or 0
    print('\nISO week (UTC) | points tier | published count | known points sum')
    for (y,w,p), (n,total) in sorted(weekly.items(),key=lambda x:(x[0][0],x[0][1],x[0][2] or 0)):
        print(f'{y}-W{w:02d} | {p if p is not None else "unknown"} | {n} | {total}')

def claim(api,db,repo,n,execute):
    i=api.call(path(repo)+'/'+quote(n,safe=''))
    if not internship(i): raise ValueError('Not identified as internship issue')
    if inspect(api,db,repo,i)!='available': raise ValueError('Issue is not confidently available')
    if db.execute('SELECT 1 FROM claims WHERE repo=? AND number=?',(repo,n)).fetchone(): raise ValueError('Already attempted locally; check issue manually')
    print(f'{repo}#{n}: {i.get("title")} ({points(i)} pts) -> /intern-assign')
    if not execute: print('Dry run. Add --execute to submit one claim.'); return
    if not api.token: raise ValueError('Set ATOMGIT_TOKEN first')
    # Persist intent before POST: ambiguous network outcomes must not cause duplicate submissions.
    with db: db.execute('INSERT INTO claims VALUES (?,?,?)',(repo,n,now()))
    result=api.call(path(repo)+'/'+quote(n,safe='')+'/comments',body={'body':'/intern-assign'})
    print('Comment submitted:',result.get('id'),'; wait for bot and mentor confirmation.')

def main():
    p=argparse.ArgumentParser(description=__doc__); p.add_argument('--db',default='intern.sqlite3'); p.add_argument('--host',default=os.getenv('ATOMGIT_API_HOST','https://api.atomgit.com')); p.add_argument('--repo',action='append',help='owner/repo, repeatable'); s=p.add_subparsers(dest='cmd',required=True)
    b=s.add_parser('backfill'); b.add_argument('--since',help='ISO 8601 creation date, optional')
    s.add_parser('scan'); w=s.add_parser('watch'); w.add_argument('--interval',type=int,default=120); w.add_argument('--auto-claim',action='store_true',help='Submit at most one matching claim then exit; only with program permission'); w.add_argument('--keyword',action='append',default=[],help='Required title substring for auto-claim; repeat for alternatives'); w.add_argument('--min-points',type=int,default=0); s.add_parser('stats'); l=s.add_parser('list'); l.add_argument('--min-points',type=int,default=0); e=s.add_parser('export'); e.add_argument('file'); c=s.add_parser('claim'); c.add_argument('issue',help='owner/repo#number'); c.add_argument('--execute',action='store_true')
    a=p.parse_args(); db=db_open(a.db); api=API(a.host); repos=a.repo or [DEFAULT]
    if a.cmd=='backfill': scan(api,db,repos,True,a.since)
    elif a.cmd=='scan': scan(api,db,repos)
    elif a.cmd=='watch':
        if a.interval<60: p.error('Minimum watch interval: 60 seconds')
        if a.auto_claim and (not a.keyword or a.min_points<=0 or not api.token): p.error('--auto-claim requires --keyword, positive --min-points and ATOMGIT_TOKEN')
        while True:
            try: scan(api,db,repos)
            except (HTTPError,URLError,TimeoutError,ValueError,RuntimeError) as ex: print('Scan failed:',ex,file=sys.stderr,flush=True)
            else:
                if a.auto_claim:
                    candidates=db.execute("SELECT * FROM tasks WHERE status='available' AND points>=? AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.repo=tasks.repo AND c.number=tasks.number) ORDER BY points DESC, created DESC",(a.min_points,))
                    for r in candidates:
                        if r['repo'] in repos and any(k.casefold() in r['title'].casefold() for k in a.keyword):
                            claim(api,db,r['repo'],r['number'],True)
                            return
            time.sleep(a.interval)
    elif a.cmd=='stats': stats(db)
    elif a.cmd=='list':
        for r in db.execute("SELECT * FROM tasks WHERE status='available' AND (points>=? OR (?=0 AND points IS NULL)) ORDER BY points DESC,created DESC",(a.min_points,a.min_points)):
            print(f'{r["points"]} pts | {r["repo"]}#{r["number"]} | {r["title"]} | {r["url"]}')
    elif a.cmd=='export':
        cur=db.execute('SELECT repo,number,title,points,created,updated,status,url,first_attempt,first_reserved,first_approved,done,checked FROM tasks ORDER BY created')
        with open(a.file,'w',encoding='utf-8-sig',newline='') as f:
            writer=csv.writer(f); writer.writerow([d[0] for d in cur.description]); writer.writerows(cur)
    elif a.cmd=='claim':
        repo,n=a.issue.rsplit('#',1); claim(api,db,repo,n,a.execute)

if __name__=='__main__':
    try: main()
    except KeyboardInterrupt: sys.exit(0)
    except (HTTPError,URLError,TimeoutError,ValueError,RuntimeError) as e: sys.exit(f'Error: {e}')
