import {expect,test,afterEach} from 'bun:test'
import {Mail} from '../lib/engine.mjs'
import {inquiry,selection} from '../lib/projects.mjs'
import {summary} from '../lib/rollout.mjs'
import {artifacts,answers,normalize,inspect,cleanText,threadLabel,errorSummary,recentThreads,locate} from '../lib/rollout.mjs'
import {Database} from 'bun:sqlite'
import {onRequest} from '../observe.hooks.mjs'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,appendFileSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const slot=Symbol.for('magpie.codex.mail.v1')
afterEach(()=>delete globalThis[slot])
const qs=[{id:'color',question:'选哪种颜色？',options:[{label:'蓝'},{label:'红'}]}]
const now=Date.now()
function fixture(){
  const f={now,submitted:[],sent:[],answers:[],saved:{enabled:true,replies:true,attachments:true,watch:{},items:[]}}
  const db={save:x=>f.saved=structuredClone(x),load:()=>structuredClone(f.saved)}
  f.s={main:true,thread:randomUUID(),turn:randomUUID(),start:now-5000,end:now,status:'done',final:'已完成 [成果](result.pdf)',questions:[],title:'test'}
  const api={now:()=>f.now,revision:()=>1,locate:id=>id,inspect:()=>f.s,threadLabel:()=>f.label||'文档 · 进度通报',resume:()=>({mailFollowup:(...args)=>{f.submitted.push(args);return 'queued'}}),
    request:async p=>{
      if(p.op==='info')return {identity:'test',cursor:[1,0]}
      if(p.op==='send'){f.sent.push(p.job);return {ok:true,attachments:1}}
      if(p.op==='poll')return {answers:f.answers,cursor:[1,1]}
    }}
  f.restart=()=>f.mail=new Mail(db,api)
  f.restart()
  f.tick=async()=>{await f.mail.tick();await Bun.sleep(2)}
  return f
}
test('project questions are separate from task input and require a menu selection',()=>{
  for(const text of ['请问哪些项目可以新建聊天？','我能在哪些项目里开新会话','有哪些项目能够新建聊天？','当前有哪些项目？','我想先询问一下哪些项目能够新建聊天'])
    expect(inquiry(text)).toEqual({device:''})
  expect(inquiry('【办公电脑】有哪些项目？')).toEqual({device:'办公电脑'})
  for(const text of ['1 帮我检查项目','帮我看看项目代码','哪些项目有错误？','查询项目\n另外再做一件事'])expect(inquiry(text)).toBeNull()
  const rows=[{name:'同名'},{name:'同名'},{name:'工作'}]
  expect(selection('2 修复页面\n请修改标题',rows)).toEqual({row:rows[1],title:'修复页面',text:'请修改标题'})
  expect(selection('工作\n检查项目',rows).row).toBe(rows[2])
  for(const text of ['0 hello','4 hello','同名\nhello','D:/other\nhello','1'])expect(selection(text,rows)).toBeNull()
})
test('project inquiries work without a pending email, bind the chosen row and reject replay',async()=>{
  const f=fixture(),created=[]
  const rows=[{name:'工作',id:randomUUID(),cwd:'D:/private/path'}]
  f.mail.api.resume=()=>({projectList:async()=>rows,projectTask:(...args)=>created.push(args)})
  f.mail.set({deviceId:'工作电脑'})
  await f.mail.config()
  f.answers=[{uid:1,inquiry:true,subject:'【别的电脑】有哪些项目？'}]
  await f.mail.poll();expect(f.mail.s.items).toHaveLength(0)
  f.answers=[{uid:2,inquiry:true,text:'哪些项目可以新建聊天？'}]
  await f.mail.poll();await f.tick()
  expect(f.sent[0].kind).toBe('projects')
  expect(f.sent[0].deviceId).toBe('工作电脑')
  expect(JSON.stringify(f.sent[0])).not.toContain('D:/private')
  const reply={token:f.sent[0].token,text:'1 检查进度'}
  f.answers=[reply,reply]
  await f.mail.poll();await f.mail.poll()
  expect(created).toHaveLength(1)
  expect(created[0][0]).toEqual(rows[0]);expect(created[0][2]).toBe('检查进度')
  expect(f.mail.s.items[0].choices).toBeUndefined()
  expect(f.mail.s.items[0].token).toBeUndefined()
})
test('device identifiers survive restarts and invalidate menus without invalidating regular tasks',async()=>{
  const f=fixture()
  const old=f.mail.view().deviceId
  expect(old).toMatch(/^PC-[0-9A-F]{8}$/)
  f.restart();expect(f.mail.view().deviceId).toBe(old)
  await f.mail.config()
  for(const id of ['','a\nb','[a]','a'.repeat(33)])expect(()=>f.mail.set({deviceId:id})).toThrow()
  f.mail.api.resume=()=>({projectList:async()=>[{name:'项目',id:randomUUID()}]})
  await f.mail.projectMenu('menu')
  const scope=f.mail.s.replyScope
  f.mail.set({deviceId:'台式机'})
  expect(f.mail.s.items[0].state).toBe('expired')
  expect(f.mail.s.replyScope).toBe(scope)
  f.restart();expect(f.mail.view().deviceId).toBe('台式机')
})
test('code blocks keep indentation, backticks and operators while credentials stay hidden',()=>{
  const code='    # note\n    print(x ** 2)\n    console.log(\x60hi\x60)'
  const final='a'.repeat(6900)+'\n\x60\x60\x60python\n'+code+'\npassword="HIDE_ME"\n\x60\x60\x60\n-----BEGIN PRIVATE KEY-----\nHIDE_ME\n-----END PRIVATE KEY-----'
  const body=summary({final,start:0,end:5000})
  expect(body).toContain(code);expect(body).not.toContain('HIDE_ME')
  expect(body).not.toContain('代码见原会话')
})
test('resume turn registration survives restart, stale history and a fast completion without a gateway hook',async()=>{
  const f=fixture(),thread=f.s.thread,turn=randomUUID()
  await f.mail.config()
  f.mail.followTurn(thread,turn)
  f.mail.followTurn(thread,turn)
  expect(f.saved.watch[thread].targets).toHaveProperty(turn)
  f.restart()
  await f.tick()
  expect(f.sent).toHaveLength(0)
  f.s.turn=turn
  f.s.end=now-10000;f.s.start=now-12000
  f.s.partial=true
  await f.tick();expect(f.sent).toHaveLength(0)
  f.s.partial=false
  await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]).toMatchObject({thread,turn,kind:'done',paths:['result.pdf'],acceptReplies:true})
  f.mail.followTurn(thread,turn)
  f.mail.watch(thread);await f.tick();await f.tick()
  expect(f.sent).toHaveLength(1)
})
test('only the explicitly resumed turn is mailed when the user already sent an adjustment',async()=>{
  const f=fixture(),prior={...f.s},older={...f.s,turn:randomUUID()}
  f.s.turn=randomUUID()
  f.mail.api.inspect=(_file,_id,_cache,previous)=>{previous?.(older);previous?.(prior);return f.s}
  await f.mail.config()
  f.mail.followTurn(prior.thread,prior.turn)
  await f.tick();await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]).toMatchObject({turn:prior.turn,obsolete:true,acceptReplies:false})
  expect(f.mail.view().watch).toBe(0)
})
test('resume and gateway observations deduplicate; paused mail and account changes drop pending results',async()=>{
  for(const mode of ['both','pause','change']){
    const f=fixture()
    await f.mail.config()
    f.mail.followTurn(f.s.thread,f.s.turn)
    if(mode==='both')f.mail.watch(f.s.thread)
    if(mode==='pause'){
      f.mail.set({enabled:false})
      f.mail.followTurn(f.s.thread,f.s.turn)
      f.mail.set({enabled:true})
    }
    if(mode==='change'){
      f.mail.api.revision=()=>2
      const request=f.mail.api.request
      f.mail.api.request=async p=>p.op==='info'?{identity:'new',cursor:[2,0]}:request(p)
    }
    await f.tick();await f.tick()
    expect(f.sent).toHaveLength(mode==='both'?1:0)
    expect(f.mail.view().watch).toBe(0)
  }
})
test('overlapping resumed turns preserve individual outcomes without sending unrelated failures',async()=>{
  const f=fixture(),a={...f.s,turn:randomUUID(),status:'failed',error:{message:'demo'}},b={...f.s,turn:randomUUID()}
  f.mail.api.inspect=(_file,_id,_cache,previous)=>{previous?.({...a,turn:randomUUID()});previous?.(a);previous?.(b);return f.s}
  await f.mail.config()
  f.mail.followTurn(a.thread,a.turn)
  f.mail.followTurn(b.thread,b.turn)
  f.mail.followTurn(f.s.thread,f.s.turn)
  await f.tick();await f.tick();await f.tick()
  expect(f.sent.map(x=>[x.kind,x.turn])).toEqual([['error',a.turn],['done',b.turn],['done',f.s.turn]])
})
test('attachment preferences are opt-in, validated and passed to the mail worker',async()=>{
  const f=fixture()
  expect(f.mail.view()).toMatchObject({attachmentMiB:12,splitAttachments:false})
  f.mail.set({attachmentMiB:20,splitAttachments:true})
  f.mail.set({attachmentMiB:99,splitAttachments:'false'})
  f.restart()
  expect(f.mail.view()).toMatchObject({attachmentMiB:20,splitAttachments:true})
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent[0]).toMatchObject({attachmentMiB:20,splitAttachments:true,paths:['result.pdf']})
  f.mail.set({attachments:false})
  f.s.turn=randomUUID()
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent[1]).toMatchObject({splitAttachments:false,paths:[]})
})
test('reply during upload runs once and a later part error survives the reply and restart',async()=>{
  const f=fixture(),request=f.mail.api.request
  f.mail.set({splitAttachments:true})
  let finish,sends=0
  const ack={ok:true,attachments:0,partsSent:0,partsTotal:3,packed:1}
  f.mail.api.request=async(p,progress)=>{
    if(p.op!=='send')return request(p)
    sends++
    f.answers=[{token:p.job.token,text:'继续'}]
    progress(ack)
    return new Promise(resolve=>{finish=resolve})
  }
  f.mail.watch(f.s.thread);await f.tick();await f.tick();await f.tick()
  expect(f.submitted).toHaveLength(1)
  expect(f.mail.view().items[0]).toMatchObject({state:'accepted',partsSent:0,partsTotal:3})
  finish({...ack,partsSent:1,partError:'发送中断'})
  await Bun.sleep(5);await f.tick()
  f.restart();await f.tick()
  expect(f.mail.view().items[0]).toMatchObject({state:'accepted',partsSent:1,partsTotal:3,partError:'发送中断'})
  expect(f.submitted).toHaveLength(1)
  expect(sends).toBe(1)
})
test('disabling split transfers cancels the worker without invalidating a confirmed summary',async()=>{
  const f=fixture(),request=f.mail.api.request
  f.mail.set({splitAttachments:true})
  let stopped=false
  f.mail.api.request=async(p,progress,signal)=>{
    if(p.op!=='send')return request(p)
    const ack={ok:true,attachments:0,partsSent:1,partsTotal:2,packed:1}
    progress(ack)
    return new Promise(resolve=>signal.addEventListener('abort',()=>{
      stopped=true
      resolve({...ack,partError:'发送中断'})
    }))
  }
  f.mail.watch(f.s.thread);await f.tick()
  f.mail.set({splitAttachments:false});await f.tick()
  expect(stopped).toBeTrue()
  expect(f.mail.view().items[0]).toMatchObject({state:'sent',partsSent:1,partError:'发送中断'})
  expect(f.mail.s.items[0].token).toBeTruthy()
})
test('a restart between parts preserves the summary without resending the archive',async()=>{
  const f=fixture()
  f.mail.watch(f.s.thread);await f.tick()
  Object.assign(f.saved.items[0],{partsTotal:3,partsSent:2,packed:1})
  f.restart();await f.tick()
  expect(f.mail.view().items[0].partError).toContain('未确认')
  expect(f.sent).toHaveLength(1)
})
test('desktop delivery defaults on for settings without a desktop preference and requires enabled replies',async()=>{
  const f=fixture()
  expect(f.mail.view().desktop).toBeTrue()
  expect(f.saved.desktop).toBeTrue()
  expect(f.mail.desktopOn()).toBeFalse()
  await f.mail.config()
  expect(f.mail.desktopOn()).toBeTrue()
  f.mail.set({replies:false})
  expect(f.mail.desktopOn()).toBeFalse()
  f.mail.set({replies:true,enabled:false})
  expect(f.mail.desktopOn()).toBeFalse()
})
test('an explicit desktop delivery preference survives restarts',async()=>{
  const f=fixture()
  for(const desktop of [false,true]){
    f.mail.set({desktop})
    f.restart()
    await f.mail.config()
    expect(f.mail.view().desktop).toBe(desktop)
    expect(f.mail.desktopOn()).toBe(desktop)
  }
})
test('use the current sidebar name, only the final folder, never raw prompts or IDs',()=>{
  const home=mkdtempSync(join(tmpdir(),'mail-titles-')),id=randomUUID()
  const db=new Database(join(home,'state_5.sqlite'),{create:true})
  try{
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT)')
    db.query('INSERT INTO threads VALUES(?,?,?,?)').run(id,'设计小车电路','private first prompt','D:\\实验\\小车')
    expect(threadLabel(id,undefined,home)).toBe('小车 · 设计小车电路')
    db.query('UPDATE threads SET name=?').run('更新设计\r\n图纸')
    expect(threadLabel(id,'D:/实验/新项目/',home)).toBe('新项目 · 更新设计 图纸')
    db.exec('UPDATE threads SET name=NULL')
    expect(threadLabel(id,null,home)).toBe('小车 · 未命名聊天')
    writeFileSync(join(home,'session_index.jsonl'),[
      {id,thread_name:'旧名称'},{id,thread_name:'电路复查'},{id:randomUUID(),thread_name:'另一任务'}
    ].map(x=>JSON.stringify(x)).join('\n')+'\n{')
    expect(threadLabel(id,undefined,home)).toBe('小车 · 电路复查')
  }finally{db.close();rmSync(home,{recursive:true,force:true})}
})
test('recent recovery lists only unarchived Codex threads from the last day',()=>{
  const home=mkdtempSync(join(tmpdir(),'mail-recent-')),db=new Database(join(home,'state_5.sqlite'),{create:true})
  const ids=[randomUUID(),randomUUID(),randomUUID()]
  try{
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,cwd TEXT,updated_at_ms INTEGER,archived INTEGER DEFAULT 0)')
    const q=db.query('INSERT INTO threads VALUES(?,?,?,?,?)')
    q.run(ids[0],'new','D:/p',now-60000,0)
    q.run(ids[1],'old','D:/p',now-25*3600000,0)
    q.run(ids[2],'archived','D:/p',now-30000,1)
    expect(recentThreads(home,now,24)).toEqual([ids[0]])
  }finally{db.close();rmSync(home,{recursive:true,force:true})}
})
test('locates the current rotated rollout and resets cached state when files change',()=>{
  const root=mkdtempSync(join(tmpdir(),'mail-rotated-')),id=randomUUID(),oldTurn=randomUUID(),newTurn=randomUUID()
  const folder=join(root,'sessions','2026','12','18');mkdirSync(folder,{recursive:true})
  const old=join(folder,'rollout-2026-12-18T00-00-00-'+id+'.jsonl')
  const next=join(folder,'rollout-2026-12-18T01-00-00-'+id+'_'+randomUUID()+'.jsonl')
  const event=(type,payload)=>JSON.stringify({type,timestamp:new Date().toISOString(),payload})+'\n'
  const session=event('session_meta',{id,source:'vscode',cwd:root})
  const db=new Database(join(root,'state_5.sqlite'),{create:true})
  try{
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER)')
    db.query('INSERT INTO threads VALUES(?,?,?)').run(id,old,0)
    writeFileSync(old,session+event('event_msg',{type:'task_started',turn_id:oldTurn})+event('event_msg',{type:'turn_aborted',turn_id:oldTurn}))
    writeFileSync(next,session+event('event_msg',{type:'task_started',turn_id:newTurn})+event('event_msg',{type:'task_complete',turn_id:newTurn,last_agent_message:'自然结束'}))
    const previous=inspect(locate(id,root),id)
    expect(previous.status).toBe('stopped')
    db.query('UPDATE threads SET rollout_path=?').run(next)
    expect(locate(id,root)).toBe(realpathSync.native(next))
    const current=inspect(locate(id,root),id,previous)
    expect(current.status).toBe('done');expect(current.turn).toBe(newTurn);expect(current.final).toBe('自然结束')
    db.query('UPDATE threads SET archived=1').run()
    expect(locate(id,root)).toBeUndefined()
  }finally{db.close();rmSync(root,{recursive:true,force:true})}
})
test('failed model capacity creates one non-reply error notification',async()=>{
  const f=fixture()
  f.s.status='failed';f.s.error={codex_error_info:'server_overloaded',message:'Selected model is at capacity. Please try a different model.'}
  f.mail.watch(f.s.thread);await f.tick();await f.tick()
  expect(errorSummary(f.s)).toContain('Selected model is at capacity')
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].kind).toBe('error')
  expect(f.sent[0].acceptReplies).toBeFalse()
  expect(f.mail.s.items[0].state).toBe('delivered')
  expect(f.mail.s.items[0].title).toContain('文档')
  f.mail.set({errors:false})
  f.s.turn=randomUUID();f.s.start=now;f.s.end=now;f.s.status='failed';f.s.error={codex_error_info:'server_overloaded',message:'capacity'}
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent).toHaveLength(1)
})
test('manual abort sends a status notice distinct from a completion summary',async()=>{
  const f=fixture();f.s.status='stopped';f.s.end=now
  f.mail.watch(f.s.thread);await f.tick();await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].kind).toBe('stopped')
  expect(f.sent[0].acceptReplies).toBeFalse()
  expect(f.sent[0].body).toContain('没有记录任务完成')
})
test('rollout parser preserves a server capacity error for the mail notice',()=>{
  const root=mkdtempSync(join(tmpdir(),'mail-error-rollout-')),path=join(root,'test.jsonl'),id=randomUUID(),turn_id=randomUUID()
  const line=(type,payload)=>JSON.stringify({type,timestamp:new Date().toISOString(),payload})+'\n'
  try{
    writeFileSync(path,line('session_meta',{id,source:'vscode',cwd:root})+line('event_msg',{type:'task_started',turn_id})+
      line('event_msg',{type:'task_complete',turn_id,error:{codex_error_info:'server_overloaded',message:'Selected model is at capacity. Please try a different model.'}}))
    const s=inspect(path,id)
    expect(s.status).toBe('failed')
    expect(s.error.codex_error_info).toBe('server_overloaded')
    expect(errorSummary(s)).toContain('Selected model is at capacity')
  }finally{rmSync(root,{recursive:true,force:true})}
})
test('finish, desktop and live questions, local notices, history use readable titles',async()=>{
  const f=fixture()
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent[0].body).not.toContain(f.s.thread.slice(-8))
  f.s.turn=randomUUID();f.s.status='active';f.s.questions=[{id:'Q',at:now,qs:normalize(qs)}]
  f.mail.watch(f.s.thread);f.now+=5000;await f.tick()
  f.mail.ask({threadId:f.s.thread,turnId:f.s.turn,requestId:1,questions:qs},()=>{})
  f.mail.localNotice(f.s.thread,f.s.turn,2)
  f.label='文档 · 修改后的聊天名'
  await f.tick();await f.tick()
  expect(f.sent.map(j=>j.kind)).toEqual(['done','desktop','live','notice'])
  expect(f.sent.map(j=>j.title)).toEqual(['文档 · 进度通报','文档 · 进度通报',f.label,f.label])
  f.saved.items[0].title='文档 · abcdef12'
  f.restart()
  expect(f.mail.s.items[0].title).toBe(f.label)
})
test('deduplicates final and replay, accepts only once after restart',async()=>{
  const f=fixture(),{thread}=f.s
  f.mail.watch(thread);await f.tick();f.mail.watch(thread);await f.tick()
  expect(f.sent.length).toBe(1);expect(f.sent[0].paths).toEqual(['result.pdf'])
  f.restart();await f.mail.config()
  const token=f.mail.s.items[0].token
  f.answers=[{token,text:'继续'},{token,text:'重复'}]
  await f.mail.poll();await f.tick();await f.tick()
  expect(f.submitted.length).toBe(1);expect(f.submitted[0].slice(0,3)).toEqual([thread,f.s.turn,'继续'])
  expect(JSON.stringify(f.mail.view())).not.toContain(token)
  expect(JSON.stringify(f.saved)).not.toContain('重复')
})
test('attachment explanations survive a restart without retaining file paths',async()=>{
  const f=fixture()
  const request=f.mail.api.request
  f.mail.api.request=async p=>p.op==='send'?{ok:true,attachments:0,skipped:1,skipSummary:'找不到文件 × 1'}:request(p)
  f.mail.watch(f.s.thread);await f.tick();await f.tick();f.restart()
  expect(f.mail.view().items[0]).toMatchObject({skipped:1,count:0,skipSummary:'找不到文件 × 1'})
  expect(f.saved.items[0].paths).toBeUndefined()
  expect(JSON.stringify(f.mail.view())).not.toContain('result.pdf')
})
test('a completion following a mail reply is watched without a gateway request',async()=>{
  const f=fixture(),oldTurn=f.s.turn
  f.mail.watch(f.s.thread)
  await f.tick();await f.tick()
  const j=f.mail.s.items.find(x=>x.kind==='done')
  expect(j.state).toBe('sent')
  f.mail.accept(j,'继续下一步')
  await f.tick()
  expect(f.submitted).toHaveLength(1)
  expect(f.mail.s.watch[f.s.thread]).toBeDefined()
  f.now+=5000
  f.s.turn=randomUUID();f.s.status='done';f.s.start=f.now-6000;f.s.end=f.now
  f.s.final='新一轮也已完成'
  await f.tick();await f.tick()
  const next=f.mail.s.items.find(x=>x.turn===f.s.turn)
  expect(next?.kind).toBe('done')
  expect(next?.state).toBe('sent')
  expect(next?.body).toBeUndefined()
  expect(oldTurn).not.toBe(f.s.turn)
})
test('never starts a stopped or newer turn and ignores old mail',async()=>{
  for(const mode of ['failed','stopped','different','expired']){
    const f=fixture();f.mail.watch(f.s.thread);await f.tick()
    const j=f.mail.s.items[0]
    if(mode==='different')f.s.turn=randomUUID()
    else if(mode==='expired')f.now+=49*3600000
    else f.s.status=mode
    f.mail.accept(j,'go');await f.tick()
    expect(f.submitted).toHaveLength(0);expect(j.state).toBe('expired')
  }
})
test('blocked tool questions require explicit corresponding answers and stop on resolution',async()=>{
  const f=fixture();await f.mail.config()
  const a=[],b=[]
  const p={requestId:1,threadId:f.s.thread,turnId:f.s.turn,questions:qs}
  expect(f.mail.ask(p,r=>a.push(r))).toBeTrue()
  expect(f.mail.ask({...p,threadId:randomUUID(),turnId:randomUUID()},r=>b.push(r))).toBeTrue()
  await f.tick();await f.tick()
  const [j,k]=f.mail.s.items
  f.mail.accept(k,'2');f.mail.accept(k,'1')
  expect(b[0].color.answers).toEqual(['红']);expect(b.length).toBe(1)
  expect(a).toHaveLength(0)
  f.mail.resolved(p.threadId,1);f.mail.accept(j,'1');expect(a).toHaveLength(0)
  expect(f.mail.ask({...p,questions:[{question:'Input code',isSecret:true}]},()=>{})).toBeFalse()
})
test('only an open asynchronous desktop question uses smart delivery during its own live turn',async()=>{
  for(const mode of ['active','closed','sync','disabled','stale']){
    const f=fixture()
    const queue=f.mail.api.resume()
    queue.smartDelivery=true;f.mail.api.resume=()=>queue
    f.s.status='active';f.s.questions=[{id:'Q',at:now,qs,async:mode!=='sync'}]
    f.mail.watch(f.s.thread);f.now+=5000;await f.tick()
    expect(f.mail.view().smartDelivery).toBeTrue()
    const j=f.mail.s.items[0]
    if(mode==='disabled')f.mail.set({desktop:false})
    if(mode==='closed')f.s.questions[0].closed=true
    if(mode==='stale')f.s.turn=randomUUID()
    expect(f.mail.questionOpen(j.thread,j.turn,'Q')).toBe(['active','disabled'].includes(mode))
    f.mail.accept(j,'选蓝色');await f.tick();await f.tick()
    expect(f.submitted.length).toBe(mode==='active'?1:0)
    if(mode==='active')expect(f.submitted[0][6]).toBe('Q')
  }
})
test('desktop question defers to turn end and expires on manual response',async()=>{
  for(const closed of [true,false]){
    const f=fixture()
    f.s.status='active';f.s.questions=[{id:'Q',at:now,qs}]
    f.mail.watch(f.s.thread);f.now+=5000;await f.tick()
    const j=f.mail.s.items[0]
    expect(j.kind).toBe('desktop');f.mail.accept(j,'选蓝色');await f.tick()
    expect(f.submitted).toHaveLength(0)
    f.s.questions[0].closed=closed;f.s.status='done';f.s.end=f.now;await f.tick()
    expect(f.submitted.length).toBe(closed?0:1)
  }
})
test('main local Codex gateway traffic only, request unchanged',async()=>{
  const f=fixture();globalThis[slot]=f.mail
  const ctx={session:f.s.thread,agent:'codex',origin:'local'}
  for(const x of [{agent:'other'},{origin:'gateway-key'},{origin:'remote'},{kind:'subagent'},{session:'../'}])onRequest({},{...ctx,...x})
  expect(f.mail.view().watch).toBe(0)
  expect(onRequest({input:'PRIVATE'},ctx)).toBeUndefined()
  expect(f.mail.view().watch).toBe(1)
  expect(JSON.stringify(f.saved)).not.toContain('PRIVATE')
})
test('gateway tasks seen before first mailbox setup remain watched and send after setup',async()=>{
  const f=fixture(),id=f.s.thread
  let ready=false
  f.mail.api.revision=()=>ready?1:0
  f.mail.user=null;f.mail.lastRev=-1
  const db={load:()=>structuredClone(f.saved),save:x=>f.saved=structuredClone(x)}
  f.mail=new Mail(db,{...f.mail.api,revision:()=>ready?1:0})
  globalThis[slot]=f.mail
  onRequest({}, {agent:'codex',origin:'local',session:id})
  await f.tick()
  expect(f.mail.s.watch[id]).toBeDefined()
  expect(f.mail.user).toBeNull()
  ready=true
  await f.tick();await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].kind).toBe('done')
  expect(f.mail.s.items[0].state).toBe('sent')
})
test('explicit recovery scans only recent unfinished or completed main tasks once',async()=>{
  const f=fixture(),other=randomUUID(),third=randomUUID()
  const id=f.s.thread
  f.mail.api.recentThreads=()=>[id,other,third]
  const seen=new Map([[id,{...f.s,thread:id}],[other,{...f.s,thread:other,turn:randomUUID(),status:'done',end:f.now,start:f.now-1000}],[third,{...f.s,thread:third,turn:randomUUID(),main:false}]])
  f.mail.api.inspect=thread=>seen.get(thread)
  expect(await f.mail.trackRecent()).toBe(2)
  await f.tick();await f.tick()
  expect(f.sent.filter(x=>x.kind==='done')).toHaveLength(2)
  f.mail.api.recentThreads=()=>[other]
  expect(await f.mail.trackRecent()).toBe(0)
})
test('recovery finds a natural completion before the latest active turn in a rotated rollout',async()=>{
  const f=fixture(),root=mkdtempSync(join(tmpdir(),'mail-recover-rollout-')),id=f.s.thread
  const file=join(root,'rollout.jsonl'),priorTurn=randomUUID(),currentTurn=randomUUID()
  const line=(type,payload)=>JSON.stringify({type,timestamp:new Date(f.now-5000).toISOString(),payload})+'\n'
  try{
    writeFileSync(file,line('session_meta',{id,source:'vscode',cwd:root})+
      line('event_msg',{type:'task_started',turn_id:priorTurn})+
      JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{text:'前一项已自然完成'}]}})+'\n'+
      line('event_msg',{type:'task_complete',turn_id:priorTurn,last_agent_message:'前一项已自然完成'})+
      line('event_msg',{type:'task_started',turn_id:currentTurn}))
    f.mail.api.recentThreads=()=>[id]
    f.mail.api.locate=()=>file
    f.mail.api.inspect=inspect
    expect(await f.mail.trackRecent()).toBe(1)
    expect(f.mail.s.watch[id].since).toBe(f.now-24*3600000)
    await f.tick();await f.tick();await f.tick()
    const notification=f.mail.s.items.find(x=>x.turn===priorTurn && x.kind==='done')
    expect(notification).toBeDefined()
    expect(notification.obsolete).toBe(true)
    expect(notification.state).toBe('delivered')
    expect(f.sent.find(x=>x.kind==='done')?.body).toContain('前一项已自然完成')
    expect(f.mail.s.watch[id]).toBeDefined()
    expect(f.sent.filter(x=>x.turn===priorTurn)).toHaveLength(1)
  }finally{rmSync(root,{recursive:true,force:true})}
})
test('a natural completion candidate can be recovered once while a later turn is active',async()=>{
  const f=fixture(),completed=randomUUID();f.s.status='active'
  f.mail.api.recentThreads=()=>[f.s.thread]
  f.mail.api.inspect=(_path,thread,_prior,onPrevious)=>{onPrevious({...f.s,thread,turn:completed,status:'done',start:f.now-6000,end:f.now-1000,final:'先前的任务自然完成'});return {...f.s,thread}}
  const candidates=await f.mail.recoveryCandidates()
  expect(candidates.map(x=>x.turn)).toEqual([completed])
  expect(await f.mail.recoverCompletion(f.s.thread,completed)).toBe('queued')
  expect(await f.mail.recoverCompletion(f.s.thread,completed)).toBe('existing')
  await f.tick();await f.tick()
  const sent=f.sent.filter(x=>x.kind==='done')
  expect(sent).toHaveLength(1)
  expect(sent[0].body).toContain('先前的任务自然完成')
  expect(f.mail.s.watch[f.s.thread]).toBeDefined()
})
test('questions parse multi-row answers, sensitive questions and external URLs stay out',()=>{
  expect(normalize([{title:'请输入验证码'}])).toBeNull()
  expect(normalize([{question:'Secret',isSecret:true}])).toBeNull()
  const multi=normalize([...qs,{id:'note',question:'补充？'}])
  expect(answers(multi,'1. A\n2. 说明').note.answers).toEqual(['说明'])
  expect(answers(multi,'一行')).toBeNull()
  expect(artifacts('[文件](</D:/项目/文 件.pdf>) [网址](https://example.org) [图](./a.png)')).toEqual(['/D:/项目/文 件.pdf','./a.png'])
  const cited='[报告](D:/项目/报告(修订).pdf) [图](./图(1).png) [外部](https://example.org/a(b).pdf) :codex-file-citation{path="D:/项目/最终报告.pptx" purpose="output"} :codex-file-citation{path="D:/项目/源文件.docx" purpose="source"}'
  expect(artifacts(cited)).toEqual(['D:/项目/报告(修订).pdf','./图(1).png','D:/项目/最终报告.pptx'])
  expect(cleanText(cited)).toContain('文件见附件')
  expect(cleanText(cited)).not.toContain('D:/项目/最终报告.pptx')
  expect(cleanText('结果\nAPI_KEY=fake_key')).not.toContain('fake_key')
})
test('incremental desktop records handle async acknowledgement and manual answers',()=>{
  const root=mkdtempSync(join(tmpdir(),'mail-rollout-')),path=join(root,'test.jsonl'),id=randomUUID(),turn_id=randomUUID()
  const log=(type,payload)=>JSON.stringify({type,timestamp:new Date().toISOString(),payload})+'\n'
  try{
    writeFileSync(path,log('session_meta',{id,source:'vscode',cwd:root})+log('event_msg',{type:'task_started',turn_id})+
      log('response_item',{type:'function_call',name:'request_user_input_async',call_id:'call_1',arguments:JSON.stringify({questions:qs})})+
      log('response_item',{type:'function_call_output',call_id:'call_1',output:'{"accepted":true}'}))
    const s=inspect(path,id)
    expect(s.main).toBeTrue();expect(s.questions[0].closed).toBeFalsy()
    appendFileSync(path,log('response_item',{type:'message',role:'user',content:[{text:'<send_user_message_question_reply>call_1'}]})+log('event_msg',{type:'task_complete',turn_id,last_agent_message:'完成'}))
    inspect(path,id,s);expect(s.questions[0].closed).toBeTrue();expect(s.status).toBe('done')
  }finally{rmSync(root,{recursive:true,force:true})}
})
test('test reply never dispatches a task, disabling invalidates outstanding messages',async()=>{
  const f=fixture();await f.mail.config();f.mail.test();await f.tick();f.mail.accept(f.mail.s.items[0],'reply')
  expect(f.mail.s.items[0].state).toBe('accepted')
  f.mail.watch(f.s.thread);await f.tick();f.mail.set({replies:false});f.mail.accept(f.mail.s.items[1],'continue');await f.tick()
  expect(f.submitted).toHaveLength(0)
})
test('a sensitive closing question sends a local-only notice, never the original question',async()=>{
  const f=fixture()
  f.s.final='请提供验证码？'
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent[0].kind).toBe('notice')
  expect(f.sent[0].body).not.toContain('请提供验证码')
  expect(f.mail.s.items[0].state).toBe('delivered')
})
test('an immediate QQ response to a second notification cannot be lost in a concurrent poll',async()=>{
  const f=fixture()
  f.mail.watch(f.s.thread);await f.tick()
  const first=f.sent[0].token
  f.s.turn=randomUUID();f.s.thread=randomUUID()
  f.mail.watch(f.s.thread)
  let done
  const tokens=[]
  f.mail.api.request=async p=>{
    if(p.op==='send')return new Promise(res=>{done=res})
    tokens.push(p.tokens)
    return {answers:[],cursor:[1,2]}
  }
  await f.tick();await f.tick()
  expect(tokens).toHaveLength(0)
  done({ok:true});await Bun.sleep(5);await f.tick()
  expect(tokens).toEqual([[first,f.mail.s.items[1].token]])
})
test('unanswered rapid desktop questions accept option numbers and wait for a completed turn',async()=>{
  const f=fixture()
  f.s.questions=[{id:'Q',at:now,qs:normalize(qs),async:true}]
  f.mail.watch(f.s.thread);await f.tick()
  expect(f.sent[0].kind).toBe('desktop')
  f.mail.accept(f.mail.s.items[0],'2')
  await f.tick()
  expect(f.submitted[0][2]).toBe('红')
  expect(f.submitted[0][5]).toBe(now+48*3600000)
})
test('closely spaced turns keep both summaries and restrict replies to the current turn',async()=>{
  const f=fixture()
  const first={...f.s}
  f.s.turn=randomUUID()
  f.mail.api.inspect=(path,id,prior,previous)=>{previous?.(first);return f.s}
  f.mail.watch(f.s.thread);await f.tick();await f.tick()
  expect(f.sent[0].acceptReplies).toBeFalse()
  expect(f.sent[1].acceptReplies).toBeTrue()
  expect(f.mail.s.items.map(j=>j.state)).toEqual(['delivered','sent'])
})
