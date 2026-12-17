import {uuid} from './lib/rollout.mjs'
export function onRequest(_body,ctx){
  if(ctx.agent!=='codex'||ctx.kind||!['local','magpie-key'].includes(ctx.origin)||!uuid.test(ctx.session))return
  const mail=globalThis[Symbol.for('magpie.codex.mail.v1')]
  if(!mail)return
  mail.watch(ctx.session.toLowerCase())
  ctx.report?.('ready')
}
