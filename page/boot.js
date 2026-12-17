(async()=>{
  const theme=await window.magpie?.ready
  if(location.hostname&&!['127.0.0.1','localhost','wails.localhost','[::1]'].includes(location.hostname)){
    document.getElementById('status').textContent='请在运行 Magpie 的本机访问邮件面板。'
    return
  }
  const options=await window.magpie?.options?.get?.().catch(()=>({}))
  location.replace('http://127.0.0.1:'+(Number(options?.port)||3498)+'/?theme='+(theme?.dark?'dark':'light'))
})()
