import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {Store} from './lib/store.mjs'
import {Mail} from './lib/engine.mjs'
import {settings} from './lib/transport.mjs'

const assets=new Map([['/',['panel.html','text/html']],['/panel.js',['panel.js','text/javascript']],['/panel.css',['panel.css','text/css']]])
const token=randomBytes(24).toString('hex')
const key=Symbol.for('magpie.codex.mail.v1')
let server,timer
function listen(port){
  const host='127.0.0.1:'+port
  const policy="default-src 'none'; script-src 'self' http://"+host+"; style-src 'self' http://"+host+"; connect-src 'self' http://"+host+"; frame-ancestors http://wails.localhost wails: http://localhost:* http://127.0.0.1:*; form-action 'none'; base-uri 'none'"
  return Bun.serve({hostname:'127.0.0.1',port,maxRequestBodySize:4096,async fetch(req){
    const path=new URL(req.url).pathname
    const mail=globalThis[key]
    if(!mail)return new Response(null,{status:503})
    const origin=req.headers.get('origin')
    const headers={'Cache-Control':'no-store','Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}
    if(req.headers.get('host')!==host || (origin && origin!=='null' && origin!=='http://'+host))return new Response(null,{status:403})
    if(req.method==='GET'&&assets.has(path)){
      const [file,mime]=assets.get(path)
      const body=readFileSync(join(import.meta.dir,'page',file),'utf8').replace('__INSTANCE__',token)
      return new Response(body,{headers:{...headers,'Content-Type':mime+'; charset=utf-8'}})
    }
    if(origin==='null')Object.assign(headers,{'Access-Control-Allow-Origin':'null','Access-Control-Allow-Headers':'Content-Type, X-Mail-UI','Access-Control-Allow-Methods':'POST'})
    if(req.method==='OPTIONS')return new Response(null,{status:204,headers})
    if(req.method!=='POST'||req.headers.get('X-Mail-UI')!==token||req.headers.get('content-type')!=='application/json')return new Response(null,{status:403})
    try{
      const p=await req.json()
      switch(path){
        case '/status':break
        case '/settings':mail.set(p);break
        case '/setup':settings();break
        case '/test':mail.test();break
        case '/poll':mail.next=0;break
        case '/track':return Response.json({tracked:await mail.trackRecent(),...mail.view()},{headers})
        case '/recover':return Response.json({result:await mail.recoverCompletion(p.thread,p.turn),...mail.view()},{headers})
        case '/recoveries':return Response.json({recoveries:await mail.recoveryCandidates(),...mail.view()},{headers})
        default:return new Response(null,{status:404,headers})
      }
      return Response.json(mail.view(),{headers})
    }catch(e){return Response.json({error:['请至少间隔一分钟','请先启用邮箱','电脑 ID 格式不正确'].includes(e.message)?e.message:'本机服务暂不可用'},{headers,status:400})}
  }})
}
export default {id:'magpie-codex-mail', async server(input,opts={}){
  if(timer)return {}
  const dir=input.directory,port=Number(opts.port||3498)
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('邮件服务端口无效')
  const start=()=>{
    if(server)return
    let db
    try{
      const g=JSON.parse(readFileSync(join(dir,'gateway.json'),'utf8'))
      if(Number(g.pid)!==process.ppid)return
      server=listen(port)
      db=new Store(join(dir,'codex-mail'))
      const mail=globalThis[key]=new Mail(db)
      clearInterval(timer)
      const tick=()=>mail.tick().catch(()=>{mail.issue='无法更新本地邮件状态，请检查配置'})
      timer=setInterval(tick,3000)
      void tick()
    }catch(e){
      server?.stop(true);server=null;db?.close()
      if(e.code!=='EADDRINUSE'&&e.code!=='ENOENT')console.error('[codex-mail]',e.code||e.name)
    }
  }
  timer=setInterval(start,4000)
  start()
  return {}
}}
