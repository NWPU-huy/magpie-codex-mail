const $=id=>document.getElementById(id)
const key=document.querySelector('meta[name=instance]').content
document.documentElement.classList.toggle('dark',new URLSearchParams(location.search).get('theme')==='dark')
const types={test:'连接测试',done:'任务简报',ask:'等待回复',desktop:'桌面提问',live:'等待回答',notice:'本机处理',error:'任务报错',stopped:'任务已中止'}
const states={out:'待发送',sending:'发送中',sent:'已发送',deferred:'等待原轮次',accepted:'已收回复',bad:'请重新回复',expired:'已关闭',error:'需检查',delivered:'已投递'}
const execution={queued:'回信已排队',busy:'等会话释放',starting:'核对会话',submitted:'待桌面确认',watch:'桌面执行中',running:'已启动',waiting:'等待额度',stopping:'正在停止',review:'续跑需检查',skipped:'已跳过',cancelled:'已取消',done:'续跑完成'}
const time=n=>new Date(n).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
const el=(tag,text,css='')=>{const n=document.createElement(tag);n.textContent=text;n.className=css;return n}
let s,busy=false,notice='',until=0
function message(t){$('alert').hidden=!t;$('alert').textContent=t}
function render(x){
  s=x
  $('power').disabled=false
  $('power').textContent=s.enabled?'暂停邮件':'启用邮件'
  $('power').className=s.enabled?'':'primary'
  $('from').textContent=s.user||'尚未设置'
  $('to').textContent=s.to||'尚未设置'
  $('test').disabled=!s.enabled||!s.user
  $('poll').disabled=!s.enabled||!s.replies
  $('attachments').checked=s.attachments
  $('replies').checked=s.replies
  $('desktop').checked=s.desktop
  $('desktop').disabled=!s.enabled||!s.replies||!s.bridge
  $('errors').checked=s.errors
  $('errors').disabled=!s.enabled
  $('bridge').textContent=s.bridge?'已连接续跑插件。只接收指定邮箱的回复。':'等待连接新版 Codex 续跑插件。'
  $('watch').textContent='跟踪中 '+s.watch+' 项'
  $('time').textContent=s.lastPoll?'最近收信检查 '+time(s.lastPoll):'有可回复邮件时开始检查'
  $('track').disabled=!s.enabled||!s.configured
  $('watchstatus').textContent='本地任务监控 '+s.watch+' 项 · 最近经 Magpie 收到任务 '+(s.lastSeen?time(s.lastSeen):'暂无')+'。只有通过本机 Magpie 路由的 Codex 主任务会自动通知。'
  message(Date.now()<until?notice:s.issue||(!s.enabled?'已暂停，新任务不会发送邮件。':''))
  const entries=s.items.map(j=>{
    const row=el('article','','entry'),body=el('div','')
    body.append(el('time',time(j.created)+' · '+types[j.kind]),el('div',j.title,'title'),el('div',(j.note||states[j.state])+(j.count?' · 附件 '+j.count:'')+(j.skipped?' · 跳过 '+j.skipped:''),'note'))
    row.append(body,el('span',execution[j.execution]||states[j.state],['error','bad'].includes(j.state)||['review','busy','skipped'].includes(j.execution)?'tag warn':'tag'))
    return row
  })
  if(!entries.length){const empty=el('div','任务结束或出现提问时，投递记录会显示在这里。');empty.id='blank';entries.push(empty)}
  $('history').replaceChildren(...entries)
}
async function api(action='status',data={}){
  if(busy)return
  busy=true
  try{
    const r=await fetch('/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Mail-UI':key},body:JSON.stringify(data)})
    if(r.status===403){location.reload();return}
    const x=await r.json()
    if(!r.ok)throw Error(x.error)
    if(action==='poll'){notice='已安排检查，稍后自动更新。';until=Date.now()+4000}
    if(action==='track'){notice='已补登记 '+x.tracked+' 个最近会话，任务完成或中止后会投递邮件。';until=Date.now()+6000}
    render(x)
  }catch(e){message(e.message);notice=e.message;until=Date.now()+7000}
  finally{busy=false}
}
$('power').onclick=()=>api('settings',{enabled:!s.enabled})
$('setup').onclick=()=>api('setup')
$('poll').onclick=()=>api('poll')
$('test').onclick=()=>api('test')
$('track').onclick=()=>api('track')
for(const k of ['attachments','replies','desktop','errors'])$(k).onchange=()=>api('settings',{[k]:$(k).checked})
api()
setInterval(()=>{if(!document.hidden)api()},4000)
