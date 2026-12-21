import {basename} from 'node:path'
export function validDevice(id) {
  return typeof id==='string' && /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,31}$/u.test(id) &&
    !/^MP-[a-f0-9]{32}$/i.test(id) && !/^(?:sk-|ghp_|github_pat_)/i.test(id)
}

// A fresh email can request a menu, never start a job directly. Restrict
// natural-language recognition to a single short, standalone question.
export function inquiry(text){
  if(typeof text!=='string'||text.length>120 || /[\r\n]/.test(text.trim()))return null
  const match=text.trim().match(/^(?:[【[]([^】\]]{1,32})[】\]]\s*)?(.+)$/u)
  if(!match)return null
  const q=match[2].replace(/[\s，,。!！?？]/g,'')
  if(q.replace(/请问|请|帮我|我想知道|我想|想要|先|询问|问|告诉我|查一下|查询|查看|看看|显示|列出来|列出|列一下|给我|发我|一下|我|能够|能|可以|目前|现在|当前|本机|这台电脑|在|的|都|还|已有|已经|有|所有|可用|支持|创建|新建|开启|打开|发起|建|开|哪些|什么|项目|工程|新|对话|聊天|会话|列表|清单|吗|呢|上|中|里|下|可|以|一共|个/g,'') ||
     !/(项目|工程)/.test(q) || !/哪些|什么|列表|清单|列出|查询|查看/.test(q))return null
  return {device:match[1]?.trim()||''}
}
export function listing(rows){
  const counts=new Map()
  for(const r of rows)counts.set(r.name,(counts.get(r.name)||0)+1)
  return rows.map((r,i)=>{
    const extra=counts.get(r.name)>1?' · '+basename(r.cwd).replace(/[\r\n]/g,' ').slice(0,60)+' · '+r.id.slice(-6):''
    return (i+1)+'. '+r.name+extra
  }).join('\n')
}
export function selection(text,rows){
  const [first,...rest]=text.trim().split(/\r?\n/)
  const m=first.trim().match(/^(?:第\s*)?([1-9]\d{0,2})(?:号|个)?(?:[.、:：，, \t]+(.*))?$/)
  let row,heading
  if(m){row=rows[Number(m[1])-1];heading=m[2]?.trim()||''}
  else {
    const hits=rows.filter(r=>r.name===first.trim())
    if(hits.length===1)row=hits[0]
  }
  const task=rest.join('\n').trim()
  const title=task && heading?heading:''
  if(!row || !(task||heading) || title.length>80 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]|授权码|密码|私钥|api[_ -]?key|password|secret|token|sk-/i.test(title))return null
  return {row,title,text:task||heading}
}
