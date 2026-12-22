import {openSync,readSync,fstatSync,closeSync,readdirSync,existsSync,realpathSync} from 'node:fs'
import {join,basename,relative,isAbsolute} from 'node:path'
import {homedir} from 'node:os'
import {Database} from 'bun:sqlite'
export const uuid=/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i

function displayName(value,max) {
  if(typeof value!=='string')return ''
  const text=value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim()
  if(!text || uuid.test(text) || /^(?:会话\s*)?[a-f\d]{8,}$/i.test(text) ||
     /\bMP-[a-f\d]{32}\b|\bsk-[\w-]{12,}|(?:password|api[_ -]?key|token|授权码|密码)\s*[:=：]\s*\S+/i.test(text))return ''
  const chars=[...text]
  return chars.length>max?chars.slice(0,max-1).join('')+'…':text
}

// Use sidebar metadata when available. Newer Codex databases expose name and
// first_user_message instead of the older title column.
export function threadLabel(thread,cwd,home=process.env.CODEX_HOME||join(homedir(),'.codex')) {
  let name='',dir=cwd
  if(uuid.test(thread)){
    let db
    try{
      const file=readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n))
        .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
      if(file){
        db=new Database(join(home,file),{readonly:true})
        db.exec('PRAGMA busy_timeout=80')
        const columns=new Set(db.query('PRAGMA table_info(threads)').all().map(c=>c.name))
        const title=columns.has('name')?'name':columns.has('title')?'title':null
        const cwdCol=columns.has('cwd')?'cwd':null
        const row=db.query('SELECT '+(title||"''")+','+(cwdCol||"''")+' FROM threads WHERE id=?').get(thread)
        name=displayName(row?.[title||''] ?? row?.name ?? row?.title,96)
        dir||=row?.cwd
        if(!name && columns.has('first_user_message')) {
          const first=String(db.query('SELECT first_user_message FROM threads WHERE id=?').get(thread)?.first_user_message||'')
            .split(/[\r\n]+/).map(x=>x.trim()).find(Boolean)||''
          if(first&&!/^\/?[a-z]:[\\/]/i.test(first)&&!/^请在原会话/.test(first))name=displayName(first,96)
        }
      }
    }catch{}finally{db?.close()}
    if(!name){
      let fd
      try{
        fd=openSync(join(home,'session_index.jsonl'),'r')
        const size=fstatSync(fd).size
        const bytes=Buffer.alloc(Math.min(size,2*1024*1024))
        const n=readSync(fd,bytes,0,bytes.length,size-bytes.length)
        for(const line of bytes.toString('utf8',0,n).split('\n').reverse()){
          if(!line.includes(thread))continue
          try{
            const entry=JSON.parse(line)
            if(entry.id===thread){name=displayName(entry.thread_name,96);break}
          }catch{}
        }
      }catch{}finally{if(fd!==undefined)closeSync(fd)}
    }
  }
  const folder=displayName(basename(String(dir||'').replaceAll('\\','/')),64)||'Codex'
  return folder+' · '+(name||'未命名聊天')
}

// Explicit, user-triggered recovery for recently completed local tasks whose
// hook was missed while the plugin or mailbox settings were being moved.
export function recentThreads(home=process.env.CODEX_HOME||join(homedir(),'.codex'),now=Date.now(),limit=24) {
  let db
  try {
    const file=readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n))
      .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
    if(!file)return []
    db=new Database(join(home,file),{readonly:true})
    db.exec('PRAGMA busy_timeout=80')
    const cols=new Set(db.query('PRAGMA table_info(threads)').all().map(c=>c.name))
    const id=cols.has('id')?'id':null
    const updated=cols.has('updated_at_ms')?'updated_at_ms':cols.has('updated_at')?'updated_at':null
    if(!id||!updated)return []
    const archived=cols.has('archived')?' AND archived=0':''
    const cutoff=now-24*3600000
    const scale=updated==='updated_at'?1000:1
    const rows=db.query('SELECT '+id+' AS id,'+updated+' AS updated FROM threads WHERE '+updated+' >= ?'+archived+' ORDER BY '+updated+' DESC LIMIT ?')
      .all(scale===1000?Math.floor(cutoff/1000):cutoff,Math.max(1,Math.min(40,limit)))
    return rows.filter(x=>uuid.test(x.id)).map(x=>x.id)
  }catch{return []}finally{db?.close()}
}

