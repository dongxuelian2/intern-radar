#!/usr/bin/env python3
"""openEuler internship issue tracker. Python 3.10+, standard library only."""
import argparse, csv, datetime as dt, http.client, json, os, re, sqlite3, statistics, sys, time
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from collections import defaultdict

UTC = dt.timezone.utc
BOT = 'openeuler-ci-bot'
DEFAULT = 'openeuler/opensource-intern'
BLOCKED = {'intern-task-assign','intern-task-assigned','intern-task-rewiew','intern-task-review','intern-task-done','intern-task-completed'}
NET_ERRORS = (OSError, http.client.HTTPException)

def now(): return dt.datetime.now(UTC).isoformat()
def parse(s):
    if not s: return None
    try:
        x = dt.datetime.fromisoformat(s.replace('Z','+00:00'))
        return x if x.tzinfo else None
    except (ValueError, AttributeError): return None

def parse_since(s):
    if not s: return None
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', s.strip()):
        d = dt.date.fromisoformat(s.strip())
        return dt.datetime(d.year, d.month, d.day, tzinfo=UTC)
    x = parse(s.strip())
    if not x: raise ValueError(f'Invalid --since timestamp (use YYYY-MM-DD or ISO 8601 with timezone): {s}')
    return x

def path(repo):
    owner, name = repo.rsplit('/',1)
    return '/repos/'+quote(owner,safe='')+'/'+quote(name,safe='')+'/issues'

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

class API:
    def __init__(self, host, delay=0.5):
        self.host=host.rstrip('/')+'/api/v5'; self.token=os.getenv('ATOMGIT_TOKEN'); self.delay=delay; self.last=0
        if self.token and self.host!='https://api.atomgit.com/api/v5':
            raise ValueError('Authenticated requests require https://api.atomgit.com')
        self.opener=build_opener(NoRedirect)
    def call(self,p,params=None,body=None):
        url=self.host+p+('?' + urlencode(params) if params else '')
        headers={'Accept':'application/json','User-Agent':'intern-radar/0.1'}
        if self.token: headers['Authorization']='Bearer '+self.token
        if body is not None: headers['Content-Type']='application/json'
        for attempt in range(4 if body is None else 1):
            time.sleep(max(0,self.delay-(time.monotonic()-self.last))); self.last=time.monotonic()
            try:
                with self.opener.open(Request(url,headers=headers,data=None if body is None else json.dumps(body).encode()),timeout=25) as r:
                    return json.load(r)
            except HTTPError as e:
                if body is not None or e.code not in (429,500,502,503,504) or attempt==3: raise
                retry=(getattr(e,'headers',None) or {}).get('Retry-After',''); time.sleep(max(2**(attempt+1),int(retry) if str(retry).isdigit() else 0))
            except NET_ERRORS:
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
        m=re.search(r'(?:任务分值|任务积分|任务分数|积分值|积分)(?:\s*[/／]\s*(?i:points?))?\s*[〗】\]：:]*\s*(?:\*\*)?\s*(\d{1,3})\s*分?',source)
        if m: return int(m[1])
    for x in labels(i):
        m=re.fullmatch(r'(?:openatom|intern(?:-task)?|points?|score)[-_ ](\d{1,3})',x)
        if m: return int(m[1])
    return None

def internship(i):
    l=labels(i); return 'intern' in l or any(x.startswith('intern-task-') for x in l) or '开源实习' in (i.get('title') or '')

def classify(i,comments):
    events=[]; pending=set()
    for c in sorted(comments,key=lambda c:parse(c.get('created_at')) or dt.datetime.min.replace(tzinfo=UTC)):
        b=(c.get('body') or '').strip(); user=c.get('user'); u=(user.get('login') if isinstance(user,dict) else '') or ''; t=c.get('created_at')
        if not parse(t):
            if b.lower()=='/intern-assign' or u.lower()==BOT: pending.add('?')
            continue
        is_native_bot=u.lower()==BOT
        is_migrated_bot=(not user) and bool(re.match(r'^\[?@[^\s\],]+(?:\]\([^)]+\))?\s*,',b))
        if is_native_bot or is_migrated_bot:
            if '感谢您认领此任务' in b: events.append(('reserved',t))
            elif '成功领取该任务' in b: events.append(('approved',t))
            elif re.search(r'已获得\s*\d+\s*积分',b): events.append(('done',t))
            elif re.search(r'用户已经放弃此任务|任务(?:已|被|已被)?释放|重新开放认领|取消认领成功|成功取消认领',b):
                if is_native_bot or i.get('state')!='open': pending.clear(); events.append(('released',t))
            elif is_native_bot and '还未通过开源实习资格申请' in b:
                name=re.match(r'^\[?@([\w.-]+)(?=[\]\s,，])',b)
                if name: pending.discard(name[1].lower())
                events.append(('rejected',t))
            elif is_native_bot and '已被他人认领' in b: events.append(('occupied',t))
        elif re.fullmatch(r'/intern-assign',b,re.I): pending.add(u.lower() or '?'); events.append(('attempt',t))
    ls=labels(i); last=next((e[0] for e in reversed(events) if e[0] not in ('attempt','rejected')),None)
    pending_attempt=bool(pending)
    if i.get('state')!='open': status='closed'
    elif ls & {'intern-task-rewiew','intern-task-review','intern-task-done','intern-task-completed'}: status='review'
    elif 'intern-task-assigned' in ls: status='approved'
    elif 'intern-task-assign' in ls: status='reserved'
    elif last in ('reserved','approved','done','occupied'): status='uncertain'
    elif any(x.startswith('intern-task-') for x in ls): status='uncertain'
    elif not pending_attempt: status='available'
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

