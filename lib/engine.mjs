import {randomBytes,createHash} from 'node:crypto'
import {uuid,locate,inspect,normalize,questionText,answers,summary,errorSummary,artifacts,needsLocal,threadLabel,recentThreads} from './rollout.mjs'
import {request,revision} from './transport.mjs'
import {testJob} from './test-mail.mjs'
import {validDevice,inquiry,listing,selection} from './projects.mjs'

const HOUR=3600000
const TTL=48*HOUR
const limits=[8,12,16,20,24,28,32]
const resume=()=>globalThis[Symbol.for('magpie.codex.resume.v1')]
const errors={setup:'请设置邮箱',python:'未找到 Python',changed:'邮箱已更换，请刷新设置',local:'无法读取本地邮件配置或附件',connection:'邮件服务连接失败',smtp_auth:'SMTP 验证未通过',smtp_rejected:'发件请求被服务器拒绝',imap:'IMAP 读取失败',tls:'邮件加密连接失败',uncertain:'发送结果不确定，已停止自动重发',quota:'服务繁忙'}
const waiting=['out','sending','sent','deferred','bad']
export class Mail {
  constructor(db,api={}){
    this.db=db
    this.s=db.load()
    this.s.replyScope??=randomBytes(16).toString('hex')
    this.s.projectScope??=randomBytes(16).toString('hex')
    this.s.projects??=true
    if(!validDevice(this.s.deviceId))this.s.deviceId='PC-'+randomBytes(4).toString('hex').toUpperCase()
    this.s.desktop??=true
    this.s.errors??=true
    if(!limits.includes(this.s.attachmentMiB))this.s.attachmentMiB=12
    this.s.splitAttachments=this.s.splitAttachments===true
    this.live=new Map()
    this.cache=new Map()
    this.api={now:Date.now,locate,inspect,request,revision,resume,threadLabel,recentThreads,...api}
    this.next=0
    this.lastRev=-1
    this.lastSeen=this.s.lastSeen || 0
    this.issue=''
    this.user=null
    this.syncing=false
    this.sending=false
    const migrated=new Map()
    for(const j of this.s.items){
      if(j.thread && (!j.title || /(?:^会话 | · )[a-f\d]{8}$/i.test(j.title))){
        if(!migrated.has(j.thread))migrated.set(j.thread,this.api.threadLabel(j.thread,j.cwd))
        j.title=migrated.get(j.thread)
      }
      if(j.state==='sending')this.close(j,'error','宿主重启，发送结果未知')
      if(j.partsSent<j.partsTotal && !j.partError)j.partError='宿主重启，剩余分卷未确认，已停止自动重发'
      if(j.kind==='live' && waiting.includes(j.state))this.close(j,'expired','原提问进程已退出')
    }
    this.save()
  }
  save(){this.db.save(this.s)}
  repliesOn(){return !!(this.user && this.s.enabled && this.s.replies)}
  desktopOn(){return this.repliesOn() && this.s.desktop===true}
  projectAllowed(device,scope){
    return this.repliesOn() && this.s.projects && this.s.deviceId===device && this.s.projectScope===scope
  }
  async config(){
    const rev=this.api.revision()
    if(rev===this.lastRev && this.user)return
    if(!rev){this.transfer?.abort();this.user=null;this.issue=errors.setup;return}
    if(rev!==this.lastRev)this.transfer?.abort()
    const a=await this.api.request({op:'info'})
    if(!a.identity){this.user=null;this.issue=errors[a.error]||errors.local;return}
    if(a.cursor===null){this.user=null;this.issue='收信设置不完整，请打开邮箱设置重新验证';return}
    if(a.identity!==this.s.identity) {
      for(const job of this.s.items)if(waiting.includes(job.state))this.close(job,'expired','配置已更换')
      if(this.s.identity)this.s.watch=Object.fromEntries(Object.entries(this.s.watch).filter(([,w])=>!w.exactOnly)
        .map(([id])=>[id,{since:this.api.now(),last:this.api.now()}]))
      this.s.replyScope=randomBytes(16).toString('hex')
      this.s.projectScope=randomBytes(16).toString('hex')
      this.s.identity=a.identity
      this.s.cursor=a.cursor
      this.s.lastPoll=null
      this.cache.clear()
    }
    for(const w of Object.values(this.s.watch))delete w.pendingSetup
    this.lastRev=rev
    this.user=a
    this.issue=''
    this.save()
  }
  set(opts) {
    if('deviceId' in opts && !validDevice(opts.deviceId))throw Error('电脑 ID 格式不正确')
    if(opts.deviceId && opts.deviceId!==this.s.deviceId || opts.projects===false || opts.enabled===false || opts.replies===false){
      this.s.projectScope=randomBytes(16).toString('hex')
      for(const j of this.s.items)if(j.kind==='projects' && waiting.includes(j.state))this.close(j,'expired','电脑或项目设置已更改')
    }
    if(opts.deviceId)this.s.deviceId=opts.deviceId
    if(typeof opts.projects==='boolean')this.s.projects=opts.projects
    for(const name of ['enabled','replies','attachments','splitAttachments','desktop','errors'])if(typeof opts[name]==='boolean')this.s[name]=opts[name]
    if(limits.includes(opts.attachmentMiB))this.s.attachmentMiB=opts.attachmentMiB
    if(!this.s.enabled || opts.attachments===false || opts.splitAttachments===false)this.transfer?.abort()
    if(!this.s.enabled || !this.s.replies)this.s.replyScope=randomBytes(16).toString('hex')
    if(!this.s.enabled) {
      this.s.watch={}
      this.cache.clear()
      for(const j of this.s.items)if(waiting.includes(j.state))this.close(j,'expired','已暂停邮件')
    }else if(!this.s.replies){
      for(const j of this.s.items)if(['sent','deferred','bad'].includes(j.state)||(j.kind==='live' && waiting.includes(j.state)))this.close(j,'expired','已关闭回复')
    }
    this.save()
  }
  test() {
    if(!this.user || !this.s.enabled)throw Error('请先启用邮箱')
    if(this.s.items.some(j=>j.kind==='test' && this.api.now()-j.created<60000))throw Error('请至少间隔一分钟')
    this.s.items.push(testJob(this.user.identity,this.api.now()))
    this.save()
  }
  watch(thread){
    if(!this.s.enabled || !uuid.test(thread))return
    const now=this.api.now()
    this.lastSeen=this.s.lastSeen=now
    if(!this.s.watch[thread])this.s.watch[thread]={since:now,last:now}
    else {
      const w=this.s.watch[thread]
      if(w.exactOnly){w.since=now;delete w.exactOnly}
      w.last=now
    }
    this.s.watch[thread].lastTurn=this.cache.get(thread)?.turn || this.s.watch[thread].lastTurn
    if(!this.user&&!this.api.revision())this.s.watch[thread].pendingSetup=true
    else delete this.s.watch[thread].pendingSetup
    this.dirty=true
  }
  // A verified turn from the resume plugin may never have a Codex gateway
  // hook. Persist its exact ID, including when the rollout is still flushing.
  followTurn(thread,turn) {
    if(!this.s.enabled || !uuid.test(thread) || !uuid.test(turn) || (!this.user && !this.s.identity))return
    if(this.s.items.some(j=>j.thread===thread && j.turn===turn &&
      ['done','ask','error','stopped'].includes(j.kind)))return
    const now=this.api.now()
    const w=this.s.watch[thread]??={since:now,last:now,exactOnly:true}
    w.targets??={}
    if(Object.hasOwn(w.targets,turn))return
    w.targets[turn]=now
    // A very fast completion can already precede the cached latest turn.
    this.cache.delete(thread)
    this.save()
  }
  create(kind,key,meta) {
    if(!this.s.enabled || !this.user || this.s.items.some(j=>j.key===key))return null
    const j={kind,key,identity:this.s.identity,created:this.api.now(),state:'out',attempts:0,token:randomBytes(16).toString('hex'),...meta}
    j.title=this.api.threadLabel(j.thread,j.cwd||this.cache.get(j.thread)?.cwd)
    this.s.items.push(j)
    this.save()
    return j
  }
  close(j,state,note,release=true) {
    j.state=state;j.note=note
    const cb=this.live.get(j.key)
    this.live.delete(j.key)
    delete j.body;delete j.text;delete j.qs;delete j.paths;delete j.cwd;delete j.token
    delete j.choices
    if(release&&cb)try{cb(null)}catch{}
    this.dirty=true
  }
  localNotice(thread,turn,id) {
    if(!uuid.test(thread)||!uuid.test(turn))return
    this.create('notice',turn+':notice:'+id,{thread,turn,body:'此任务需要本机交互。请打开原会话查看请求，权限、凭据和敏感问题不会通过邮件处理。'})
  }
  ask(p,callback) {
    if(!this.repliesOn() || !uuid.test(p.threadId)||!uuid.test(p.turnId))return false
    const qs=normalize(p.questions)
    if(!qs)return false
    const key=p.turnId+':live:'+p.requestId
    const j=this.create('live',key,{thread:p.threadId,turn:p.turnId,requestId:p.requestId,item:p.itemId,qs,body:questionText(qs)})
    if(!j)return false
    this.live.set(key,callback)
    return true
  }
  resolved(thread,id) {
    for(const j of this.s.items)if(this.live.has(j.key)&&j.thread===thread&&j.requestId===id)this.close(j,'expired','原提问已关闭',false)
    this.save()
  }
  end(thread,turn) {
    for(const j of this.s.items)if(this.live.has(j.key)&&j.thread===thread&&j.turn===turn)this.close(j,'expired','原轮次已结束',false)
    this.save()
  }
  read(thread,onPrevious) {
    const path=this.api.locate(thread)
    if(!path)return null
    const s=this.api.inspect(path,thread,this.cache.get(thread),onPrevious)
    this.cache.set(thread,s)
    return s
  }
  questionOpen(thread,turn,call){
    // Do not advance the notification scanner's cursor while verifying a reply.
    try {
      const file=this.api.locate(thread)
      if(!file)return
      const cached=this.cache.get(thread)
      const s=this.api.inspect(file,thread,cached && {...cached,questions:cached.questions.map(q=>({...q}))})
      if(!s || s.partial)return
      return !!(s.main && s.thread===thread && s.turn===turn && ['active','done'].includes(s.status) &&
        s.questions.some(q=>q.id===call && q.async && !q.closed))
    }catch{return undefined}
  }
  complete(s,obsolete=false) {
    const {thread,turn}=s
    if(!s.main || !uuid.test(turn) || s.status!=='done')return
    const question=/[?？]\s*$/.test(s.final)
    if(question && needsLocal(s.final)) {
      this.localNotice(thread,turn,'final')
      return
    }
    this.create(question?'ask':'done',turn+':end',{thread,turn,obsolete,body:summary(s),start:s.start,end:s.end,cwd:s.cwd,
      paths:this.s.attachments?artifacts(s.final):[]})
  }
  errorNotice(s) {
    if(!this.s.errors || !s.main || !uuid.test(s.turn) || s.status!=='failed' || !s.error)return
    const body=errorSummary(s)
    if(!body)return
    this.create('error',s.turn+':error',{thread:s.thread,turn:s.turn,body,start:s.start,end:s.end,cwd:s.cwd,acceptReplies:false})
  }
  stopped(s) {
    if(!s.main || !uuid.test(s.thread) || !uuid.test(s.turn) || s.status!=='stopped')return
    this.create('stopped',s.turn+':stopped',{thread:s.thread,turn:s.turn,cwd:s.cwd,acceptReplies:false,
      body:'本轮已停止或中止，Codex 没有记录任务完成。已完成的工作可能仍保留在本机文件和原会话中，请打开原会话核对。'})
  }
  async trackRecent() {
    await this.config()
    if(!this.s.enabled || !this.user)throw Error('请先完成邮箱设置并启用邮件')
    const now=this.api.now()
    let tracked=0
    for(const thread of this.api.recentThreads(undefined,now,24)) {
      if(this.s.watch[thread])continue
      // Do not prime the incremental cache here. The recovery scan needs to
      // read prior completed turns before the latest still-active turn.
      const path=this.api.locate(thread),s=path?this.api.inspect(path,thread):null
      if(!s || s.partial || !s.main || s.thread!==thread || !uuid.test(s.turn) || !['active','done','failed','stopped'].includes(s.status))continue
      if(this.s.items.some(j=>j.thread===thread && j.turn===s.turn && ['done','ask','error'].includes(j.kind)))continue
      // Re-scan the selected main conversation over the recovery horizon.
      // A natural completion can precede the newest active turn by hours.
      const since=now-24*HOUR
      this.s.watch[thread]={since,last:now,lastTurn:s.turn}
      tracked++
    }
    this.save()
    this.next=0
    return tracked
  }
  async recoverCompletion(thread,turn) {
    await this.config()
    if(!this.s.enabled || !this.user)throw Error('请先完成邮箱设置并启用邮件')
    if(!uuid.test(thread)||!uuid.test(turn))throw Error('会话或轮次标识无效')
    if(!this.api.recentThreads(undefined,this.api.now(),24).includes(thread))return 'stale'
    if(this.s.items.some(j=>j.thread===thread && j.turn===turn && ['done','ask'].includes(j.kind)))return 'existing'
    const path=this.api.locate(thread)
    if(!path)return 'missing'
    const cutoff=this.api.now()-24*HOUR
    let matched=null
    const current=this.api.inspect(path,thread,null,prior=>{
      if(prior.thread===thread && prior.turn===turn && prior.status==='done' && prior.end>=cutoff)matched={...prior}
    })
    if(current?.thread===thread && current.turn===turn && current.status==='done' && current.end>=cutoff)matched=current
    if(!matched)return 'stale'
    if(!matched.final)matched.final='任务已自然结束。'
    this.complete(matched,true)
    const item=this.s.items.find(j=>j.thread===thread && j.turn===turn && ['done','ask'].includes(j.kind))
    if(!item)return 'local'
    this.watch(thread)
    this.save()
    return 'queued'
  }
  async recoveryCandidates() {
    await this.config()
    if(!this.s.enabled || !this.user)throw Error('请先完成邮箱设置并启用邮件')
    const now=this.api.now(),cutoff=now-24*HOUR,results=new Map()
    for(const thread of this.api.recentThreads(undefined,now,40)) {
      const path=this.api.locate(thread)
      if(!path)continue
      let current
      try{
        current=this.api.inspect(path,thread,null,prior=>{
          if(prior.main && prior.status==='done' && prior.end>=cutoff && !this.s.items.some(j=>j.thread===thread&&j.turn===prior.turn&&['done','ask'].includes(j.kind)))
            results.set(thread+':'+prior.turn,{thread,turn:prior.turn,title:this.api.threadLabel(thread,prior.cwd),ended:prior.end})
        })
      }catch{continue}
      if(current?.main && current.status==='done' && current.end>=cutoff && uuid.test(current.turn) &&
        !this.s.items.some(j=>j.thread===thread&&j.turn===current.turn&&['done','ask'].includes(j.kind)))
        results.set(thread+':'+current.turn,{thread,turn:current.turn,title:this.api.threadLabel(thread,current.cwd),ended:current.end})
    }
    return [...results.values()].sort((a,b)=>b.ended-a.ended).slice(0,40)
  }
  scan(thread,w) {
    const targets=w.targets||{}
    const targeted=turn=>Object.hasOwn(targets,turn)
    const settle=(s,obsolete)=>{
      if(s.status==='done')this.complete(s,obsolete)
      else if(s.status==='stopped')this.stopped(s)
      else if(s.status==='failed')this.errorNotice(s)
      else return
      if(targeted(s.turn)){delete targets[s.turn];this.dirty=true}
    }
    const s=this.read(thread,prior=>{
      if(prior.thread!==thread || !prior.main || !uuid.test(prior.turn))return
      if(targeted(prior.turn) || (!w.exactOnly && prior.status!=='failed' && prior.end>=w.since && prior.start<=w.last))
        settle(prior,true)
    }),now=this.api.now()
    if(!s || !s.turn || s.partial){
      if(now-w.last<60000 || Object.values(targets).some(at=>now-at<10*60000))return
    }else if(s.main && s.thread===thread && uuid.test(s.turn) && (!w.exactOnly || targeted(s.turn))){
      const {turn}=s
      for(const j of this.s.items)if(j.thread===thread && j.turn!==turn && waiting.includes(j.state) && j.kind!=='live'){
        // Terminal notifications have no reply to expire. A newer turn can
        // appear before the SMTP worker picks up the previous outcome.
        if(['error','stopped'].includes(j.kind))continue
        if(['out','sending'].includes(j.state) && ['done','ask'].includes(j.kind))j.obsolete=true
        else this.close(j,'expired','已有更新轮次')
      }
      for(const q of s.questions){
        const key=turn+':q:'+q.id
        const sent=this.s.items.find(j=>j.key===key)
        if(q.closed && sent && waiting.includes(sent.state))this.close(sent,'expired','已在本机回答')
        if(q.closed || sent || (!targeted(turn) && q.at<w.since-2000) ||
           !(s.status==='active' && now-q.at>=4000 || s.status==='done' && q.async))continue
        if(this.s.items.some(j=>j.turn===turn && (j.kind==='live' || j.kind==='notice') && (j.item===q.id || Math.abs(j.created-q.at)<10000)))continue
        if(!q.qs)this.localNotice(thread,turn,q.id)
        else this.create('desktop',key,{thread,turn,call:q.id,qs:q.qs,body:questionText(q.qs)})
      }
      if(s.status==='active' && now-(targets[turn]??w.last)<7*24*HOUR)return
      if(targeted(turn) || s.end>=w.since-2000)settle(s,false)
      else if(s.end && now-w.last<60000)return
      if(s.status!=='done')for(const j of this.s.items)if(j.turn===turn && j.kind==='desktop' && waiting.includes(j.state))this.close(j,'expired','原任务已停止')
    }
    if(Object.values(targets).some(at=>now-at<10*60000))return
    this.cache.delete(thread)
    delete this.s.watch[thread]
    this.dirty=true
  }
  async send(j) {
    if(!this.s.enabled || j.identity!==this.s.identity || j.state!=='out')return
    if(j.thread){
      const current=this.api.threadLabel(j.thread,j.cwd||this.cache.get(j.thread)?.cwd)
      if(!j.title || !current.endsWith(' · 未命名聊天'))j.title=current
    }
    j.state='sending';j.attempts++
    this.save()
    const scope=this.s.replyScope
    const acceptReplies=j.acceptReplies!==false && this.s.replies && !j.obsolete
    const paths=this.s.attachments?j.paths:[]
    const {choices,projectScope,...visible}=j
    const job={...visible,deviceId:this.s.deviceId,projects:this.s.projects && this.repliesOn() && !!this.api.resume()?.projectList,paths,acceptReplies,
      allowTranscript:this.s.attachments,attachmentMiB:this.s.attachmentMiB,splitAttachments:!!paths?.length && this.s.splitAttachments}
    // The summary can receive replies while the remaining parts are in flight.
    // Later acknowledgements must never reopen an answered or expired task.
    const confirmed=r=>{
      if(j.state==='sending'){
        j.sent=this.api.now();j.count=r.attachments;j.skipped=r.skipped
        if(r.skipSummary)j.skipSummary=r.skipSummary
        delete j.body;delete j.paths;delete j.cwd
        if(['notice','error'].includes(j.kind) || j.obsolete || !acceptReplies || scope!==this.s.replyScope)this.close(j,'delivered','通知已发送')
        else {j.state='sent';j.note='已发送，可直接回复';this.next=0}
      }
      if(r.partsTotal)Object.assign(j,{partsTotal:r.partsTotal,partsSent:r.partsSent,packed:r.packed,partError:r.partError})
      this.save()
    }
    const controller=paths?.length?new AbortController():null
    this.transfer=controller
    let r
    try{r=await this.api.request({op:'send',identity:j.identity,job},confirmed,controller?.signal)}
    finally{this.transfer=null}
    if(r.ok)confirmed(r)
    else if(j.state==='sending'){
      j.note=errors[r.error]||'邮件发送失败'
      if(r.error==='connection' && j.attempts<4){j.state='out';j.retry=this.api.now()+60000*j.attempts}
      else this.close(j,'error',j.note+(r.code?' ('+r.code+')':''))
      this.save()
    }
  }
  accept(j,text) {
    if(!this.repliesOn() || !['sent','bad'].includes(j.state) || j.identity!==this.s.identity || this.api.now()-j.created>TTL)return
    if(j.kind==='projects')return this.chooseProject(j,text)
    if(j.kind==='test')this.close(j,'accepted','已验证 QQ 回复，没有启动任务')
    else if(j.kind==='live') {
      const cb=this.live.get(j.key)
      const a=answers(j.qs,text)
      if(!a){j.state='bad';j.note='答案格式不匹配，可重新回复'}
      else {
        this.close(j,'expired','原提问已过期',false)
        this.save()
        if(cb?.(a)){j.state='accepted';j.note='已回答原问题'}
      }
    } else if(j.kind==='desktop') {
      const a=answers(j.qs,text)
      if(!a){j.state='bad';j.note='请按题号逐行回答，可重新回复'}
      else {
        j.text=j.qs.map((q,i)=>(j.qs.length>1?(i+1)+'. ':'')+a[q.id].answers[0]).join('\n')
        j.state='deferred';j.note='已收信，正在核对原问题'
      }
    } else {
      j.text=text;j.state='deferred';j.note='已收信，等原轮次结束后提交'
    }
    this.save()
  }
  dispatch(j) {
    if(!this.repliesOn())return
    const s=this.read(j.thread)
    if(s?.partial)return
    if(!s?.main || s.thread!==j.thread || s.turn!==j.turn || !['active','done'].includes(s.status) ||
       (j.kind==='desktop' && !s.questions.some(q=>q.id===j.call && !q.closed))) {
      this.close(j,'expired','会话已变化或已在本机处理');return
    }
    const queue=this.api.resume()
    if(!queue?.mailFollowup){j.note='等待兼容的 Codex 续跑插件';return}
    const question=j.kind==='desktop' && s.questions.some(q=>q.id===j.call && q.async && !q.closed) ? j.call : undefined
    if(s.status==='active' && !(question && this.desktopOn() && queue.smartDelivery)) {
      j.note='等待原轮次结束后提交'
      return
    }
    const receipt=createHash('sha256').update(j.token).digest('hex')
    const result=queue.mailFollowup(j.thread,j.turn,j.text,receipt,this.s.replyScope,j.created+TTL,question)
    if(result==='defer')return
    if(result==='queued') {
      j.receipt=receipt
      this.close(j,'accepted','已交给续跑队列')
      // The previous completed turn has already been removed from watch.
      // Keep observing the new turn started by the reply, even when the
      // background app-server request does not pass through the gateway hook.
      this.watch(j.thread)
      for(const other of this.s.items)if(other.turn===j.turn && other!==j && ['sent','bad','deferred'].includes(other.state))this.close(other,'expired','同一轮次已收到回复')
    } else this.close(j,'expired','原任务不再接受该回复')
    this.cache.delete(j.thread)
    this.save()
  }
  async projectMenu(key){
    const scope=this.s.projectScope,device=this.s.deviceId
    if(!this.projectAllowed(device,scope) || this.s.items.some(j=>j.key===key))return
    if(this.s.lastMenu && this.api.now()-this.s.lastMenu<30000)return
    this.s.lastMenu=this.api.now()
    let rows,reason
    try{
      rows=await this.api.resume().projectList()
      if(!rows.length)reason='这台电脑没有可用的本地项目。请先在 Codex 中添加项目，再重新询问。'
    }catch{reason='暂时读不到本机项目，请检查 Codex 和续跑插件后重新询问。'}
    if(!this.projectAllowed(device,scope))return
    const body=reason || '可新建聊天的项目\n\n'+listing(rows)+
      '\n\n直接回复本封邮件。第一行写项目序号和可选标题，从第二行开始写任务。例如：\n\n1 整理项目说明\n检查项目并更新 README。\n\n也可以只写一行，例如“1 列出待办事项”。每份清单只能创建一次。'
    this.create(reason?'projectInfo':'projects',key,{title:reason?'项目查询结果':'选择项目新建聊天',body,
      choices:reason?undefined:rows,device,projectScope:scope,acceptReplies:!reason})
  }
  chooseProject(j,text){
    if(!this.projectAllowed(j.device,j.projectScope))return this.close(j,'expired','该清单已失效')
    const choice=selection(text,j.choices)
    if(!choice){
      j.state='bad';j.note='需要有效的项目序号和任务内容'
      // Send a fresh menu, never guess at the intended project.
      const rows=j.choices
      this.close(j,'expired',j.note)
      this.create('projects','retry:'+j.key,{title:'请重新选择项目',device:j.device,projectScope:j.projectScope,choices:rows,
        body:'未创建聊天。请回复有效的序号和任务，例如“1 帮我检查项目”。\n\n'+listing(rows)})
      return
    }
    const receipt=createHash('sha256').update(j.token).digest('hex')
    try {
      this.api.resume().projectTask(choice.row,choice.title,choice.text,receipt,j.projectScope,j.created+TTL,j.device)
    }catch{
      this.close(j,'error','新聊天暂时无法排队，请检查项目和本机路由')
      this.create('projectInfo','fail:'+j.key,{title:'新建聊天失败',acceptReplies:false,body:j.note+'。请重新询问可用项目。'})
      return
    }
    j.receipt=receipt
    j.title=choice.row.name+' · '+(choice.title||'新聊天')
    this.close(j,'accepted','新聊天已排队')
    this.save()
  }
  syncExecution(j) {
    if(j.state!=='accepted'||!['done','ask','desktop','projects'].includes(j.kind))return
    const x=this.api.resume()?.mailStatus?.(j.receipt,j.thread,j.turn)
    if(x && (x.state!==j.execution || x.note!==j.note)){
      j.execution=x.state
      j.note=x.note
      this.dirty=true
      if(j.kind==='projects' && j.identity===this.s.identity && this.projectAllowed(j.device,j.projectScope)){
        const failed=['review','skipped','cancelled'].includes(x.state)
        if(failed || x.state==='running' || x.state==='queued'){
          this.create('projectInfo',(failed?'failed:':'started:')+j.key,{title:j.title,acceptReplies:false,
            body:failed?'新聊天需要检查。'+x.note:x.state==='queued'?'新聊天已排队，等待额度或后台名额。':'新聊天已开始运行。完成后会收到简报。'})
        }
      }
    }
  }
  async poll() {
    const tokens=this.s.items.filter(j=>['sent','bad'].includes(j.state) && j.token && j.identity===this.s.identity).map(j=>j.token)
    const projects=this.s.projects && !!this.api.resume()?.projectList
    if(!tokens.length && !projects)return
    const identity=this.s.identity
    const result=await this.api.request({op:'poll',identity,cursor:this.s.cursor,tokens,projects})
    if(identity!==this.s.identity || !this.repliesOn())return
    if(result.error){this.issue=errors[result.error]||'收信失败';return}
    for(const a of result.answers){
      const j=a.token && this.s.items.find(j=>j.token===a.token)
      const query=inquiry(a.subject)||inquiry(a.text)
      if(projects && query && (a.inquiry || j && !['test','live','desktop'].includes(j.kind))){
        if(!query.device || query.device.toLowerCase()===this.s.deviceId.toLowerCase())
          await this.projectMenu('menu:'+result.cursor[0]+':'+(a.uid||result.cursor[1]))
        if(identity!==this.s.identity || !this.repliesOn())return
      }else if(j)this.accept(j,a.text)
    }
    this.s.cursor=result.cursor
    this.s.lastPoll=this.api.now()
    this.issue=result.reset?'收件箱标识变化，已重新建立起点':''
    this.save()
  }
  async tick() {
    if(this.busy)return
    this.busy=true
    try{
      await this.config()
      if(!this.s.enabled)return
      // Hooks can arrive before first-run setup has stored a mailbox on this
      // computer. Persist those opted-in sessions and begin scanning as soon
      // as the mailbox is configured, rather than losing their completion.
      if(!this.user){if(this.dirty){this.save();this.dirty=false}return}
      const now=this.api.now()
      for(const [thread,w] of Object.entries(this.s.watch)){
        try{this.scan(thread,w)}catch{this.issue='部分本地会话暂时无法读取'}
      }
      for(const j of this.s.items) {
        this.syncExecution(j)
        if(waiting.includes(j.state) && now-j.created>TTL)this.close(j,'expired','超过回复时限')
        if(j.state==='deferred') {
          try{this.dispatch(j)}catch{this.issue='回信暂未提交，稍后重试'}
        }
      }
      if(this.s.items.some(j=>now-j.created>7*24*HOUR)){
        this.s.items=this.s.items.filter(j=>now-j.created<=7*24*HOUR)
        this.dirty=true
      }
      if(this.dirty){this.save();this.dirty=false}
      const j=this.s.items.find(j=>j.state==='out' && (!j.retry || now>=j.retry))
      if(!this.sending && !this.syncing && j){
        this.sending=true
        void this.send(j).catch(()=>{this.close(j,'error','发送异常，请在本机检查')}).finally(()=>this.sending=false)
      }
      if(!this.syncing && !this.s.items.some(j=>j.state==='sending') && this.repliesOn() && now>=this.next) {
        this.syncing=true;this.next=now+30000
        void this.poll().catch(()=>{this.issue='收信异常，稍后重试'}).finally(()=>this.syncing=false)
      }
    }finally{this.busy=false}
  }
  view() {
    return {enabled:this.s.enabled,deviceId:this.s.deviceId,projects:this.s.projects,projectReady:!!this.api.resume()?.projectList,replies:this.s.replies,attachments:this.s.attachments,attachmentMiB:this.s.attachmentMiB,splitAttachments:this.s.splitAttachments,desktop:this.s.desktop===true,errors:this.s.errors===true,user:this.user?.user,to:this.user?.to,issue:this.issue,
      bridge:!!this.api.resume()?.mailFollowup,smartDelivery:!!this.api.resume()?.smartDelivery,watch:Object.keys(this.s.watch).length,lastSeen:this.s.lastSeen||0,lastPoll:this.s.lastPoll,configured:!!this.user,
      items:this.s.items.slice(-50).reverse().map(({title,kind,created,state,note,count,skipped,skipSummary,execution,partsTotal,partsSent,packed,partError})=>({title,kind,created,state,note,count,skipped,skipSummary,execution,partsTotal,partsSent,packed,partError}))}
  }
}