export function locate(id,home=process.env.CODEX_HOME || join(homedir(),'.codex')) {
  if(!uuid.test(id)) return
  // Codex can move a continuing conversation to another rollout file. Its
  // own state database points to the live file, including after compaction.
  let db
  try {
    const file=readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n)).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
    if(file){
      db=new Database(join(home,file),{readonly:true})
      db.exec('PRAGMA busy_timeout=80')
      const cols=new Set(db.query('PRAGMA table_info(threads)').all().map(x=>x.name))
      if(cols.has('rollout_path')){
        const row=db.query('SELECT rollout_path'+(cols.has('archived')?', archived':'')+' FROM threads WHERE id=?').get(id)
        if(row){
          if(row.archived || !row.rollout_path)return
          const plain=p=>process.platform==='win32' && p.startsWith('\\\\?\\')?p.slice(4):p
          let root,path
          try {root=plain(realpathSync.native(join(home,'sessions')));path=plain(realpathSync.native(row.rollout_path))}catch{return}
          const rel=relative(root,path)
          if(!rel || rel==='..' || rel.startsWith('..'+(process.platform==='win32'?'\\':'/')) || isAbsolute(rel))return
          if(!new RegExp('-'+id+'(?:_[\\da-f-]{36})?\\.jsonl$','i').test(basename(path)))return
          return path
        }
      }
    }
  }catch(e){
    // A locked or temporarily unavailable state database is not evidence
    // that an older rollout is current. Retry on the next scan.
    if(e?.code!=='ENOENT')throw e
  }finally{db?.close()}
  const t=parseInt(id.replaceAll('-','').slice(0,12),16)
  for (const offset of [0,1,-1]) {
    const day=new Date(t+offset*86400000).toISOString().slice(0,10).split('-')
    const dir=join(home,'sessions',...day)
    if(!existsSync(dir))continue
    const file=readdirSync(dir).find(n=>n.toLowerCase().endsWith('-'+id.toLowerCase()+'.jsonl'))
    if(file)return join(dir,file)
  }
}

