// Public, static login shell. All data and actions require the admin header.
export function dashboard() {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Intern Radar · openEuler</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{max-width:920px;margin:auto;background:#f2f5f7;color:#142b38;font:15px/1.6 system-ui,sans-serif;padding:32px 16px}
section{background:white;border:1px solid #dae3ea;border-radius:14px;padding:18px;margin:14px 0}
h1,h2,p{margin:0 0 10px}h2{font-size:17px}h1{font-size:28px}small{color:#526779}
input,button{font:inherit;border:1px solid #bcccd6;border-radius:7px;padding:7px 11px;margin:4px 4px 4px 0;max-width:100%}
button{background:#165951;color:white;cursor:pointer;border-color:transparent}button:disabled{opacity:.45}
button.alt{background:#e8f2f1;color:#17524c}a{color:#07695e}strong{color:#8f3910}
#msg{white-space:pre-wrap;color:#913219}article{padding:9px 0;border-top:1px solid #e0e8ec;overflow-wrap:anywhere}
article button{float:right;margin:0}article:after{display:block;content:"";clear:both}
</style>
<small>OPEN EULER　/　实习任务</small><h1>Intern Radar</h1>
<form id="auth"><input type="password" id="key" autocomplete="off" placeholder="管理密钥 ADMIN_TOKEN" required><button>进入面板</button></form>
<div id="msg" role="status"></div>
<main hidden>
<section><h2 id="health"></h2><div id="summary"></div><div id="repos"></div>
<div id="mail"></div><p id="error"></p>
<button id="start">启动</button><button class="alt" id="stop">停止</button>
<button class="alt" id="refresh">刷新</button><button class="alt" id="desktop">桌面提醒</button>
<button class="alt" id="logout">退出</button></section>
<section><h2>认领控制</h2><p id="identity"></p><p id="pending"></p>
<button id="ack" hidden>已核实结果，解除锁定</button>
<div id="armBox"><input id="kw" placeholder="标题关键词，* 表示不限" maxlength="100">
<label>最低积分 <input id="min" type="number" value="10" min="1" max="100"></label>
<button id="arm">开启定向认领</button></div><button id="off" hidden>关闭定向认领</button>
<small>默认手动。定向模式仅处理开启后新发布或重新开放的匹配任务，获得一项即停止。提交后请查看机器人回复并联系导师。</small></section>
<section><h2>可选任务 · 含首次扫描</h2><div id="tasks"></div></section>
<section><h2>最近新增或重新开放</h2><div id="recent"></div></section>
</main>
<script nonce="${nonce}">
const $=id=>document.getElementById(id), main=document.querySelector('main');
let key='', last=null, alerts=false, working=false, lock=null;
async function call(path,data){
 const r=await fetch(path,{method:data?'POST':'GET',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined,cache:'no-store'});
 if(r.status===401)throw Error('管理密钥无效');
 const j=await r.json();
 if(!r.ok)throw Error(j.result==='skip'?'复查发现已被抢先或不符合条件，未发送':j.result==='blocked'?'请检查认领锁、账号和冷却时间':j.error||r.status);
 return j;
}
function link(t){
 const a=document.createElement('a');
 a.href='https://atomgit.com/'+t.repo+'/issues/'+encodeURIComponent(t.number);
 a.textContent=t.repo.split('/')[1]+' #'+t.number+' '+(t.title||'');
 a.target='_blank';a.rel='noopener noreferrer';return a;
}
const time=t=>t?new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):'—';
function render(d){
 $('auth').hidden=true;main.hidden=false;
 const h=d.health, r=d.rule,c=d.claim;
 lock=c;
 $('health').textContent=({running:'运行中',cooldown:'冷却中',scanning:'扫描中',stopped:'已停止'})[h.status]+' · '+d.config.interval_sec+' 秒间隔';
 $('summary').textContent='最近成功 '+time(h.last_success_at)+'　下次扫描 '+time(h.next_alarm_at)+'　推送 '+d.push;
 const m=d.mail;
 $('mail').textContent='认领邮件 · '+(!m?.enabled?'未配置':m.error==='expired'?'发送失败，已停止重试，请核对任务':m.pending?'等待发送 '+(m.error||'')+'　下次尝试 '+time(m.retry_at):'已开启'+(m.last_sent_at?'　最近发送 '+time(m.last_sent_at):m.last_test_at?'　测试发送 '+time(m.last_test_at):''));
 $('repos').textContent=d.repos.map(x=>x.repo+' '+(x.initialized?'已建基线':'初始化中')).join('　');
 $('error').textContent=h.last_error||'';
 $('identity').textContent=(d.ready?'目标账号 '+d.expected:'只读 · 未配置账号或令牌')+'　'+(r?'定向 · '+r.keyword+' ≥ '+r.min+' 分':'手动确认');
 $('ack').hidden=!c;$('armBox').hidden=!!(c||r);$('off').hidden=!r;
 $('arm').disabled=!d.ready||!d.enabled||!!h.cooldown_until;
 $('pending').replaceChildren();
 if(c) $('pending').append(link(c),'　'+({unknown:'结果未知，暂停认领',posted:'已评论，等待机器人',reserved:'机器人已接受，请联系导师',approved:'已批准',lost:'已被他人认领',rejected:'资格未通过',failed:'发送失败'})[c.state]+' '+(c.detail||''));
 for(const [id,rows] of [['tasks',d.tasks],['recent',d.recent]]){
   $(id).replaceChildren();
   if(!rows.length)$(id).textContent='暂无记录';
   for(const t of rows){
     const el=document.createElement('article');
     if(id==='tasks'&&d.ready&&d.enabled&&!c&&!r&&t.points>0){
       const b=document.createElement('button');b.textContent='申请认领';
       b.onclick=()=>{if(confirm('使用 '+d.expected+' 公开评论 /intern-assign ？\\n'+t.title))act('/claim',{repo:t.repo,number:t.number})};
       el.append(b);
     }
     el.append((t.points??'?')+' 分　',link(t),id==='recent'?'　'+time(t.seen_at):'');
     $(id).append(el);
     if(alerts&&last!==null&&t.id>last&&id==='recent'&&Notification.permission==='granted')new Notification('openEuler 新候选',{body:t.title});
   }
 }
 last=d.latest_event_id;
}
async function act(path,data){
 if(working)return;working=true;
 try{
   if(path){$('msg').textContent='';await call(path,data)}
   const d=await call('/panel');
   if(main.hidden)$('msg').textContent='';
   render(d);
 }catch(e){$('msg').textContent=e.message+' · 请刷新核对服务状态';}
 finally{working=false}
}
$('auth').onsubmit=e=>{e.preventDefault();key=$('key').value.trim();$('key').value='';act()};
$('arm').onclick=()=>{const keyword=$('kw').value.trim(),min=Number($('min').value);
 if(keyword&&min>0&&confirm('允许自动提交公开认领请求？'+(keyword==='*'?'不限标题':'标题包含「'+keyword+'」')+'，至少 '+min+' 分。'))act('/arm',{keyword,min})};
$('ack').onclick=()=>{if(lock&&confirm('我已查看原 Issue 和机器人回复，确认可以继续申请其他任务。'))act('/ack',{id:lock.id})};
$('off').onclick=()=>act('/disarm',{});
$('start').onclick=()=>act('/start',{});
$('stop').onclick=()=>act('/stop',{});
$('refresh').onclick=()=>act();
$('logout').onclick=()=>location.reload();
$('desktop').onclick=async()=>{alerts='Notification' in window&&await Notification.requestPermission()==='granted';$('desktop').textContent=alerts?'已开启桌面提醒':'浏览器未授权'};
setInterval(()=>{if(!main.hidden)act()},15000);
</script></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
