const $=id=>document.getElementById(id)
const key=document.querySelector('meta[name=instance]').content
document.documentElement.classList.toggle('dark',new URLSearchParams(location.search).get('theme')==='dark')
const types={projects:'项目清单',projectInfo:'项目通知',test:'连接测试',done:'任务简报',ask:'等待回复',desktop:'桌面提问',live:'等待回答',notice:'本机处理',error:'任务报错',stopped:'任务已中止'}
const states={out:'待发送',sending:'发送中',sent:'已发送',deferred:'等待原轮次',accepted:'已收回复',bad:'请重新回复',expired:'已关闭',error:'需检查',delivered:'已投递'}
const execution={queued:'回信已排队',busy:'等待投递',starting:'核对会话',submitted:'待桌面确认',watch:'桌面执行中',running:'已启动',waiting:'等待额度',stopping:'正在停止',review:'续跑需检查',skipped:'已跳过',cancelled:'已取消',done:'续跑完成'}
const time=n=>new Date(n).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})
const el=(tag,text,css='')=>{const n=document.createElement(tag);n.textContent=text;n.className=css;return n}
let s,busy=false,notice='',until=0,recoveries=[],pendingSettings
function message(t){$('alert').hidden=!t;$('alert').textContent=t}
function render(x){
  if(!s || $('deviceId').value===s.deviceId || $('deviceId').value.trim()===x.deviceId)$('deviceId').value=x.deviceId
  s=x
  $('deviceId').disabled=false
  $('saveId').disabled=$('deviceId').value.trim()===s.deviceId
  $('projects').checked=s.projects
  $('projects').disabled=!s.enabled||!s.replies||!s.projectReady
  $('projectHelp').textContent=s.projectReady?'发邮件问“哪些项目可以新建聊天？”，或在前面加【'+s.deviceId+'】只问这台电脑。回复清单中的序号和任务即可。':'请安装 Codex 续跑 0.1.9 或更新版本。'
  $('power').disabled=false
  $('power').textContent=s.enabled?'暂停邮件':'启用邮件'
  $('power').className=s.enabled?'':'primary'
  $('from').textContent=s.user||'尚未设置'
  $('to').textContent=s.to||'尚未设置'
  $('test').disabled=!s.enabled||!s.user
  $('poll').disabled=!s.enabled||!s.replies
  $('attachments').checked=s.attachments
  $('attachmentMiB').value=String(s.attachmentMiB)
  $('splitAttachments').checked=s.splitAttachments
  $('attachmentMiB').disabled=$('splitAttachments').disabled=!s.attachments
  $('replies').checked=s.replies
  $('desktop').checked=s.desktop
  $('desktop').disabled=!s.enabled||!s.replies||!s.bridge
  $('errors').checked=s.errors
  $('errors').disabled=!s.enabled
  $('bridge').textContent=!s.bridge?'等待连接新版 Codex 续跑插件。':s.smartDelivery?'已连接续跑插件。只接收指定邮箱的回复。':'当前续跑插件仅支持旧版投递，请升级到 0.1.8 或更高版本。'
  $('watch').textContent='跟踪中 '+s.watch+' 项'
  $('time').textContent=s.lastPoll?'最近收信检查 '+time(s.lastPoll):s.projects?'等待收信检查':'有可回复邮件时开始检查'
  $('track').disabled=!s.enabled||!s.configured
  $('watchstatus').textContent='本地任务监控 '+s.watch+' 项 · 最近经 Magpie 收到任务 '+(s.lastSeen?time(s.lastSeen):'暂无')+'。自动通知网关跟踪的 Codex 主任务和续跑插件确认的新轮次。'
  message(Date.now()<until?notice:s.issue||(!s.enabled?'已暂停，新任务不会发送邮件。':''))
  const entries=s.items.map(j=>{
    const row=el('article','','entry'),body=el('div','')
    body.append(el('time',time(j.created)+' · '+types[j.kind]),el('div',j.title,'title'),el('div',(j.note||states[j.state])+(j.count?' · 附件 '+j.count:'')+(j.skipped?' · 跳过 '+j.skipped:''),'note'))
    if(j.partsTotal)body.append(el('div','另行压缩 '+j.packed+' 个文件 · 服务器已确认 '+j.partsSent+'/'+j.partsTotal+' 封','note'))
    if(j.partError)body.append(el('div',j.partError+'。请核对收件箱，缺卷时无法解压。','note reasons'))
    if(j.skipSummary)body.append(el('div','未附上：'+j.skipSummary,'note reasons'))
    row.append(body,el('span',execution[j.execution]||states[j.state],j.partError||['error','bad'].includes(j.state)||['review','busy','skipped'].includes(j.execution)?'tag warn':'tag'))
    return row
  })
  if(!entries.length){const empty=el('div','任务结束或出现提问时，投递记录会显示在这里。');empty.id='blank';entries.push(empty)}
  $('history').replaceChildren(...entries)
  $('recoveries').replaceChildren(...recoveries.map(j=>{
    const row=el('article','','entry'),body=el('div','')
    body.append(el('time',time(j.ended)+' · 可补发完成简报'),el('div',j.title,'title'))
    const button=el('button','补发简报')
    button.onclick=()=>api('recover',{thread:j.thread,turn:j.turn})
    row.append(body,button)
    return row
  }))
}
async function api(action='status',data={}){
  if(busy){
    if(action==='settings')pendingSettings={...pendingSettings,...data}
    return
  }
  busy=true
  try{
    const r=await fetch('/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Mail-UI':key},body:JSON.stringify(data)})
    if(r.status===403){location.reload();return}
    const x=await r.json()
    if(!r.ok)throw Error(x.error)
    if(action==='settings' && data.deviceId){notice='电脑 ID 已更新为 '+x.deviceId;until=Date.now()+5000}
    if(action==='poll'){notice='已安排检查，稍后自动更新。';until=Date.now()+4000}
    if(action==='track'){notice='已补登记 '+x.tracked+' 个最近会话，任务完成或中止后会投递邮件。';until=Date.now()+6000}
    if(action==='recoveries'){recoveries=x.recoveries||[];notice='找到 '+recoveries.length+' 个最近自然完成且尚无邮件记录的轮次。逐条选择补发。';until=Date.now()+6000}
    if(action==='recover'){
      recoveries=recoveries.filter(j=>j.thread!==data.thread||j.turn!==data.turn)
      const labels={queued:'已加入邮件发送队列',existing:'该轮已有简报记录',stale:'该轮已变化或超出 24 小时范围',missing:'没有找到当前会话记录',local:'该轮需要在本机处理'}
      notice=labels[x.result]||'无法为该轮补发简报';until=Date.now()+6000
    }
    render(x)
  }catch(e){message(e.message);notice=e.message;until=Date.now()+7000}
  finally{
    busy=false
    if(pendingSettings){
      const changes=pendingSettings
      pendingSettings=null
      void api('settings',changes)
    }
  }
}
$('power').onclick=()=>api('settings',{enabled:!s.enabled})
$('setup').onclick=()=>api('setup')
$('poll').onclick=()=>api('poll')
$('test').onclick=()=>api('test')
$('track').onclick=()=>api('recoveries')
$('attachmentMiB').onchange=()=>api('settings',{attachmentMiB:Number($('attachmentMiB').value)})
$('deviceId').oninput=()=>{$('saveId').disabled=$('deviceId').value.trim()===s.deviceId}
$('saveId').onclick=()=>api('settings',{deviceId:$('deviceId').value.trim()})
$('deviceId').onkeydown=e=>{if(e.key==='Enter')$('saveId').click()}
for(const k of ['attachments','splitAttachments','replies','desktop','errors','projects'])$(k).onchange=()=>api('settings',{[k]:$(k).checked})
api()
setInterval(()=>{if(!document.hidden)api()},4000)