const risky=/密码|口令|验证码|授权码|私钥|API\s*(?:key|密钥)|一次性代码|pass(?:word|code)|secret|access[_ ]?token|one.time code|密令|权限审批|批准执行|authorize|approve (?:this|the) (?:command|action)/i
export function needsLocal(text) {
  return risky.test(text) || /(?:是否|能否|可以|请).{0,20}(?:批准|允许执行|授予权限)/i.test(text)
}
export function normalize(questions) {
  if(!Array.isArray(questions)||!questions.length||questions.length>8)return null
  const result=[]
  for(const [i,q] of questions.entries()) {
    const question=String(q.question || q.title || '').trim()
    const options=(q.options||[]).map(x=>String(x.label || x).slice(0,300)).slice(0,20)
    const id=String(q.id ?? i)
    if (!question || q.isSecret || needsLocal([q.header,question,...options].join(' ')) ||
        result.some(r=>r.id===id) || ['__proto__','constructor','prototype'].includes(id)) return null
    result.push({id,question:question.slice(0,1000),options})
  }
  return result
}
export function questionText(qs) {
  return qs.map(({question,options},i)=>'问题 '+(i+1)+'　'+question+(options.length?'\n'+options.map((x,n)=>'  '+(n+1)+'. '+x).join('\n'):'')).join('\n\n')
}
export function answers(qs,text) {
  if(!qs?.length || !text?.trim())return null
  const lines=qs.length===1?[text.trim()]:text.trim().split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
  if(lines.length!==qs.length)return null
  const output=Object.create(null)
  for(const [i,q] of qs.entries()) {
    let value=lines[i]
    if(qs.length>1) {
      const match=value.match(/^(?:问题\s*)?(\d+)\s*[.、:：)）]\s*(.*)$/)
      if (match && Number(match[1])!==i+1) return null
      if (match) value=match[2].trim()
    }
    if(!value)return null
    if(q.options.length && /^(?:[1-9]\d?|[A-Z])$/i.test(value)) {
      const n=Number(value)||value.toUpperCase().charCodeAt(0)-64
      if(!q.options[n-1])return null
      value=q.options[n-1]
    }
    output[q.id]={answers:[value]}
  }
  return output
}
export function cleanText(s) {
  const safe=s.replace(/:codex-file-citation\{([^{}]*)\}/g,(_match,body)=>{
      const attrs=citationAttributes(body)
      return attrs.purpose==='output' && attrs.path ? '文件见附件' : ''
    })
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi,'[私钥已隐藏]')
    .replace(/(?:https?:\/\/\S+[?&](?:token|key|signature)=|\bsk-|\bgh[pousr]_|\bgithub_pat_)[^\s)]+/ig,'[已隐藏]')
    .replace(/^.*(?:授权码|密码|验证码|口令|私钥|api[_ -]?key|password|secret|access[_ -]?token|bearer\s|BEGIN .* KEY|(?:token|authorization|cookie)["']?\s*[:=]).*$/gim,'[敏感信息已隐藏]')
  // Markdown cleanup must not change indentation, operators or comments in code.
  let fence
  return safe.split('\n').map(line=>{
    if(fence){
      if(line.trim().startsWith(fence))fence=null
      return line
    }
    const mark=line.match(/^\s*(\x60{3,}|~{3,})/)
    if(mark){fence=mark[1];return line}
    return line.split(/(\x60+[^\x60]*\x60+)/g).map((v,i)=>i%2?v:v
      .replace(/!?\[([^\]]{0,240})\]\((?:<[^>]+>|[^)\r\n]+)\)/g,'$1')
      .replace(/^\s*#{1,6}\s+/,'').replace(/\*\*/g,'')).join('')
  }).join('\n').trim()
}
const citation=/(:codex-file-citation\{)([^{}]*)(\})/g
function citationAttributes(body) {
  const attrs=Object.create(null)
  for(const match of body.matchAll(/([\w-]+)\s*=\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s}]+)/g)) {
    let value=match[2]
    if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))
      value=value.slice(1,-1).replace(/\\([\\"'])/g,'$1')
    attrs[match[1]]=value
  }
  return attrs
}
export function artifacts(s) {
  const links=[]
  const visible=String(s).replace(/(\x60{3,}|~{3,})[\s\S]*?(?:\1|$)/g,'')
  // A filename may contain a balanced pair of parentheses, e.g. 报告(修订).pdf.
  for (const m of visible.matchAll(/!?\[[^\]\r\n]*\]\((?:<([^>\r\n]+)>|((?:[^()\r\n]|\([^()\r\n]*\))+))\)/g)) {
    const path=(m[1]||m[2]).trim().replace(/#L\d+.*$/,'')
    if(!/^(?:https?:|mailto:|data:|\/\/|\\\\)/i.test(path) && path.length<1024) links.push(path)
  }
  for(const match of visible.matchAll(citation)) {
    const attrs=citationAttributes(match[2])
    const path=String(attrs.path||'').trim().replace(/#L\d+.*$/,'')
    if(attrs.purpose==='output' && path && path.length<1024 &&
       !/^(?:https?:|mailto:|data:|\/\/|\\\\)/i.test(path)) links.push(path)
  }
  return [...new Set(links)].slice(0,50)
}
export function summary(s) {
  const clean=cleanText(s.final||'')
  const seconds=Math.round((s.end-s.start)/1000)
  const duration=seconds>60?Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':seconds+' 秒'
  return '本轮用时 '+duration+'\n\n'+(clean.length>200000?clean.slice(0,200000)+'\n…超出 20 万字符，余下部分请在原会话查看。':clean || '本轮已结束，没有可用的文字摘要。')
}
export function errorSummary(s) {
  const error=s.error
  if(!error)return ''
  const message=cleanText(String(error.message||error||''))
  const code=typeof error==='object' ? String(error.code||error.codex_error_info||'').trim() : ''
  const safeCode=/^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(code)?code:''
  if(!message && !safeCode)return ''
  return '本轮任务未完成。\n\n'+(safeCode?'错误码：'+safeCode+'\n':'')+(message||'Codex 返回了未提供文字的错误。')
}
function consume(s,line) {
  if (!/"type"\s*:\s*"(?:session_meta|task_started|turn_started|task_complete|turn_complete|turn_aborted|task_aborted|function_call|function_call_output|message)"/.test(line)) return
  const {type,payload:x,timestamp}=JSON.parse(line)
  const t=Date.parse(timestamp)
  if(type==='session_meta'){
    s.main=x.id===s.thread && ['vscode','cli','exec','appServer'].includes(x.source) && !x.parent_thread_id && !x.attached_to_thread_id
    s.cwd=x.cwd
  }
  if(type==='event_msg'){
    if(['task_started','turn_started'].includes(x.type)){
      Object.assign(s,{turn:x.turn_id,start:t,status:'active',end:0,final:'',error:null,questions:[]})
    } else if(['task_complete','turn_complete'].includes(x.type) && x.turn_id===s.turn) {
      s.status=x.error?'failed':'done'
      s.error=x.error||null
      s.end=t
      if(x.last_agent_message)s.final=x.last_agent_message
    } else if(['turn_aborted','task_aborted'].includes(x.type) && x.turn_id===s.turn) {
      s.status='stopped'
      s.end=t
    }
  }
  if(!s.turn || type!=='response_item')return
  if (x.type==='message' && x.role==='assistant' && x.phase==='final_answer')
    s.final=(x.content||[]).map(p=>p.text||'').join('\n')
  if(x.type==='function_call' && /^(?:request_user_input(?:_async)?|message_user__request_user_input)$/.test(x.name)){
    try{
      const qs=normalize(JSON.parse(x.arguments).questions)
      s.questions.push({id:x.call_id,at:t,qs,async:x.name.endsWith('_async')})
    }catch{}
  }
  if(x.type==='function_call_output'){
    const q=s.questions.find(v=>v.id===x.call_id)
    if(!q)return
    if(!q.async || !/["']accepted["']\s*:\s*true/.test(String(x.output)))q.closed=true
  }
  if (x.type==='message' && x.role==='user' && s.questions.length){
    const text=(x.content||[]).map(p=>p.text||'').join('\n')
    for (const q of s.questions) {
      if (!text.includes('<send_user_message_question_reply>') || text.includes(q.id)) q.closed=true
    }
  }
}
export function inspect(file,thread,prior,onPrevious) {
  const fd=openSync(file,'r')
  try {
    const length=fstatSync(fd).size
    const s=prior && prior.file===file && prior.offset<=length?prior:{thread,offset:0,questions:[],file}
    let pos=s.offset,parts=[],count=0
    while(pos<length) {
      const buf=Buffer.allocUnsafe(Math.min(262144,length-pos))
      const n=readSync(fd,buf,0,buf.length,pos)
      if(!n)break
      let start=0
      while(start<n) {
        const end=buf.indexOf(10,start)
        const part=buf.subarray(start,end<0?n:end)
        count+=part.length
        if(count<=16*1024*1024)parts.push(part)
        if(end<0)break
        if(count && count<=16*1024*1024) {
          const line=Buffer.concat(parts).toString('utf8')
          if(onPrevious && ['done','failed','stopped'].includes(s.status) && /"type"\s*:\s*"(?:task_started|turn_started)"/.test(line)) {
            const x=JSON.parse(line)
            if(x.type==='event_msg' && x.payload?.turn_id!==s.turn)onPrevious(s)
          }
          consume(s,line)
        }
        parts=[];count=0;start=end+1;s.offset=pos+start
      }
      pos+=n
    }
    s.partial=s.offset!==length
    return s
  }finally{closeSync(fd)}
}
