// Real Codex, local synthetic provider, isolated history. No account required.
import {mkdtempSync,writeFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {snapshot,locate,routed} from '../../magpie-codex-resume/lib/desktop.mjs'
import {summarize} from '../../magpie-codex-resume/lib/quota.mjs'
import {Queue} from '../../magpie-codex-resume/lib/queue.mjs'
import {Rpc} from '../../magpie-codex-resume/lib/codex.mjs'
import {Store} from '../../magpie-codex-resume/lib/store.mjs'

const folder = mkdtempSync(join(tmpdir(),'magpie-codex-local-'))
process.env.CODEX_HOME=folder
let count=0,answered=false,followed=false
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  if (!new URL(req.url).pathname.endsWith('/responses')) return new Response('not found',{status:404})
  const input=await req.json()
  count++
  if(count===1)console.log('Input tools', input.tools.filter(t=>t.name?.includes('user_input')).map(t=>t.name))
  if(count===2)answered=JSON.stringify(input.input).includes('MAIL_ANSWER_OK')
  if(count===3)followed=JSON.stringify(input.input).includes('QQ_MAIL_FOLLOWUP_TEST')
  const ask=count===1
  const item=ask?{type:'function_call',name:'request_user_input',call_id:'call_test',id:'fc_test',
    arguments:JSON.stringify({questions:[{id:'palette',header:'Choice',question:'Which?',options:[{label:'Blue',description:'Blue theme'},{label:'Red',description:'Red theme'}]}]}),status:'completed'}:
    {type:'message',id:'msg_test'+count,role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'RESUME_OK',annotations:[]}]}
  const response={id:'resp_mock',object:'response',model:input.model,created_at:Math.floor(Date.now()/1000)}
  const stream=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',...(ask?{arguments:''}:{content:[]})}},
    ...(ask?[]:[{type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'RESUME_OK'}]),
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage:{input_tokens:42,output_tokens:4,total_tokens:46}}}]
  return new Response(stream.map(x=>'event: '+x.type+'\ndata: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}})
}})
const config=[
  'model_provider = "fake"','model = "gpt-5.2"','approval_policy = "on-request"','sandbox_mode = "read-only"',
  '[model_providers.fake]','name = "Mock"','wire_api = "responses"','base_url = "http://127.0.0.1:'+server.port+'/v1"',
  'request_max_retries = 0','stream_max_retries = 0','requires_openai_auth = false','[analytics]','enabled = false',
  '[windows]','sandbox = "elevated"'
].join('\n')
writeFileSync(join(folder,'config.toml'),config)
const store=new Store(join(folder,'queue'))
const reset=Date.now()+3600000
let offset=0
const now=()=>Date.now()+offset
const api={now,locate:id=>locate(id,folder),provider:()=>routed(server.port,folder),
  quota:async()=>summarize([{provider:'codex',pin:'local-test',readAt:new Date(now()).toISOString(),
    windows:[{name:'5 hours',remaining:80,resetsAt:new Date(reset+offset).toISOString()}]}],now())}
import {Mail} from '../lib/engine.mjs'
import {Store as MailStore} from '../lib/store.mjs'
// Keep the first app-server alive after completing its turn, like Desktop.
let releaseWriter
api.rpc=(file,onEvent,onClose)=>{
  const rpc=new Rpc(file,onEvent,onClose)
  if(!releaseWriter){
    releaseWriter=rpc.close.bind(rpc)
    rpc.close=()=>{}
  }
  return rpc
}
const queue=new Queue(store,server.port,api)
const db=new MailStore(join(folder,'mail'))
const dispatches=[]
const mail=new Mail(db,{now,locate:api.locate,revision:()=>1,resume:()=>queue,request:async p=>{
  if(p.op==='info')return {identity:'mock'}
  if(p.op==='send'){dispatches.push(p.job);return {ok:true}}
  if(p.op==='poll')return {cursor:[1,1],answers:[]}
}})
globalThis[Symbol.for('magpie.codex.mail.v1')]=mail
async function until(condition) {
  const deadline=Date.now()+85000
  do {
    await queue.tick()
    await mail.tick()
    if(condition())return
    if (queue.s.jobs.some(j=>['review','skipped'].includes(j.state))) throw Error(queue.s.jobs.map(j=>j.note).join(','))
    await Bun.sleep(300)
  }while(Date.now()<deadline)
  throw Error('Timeout '+JSON.stringify(queue.s.jobs.map(j=>[j.state,j.note])))
}
try {
  await mail.config()
  assert.equal(mail.desktopOn(),true)
  queue.newTask(folder,'Reply OK.')
  await until(()=>queue.s.jobs[0].thread)
  const initial=queue.s.jobs[0]
  // No gateway hook here: the queue must register its own background turn.
  await until(()=>mail.s.items[0]?.state==='sent')
  console.log('First notification',mail.s.items[0].kind)
  assert.equal(mail.s.items[0].kind,'live')
  mail.accept(mail.s.items[0],'MAIL_ANSWER_OK')
  await until(()=>mail.s.items[1]?.state==='sent' && initial.state==='done')
  assert.equal(initial.state,'done')
  assert.equal(dispatches.length,2)
  assert.equal(answered,true)
  console.log('Live structured input confirmed and final notification prepared')
  mail.accept(mail.s.items[1],'QQ_MAIL_FOLLOWUP_TEST')
  offset+=20000
  await until(()=>mail.s.items[1].execution==='submitted')
  assert.equal(queue.s.jobs[1].state,'submitted')
  console.log('Reply submitted while original app-server is still open')
  await until(()=>queue.s.jobs[1]?.state==='done')
  assert.equal(mail.s.items[1].execution,'done')
  assert.equal(queue.s.jobs[1].thread,initial.thread)
  assert.notEqual(queue.s.jobs[1].turn,initial.turn)
  assert.equal(count,3)
  assert.equal(followed,true)
  assert.equal(snapshot(locate(initial.thread,folder)).userClientId,queue.s.jobs[1].id)
  await until(()=>dispatches.some(m=>m.kind==='done' && m.turn===queue.s.jobs[1].turn))
  assert.equal(dispatches.filter(m=>m.kind==='done' && m.turn===queue.s.jobs[1].turn).length,1)
  assert.equal(dispatches.length,3)
  console.log('PASS | original Codex app-server consumed one synthetic QQ reply without closing')
}finally{
  releaseWriter?.()
  store.close();db.close();server.stop(true)
  await Bun.sleep(2200)
  try {rmSync(folder,{recursive:true,force:true,maxRetries:3,retryDelay:200})} catch { console.log('Temporary mock files remain in',folder) }
}
