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
export function request(payload,onProgress,signal) {
  return new Promise(resolve=>{
    if(signal?.aborted)return resolve({error:'uncertain'})
    const proc=spawn(python(),['-B',join(root,'mail.py')],{cwd:root,env:env(),windowsHide:true,stdio:['pipe','pipe','ignore']})
    let data='',last,timer
    const stop=()=>proc.kill()
    const arm=()=>{clearTimeout(timer);timer=setTimeout(stop,payload.op==='send'?300000:65000)}
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop)}
    signal?.addEventListener('abort',stop,{once:true})
    arm()
    proc.on('error',()=>{cleanup();if(!last)resolve({error:'python'})})
    proc.stdin.on('error',()=>{})
    proc.stdout.on('data',b=>{
      data+=b.toString()
      if(data.length>2000000)return stop()
      // Progress records are newline-delimited. The final response ends at EOF.
      while(onProgress && data.includes('\n')){
        const end=data.indexOf('\n')
        try{
          const {progress}=JSON.parse(data.slice(0,end))
          data=data.slice(end+1)
          if(!progress?.ok)return stop()
          last=progress
          arm()
          onProgress(last)
        }catch{return stop()}
      }
    })
    proc.on('close',()=>{
      cleanup()
      let result
      try{result=JSON.parse(data)}catch{}
      if(last && !result?.ok){
        result={...last}
        if(last.partsSent<last.partsTotal)result.partError='分卷发送中断，未确认的部分不会自动重发'
      }
      resolve(result||{error:payload.op==='send'?'uncertain':'connection'})
    })
    proc.stdin.end(JSON.stringify(onProgress?{...payload,progress:true}:payload))
  })
}
