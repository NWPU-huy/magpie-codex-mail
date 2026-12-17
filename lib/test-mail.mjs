import {randomBytes} from 'node:crypto'

export function testJob(identity,now=Date.now()) {
  return {identity,kind:'test',key:'test:'+now,title:'Magpie 邮件收发验证',created:now,token:randomBytes(16).toString('hex'),
    body:'这是一封来自你电脑的测试邮件，用来验证 163 发件、QQ 收件和附件。附件是一个纯文本样例。\n\n直接在 QQ 邮箱点“回复”，在邮件顶部写上“收到”即可。',state:'out',attempts:0}
}