def pct(vals, q):
    if not vals: return None
    if len(vals)==1: return vals[0]
    pos=q*(len(vals)-1); lo=int(pos); hi=min(lo+1,len(vals)-1); frac=pos-lo
    return vals[lo]+(vals[hi]-vals[lo])*frac

def deltas(rows, field):
    vals=[]
    for r in rows:
        a,b=parse(r['created']),parse(r[field])
        if a and b and b>=a: vals.append((b-a).total_seconds()/3600)
    vals.sort()
    return vals

def stats(db, since=None):
    cutoff=parse_since(since)
    all_rows=[]
    for r in db.execute('SELECT * FROM tasks'):
        d=parse(r['created'])
        if cutoff and (not d or d<cutoff): continue
        all_rows.append(r)
    groups=defaultdict(list)
    for r in all_rows: groups[r['points']].append(r)
    tiers=sorted(groups.items(),key=lambda x:(x[0] is None,x[0] or 0))
    known_rows=[r for r in all_rows if r['points'] is not None]
    if known_rows: tiers.append(('ALL', known_rows))
    print('points | tasks | avail | claimed | reserve mean/med(h) | approve mean/med(h) | attempt mean/med(h) | award mean/med(h)')
    for p,rows in tiers:
        def mm(field):
            vals=deltas(rows,field)
            return f'{statistics.mean(vals):.2f}/{statistics.median(vals):.2f} (n={len(vals)})' if vals else 'NA'
        label=p if p is not None else 'unknown'
        print(f'{label} | {len(rows)} | {sum(r["status"]=="available" for r in rows)} | {sum(bool(r["first_reserved"] or r["first_approved"]) for r in rows)} | '+' | '.join(mm(k) for k in ('first_reserved','first_approved','first_attempt','done')))
    print('\nTime-to-reserve distribution (first_reserved - created):')
    print('points | n | <=10m | <=1h | <=24h | >24h | min(h) | p25(h) | med(h) | p75(h) | max(h) | mean(h)')
    for p,rows in tiers:
        vals=deltas(rows,'first_reserved'); n=len(vals); label=p if p is not None else 'unknown'
        if not n:
            print(f'{label} | 0 | NA | NA | NA | NA | NA | NA | NA | NA | NA | NA')
            continue
        b10=sum(v<=10/60 for v in vals); b1h=sum(v<=1.0 for v in vals); b24=sum(v<=24.0 for v in vals); bgt=sum(v>24.0 for v in vals)
        fmt=lambda c:f'{c} ({c*100/n:.0f}%)'
        print(f'{label} | {n} | {fmt(b10)} | {fmt(b1h)} | {fmt(b24)} | {fmt(bgt)} | {vals[0]:.2f} | {pct(vals,0.25):.2f} | {statistics.median(vals):.2f} | {pct(vals,0.75):.2f} | {vals[-1]:.2f} | {statistics.mean(vals):.2f}')
    print('Stats use observed bot events only (except first request); missing/censored cases are not zero, and mean is sensitive to long-tail outliers.')
    weekly=defaultdict(lambda:[0,0])
    for r in all_rows:
        d=parse(r['created'])
        if d:
            y,w,_=d.astimezone(UTC).isocalendar(); k=(y,w,r['points']); weekly[k][0]+=1; weekly[k][1]+=r['points'] or 0
    print('\nISO week (UTC) | points tier | published count | known points sum')
    for (y,w,p), (n,total) in sorted(weekly.items(),key=lambda x:(x[0][0],x[0][1],x[0][2] or 0)):
        print(f'{y}-W{w:02d} | {p if p is not None else "unknown"} | {n} | {total}')

class CandidateTaken(ValueError):
    pass

