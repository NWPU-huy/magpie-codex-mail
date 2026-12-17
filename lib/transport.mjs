import {spawn} from 'node:child_process'
import {existsSync,readdirSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'
const root=resolve(import.meta.dir,'..','transport')
const local=process.env.LOCALAPPDATA
export function revision() {
  try {return statSync(join(local,'MagpieCodexMail','account.bin')).mtimeMs}
  catch {return 0}
}
export function python(gui=false) {
  const file=gui?'pythonw.exe':'python.exe'
  const dir=join(local,'Programs','Python')
  if(existsSync(dir)) for (const version of readdirSync(dir).filter(n=>/^Python3\d+$/.test(n)).sort().reverse()){
    const path=join(dir,version,file)
    if (existsSync(path)) return path
  }
  return Bun.which(file)
}
function env() {
  return Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(LOCALAPPDATA|USERPROFILE|APPDATA|TEMP|TMP|SYSTEMROOT|WINDIR|HOMEPATH|HOMEDRIVE|PROGRAMFILES|PATH)$/i.test(k)))
}
export function settings() {
  const child=spawn(python(true),['-B',join(root,'setup.pyw')],{cwd:root,env:env(),stdio:'ignore',windowsHide:false})
  child.once('error',()=>{})
  child.unref()
}
export function request(payload) {
  return new Promise(resolve=>{
    const proc=spawn(python(),['-B',join(root,'mail.py')],{cwd:root,env:env(),windowsHide:true,stdio:['pipe','pipe','ignore']})
    let data=''
    const timer=setTimeout(()=>proc.kill(),65000)
    proc.on('error',()=>{clearTimeout(timer);resolve({error:'python'})})
    proc.stdin.on('error',()=>{})
    proc.stdout.on('data',b=>{data+=b.toString();if(data.length>2000000)proc.kill()})
    proc.on('close',()=>{
      clearTimeout(timer)
      try{resolve(JSON.parse(data))}
      catch{resolve({error:payload.op==='send'?'uncertain':'connection'})}
    })
    proc.stdin.end(JSON.stringify(payload))
  })
}