def claim(api,db,repo,n,execute,keywords=(),minimum=0):
    i=api.call(path(repo)+'/'+quote(n,safe=''))
    if not internship(i) or i.get('pull_request'): raise CandidateTaken('Not an internship issue')
    if keywords and (not any(k.casefold() in i.get('title','').casefold() for k in keywords)
                     or (points(i) or 0)<minimum or i.get('assignee') or i.get('assignees')):
        raise CandidateTaken('Task no longer matches the rule')
    if inspect(api,db,repo,i)!='available': raise CandidateTaken('Issue is not confidently available')
    if db.execute('SELECT 1 FROM claims WHERE repo=? AND number=?',(repo,n)).fetchone(): raise ValueError('Already attempted locally; check issue manually')
    print(f'{repo}#{n}: {i.get("title")} ({points(i)} pts) -> /intern-assign')
    if not execute: print('Dry run. Add --execute to submit one claim.'); return
    if not api.token: raise ValueError('Set ATOMGIT_TOKEN first')
    # Persist intent before POST: ambiguous network outcomes must not cause duplicate submissions.
    with db: db.execute('INSERT INTO claims VALUES (?,?,?)',(repo,n,now()))
    comments_path=path(repo)+'/'+quote(n,safe='')+'/comments'
    try:
        result=api.call(comments_path,body={'body':'/intern-assign'})
    except (*NET_ERRORS,ValueError) as ex:
        try:
            login=api.call('/user')['login'].lower()
            own=any((c.get('user') or {}).get('login','').lower()==login and
                    (c.get('body') or '').strip().lower()=='/intern-assign'
                    for c in api.pages(comments_path))
        except (*NET_ERRORS,ValueError,TypeError,KeyError,AttributeError):
            own=False
        raise RuntimeError(('Found own claim comment' if own else 'Claim result unknown')+
                           ' - stopped; check issue before any further claim') from ex
    print('Comment submitted:',result.get('id'),'; wait for bot and mentor confirmation.')

def main():
    p=argparse.ArgumentParser(description=__doc__); p.add_argument('--db',default='intern.sqlite3'); p.add_argument('--host',default=os.getenv('ATOMGIT_API_HOST','https://api.atomgit.com')); p.add_argument('--repo',action='append',help='owner/repo, repeatable'); s=p.add_subparsers(dest='cmd',required=True)
    b=s.add_parser('backfill'); b.add_argument('--since',help='ISO 8601 creation date, optional')
    s.add_parser('scan'); w=s.add_parser('watch'); w.add_argument('--interval',type=int,default=120); w.add_argument('--auto-claim',action='store_true',help='Submit at most one matching claim then exit; only with program permission'); w.add_argument('--keyword',action='append',default=[],help='Required title substring for auto-claim; repeat for alternatives'); w.add_argument('--min-points',type=int,default=0); w.add_argument('--new-only',action='store_true',help='Auto-claim only new or reopened issues after an initial scan'); st=s.add_parser('stats'); st.add_argument('--since',help='Filter tasks created on/after ISO date or datetime'); l=s.add_parser('list'); l.add_argument('--min-points',type=int,default=0); e=s.add_parser('export'); e.add_argument('file'); c=s.add_parser('claim'); c.add_argument('issue',help='owner/repo#number'); c.add_argument('--execute',action='store_true')
    a=p.parse_args(); db=db_open(a.db); api=API(a.host); repos=a.repo or [DEFAULT]
    if a.cmd=='backfill': scan(api,db,repos,True,a.since)
    elif a.cmd=='scan': scan(api,db,repos)
    elif a.cmd=='watch':
        if a.interval<60: p.error('Minimum watch interval: 60 seconds')
        if a.auto_claim and (not a.keyword or a.min_points<=0 or not api.token): p.error('--auto-claim requires --keyword, positive --min-points and ATOMGIT_TOKEN')
        baseline=None
        since=dt.datetime.now(UTC)
        while True:
            try: scan(api,db,repos)
            except (*NET_ERRORS,ValueError,RuntimeError) as ex: print('Scan failed:',ex,file=sys.stderr,flush=True)
            else:
                if a.auto_claim and a.new_only and baseline is None:
                    baseline={(r['repo'],r['number']) for r in db.execute("SELECT * FROM tasks WHERE status='available'")}
                elif a.auto_claim:
                    if baseline is not None:
                        baseline.intersection_update((r['repo'],r['number']) for r in db.execute("SELECT * FROM tasks WHERE status='available'"))
                    candidates=db.execute("SELECT * FROM tasks WHERE status='available' AND points>=? AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.repo=tasks.repo AND c.number=tasks.number) ORDER BY points DESC, created DESC",(a.min_points,))
                    for r in candidates:
                        if r['repo'] in repos and any(k.casefold() in r['title'].casefold() for k in a.keyword):
                            if baseline is not None:
                                if (r['repo'],r['number']) in baseline: continue
                                if (parse(r['created']) or since-dt.timedelta(seconds=1))<since:
                                    if not any(k=='released' and parse(t)>=since for k,t in json.loads(r['events'])): continue
                            try: claim(api,db,r['repo'],r['number'],True,a.keyword,a.min_points)
                            except CandidateTaken: continue
                            return
            time.sleep(a.interval)
    elif a.cmd=='stats': stats(db, a.since)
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
    except (*NET_ERRORS,ValueError,RuntimeError) as e: sys.exit(f'Error: {e}')
