import os,sys,unittest,tempfile,time
from pathlib import Path
from email.message import EmailMessage
from email import policy
from email.parser import BytesParser
from unittest.mock import patch
from contextlib import contextmanager
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'transport'))
from account import cursor,dpapi
from mail import reply,files,make_message,clean,poll,deliver,MAX_BYTES
ACCOUNT={'user':'sender@example.com','to':'receiver@example.com','cursor':[1,0]}
TOKEN='f1a9'*8

def incoming(body='收到\n\n-----原始邮件-----\n旧消息',html=False):
    m=EmailMessage(policy=policy.SMTP)
    m['From']='Example <receiver@example.com>'
    m['To']=ACCOUNT['user']
    m['Subject']='回复: [MP-'+TOKEN+'] 桌面任务'
    m['In-Reply-To']='<mp.'+TOKEN+'@example.com>'
    m.set_content(body,subtype='html' if html else 'plain')
    return m

def parse(m):return reply(m.as_bytes(),ACCOUNT,{TOKEN})

class Transport(unittest.TestCase):
    def test_readable_subject_and_hidden_reply_id(self):
        title='资料 · 修改邮件自动回复规则'
        for kind in ('live','notice','ask','desktop','done'):
            m,_,_=make_message(ACCOUNT,dict(kind=kind,token=TOKEN,title=title,body='结果'))
            msg=BytesParser(policy=policy.default).parsebytes(m.as_bytes())
            self.assertIn(title,str(msg['Subject']))
            self.assertNotIn(TOKEN,str(msg['Subject'])+msg.get_body().get_content())
        r=incoming()
        r.replace_header('Subject','回复: '+str(msg['Subject']))
        r.replace_header('In-Reply-To',str(msg['Message-ID']))
        self.assertEqual(parse(r)['text'],'收到')
        del r['In-Reply-To']
        self.assertIsNone(parse(r))
        r['References']='<older@example.com> '+str(msg['Message-ID'])
        self.assertEqual(parse(r)['token'],TOKEN)
        r['In-Reply-To']='<mp.'+TOKEN+'@other.example.com>'
        self.assertIsNone(parse(r))
        del r['In-Reply-To']
        r.replace_header('References',str(msg['Message-ID'])+' <other@example.com>')
        self.assertIsNone(parse(r))
        old=incoming()
        del old['In-Reply-To']
        self.assertEqual(parse(old)['token'],TOKEN)
    def test_error_message_is_notification_only(self):
        m,count,skipped=make_message(ACCOUNT,dict(kind='error',token=TOKEN,title='资料 · 任务',body='本轮任务未完成。\n\n错误码：server_overloaded\nSelected model is at capacity.',acceptReplies=False))
        self.assertEqual((count,skipped),(0,0))
        self.assertIn('任务报错',str(m['Subject']))
        self.assertIn('不会自动重试',m.get_body().get_content())
    def test_stopped_message_is_notification_only(self):
        m,_,_=make_message(ACCOUNT,dict(kind='stopped',token='a'*32,title='root · 会话名',body='本轮已停止。',acceptReplies=False))
        self.assertIn('任务已中止',str(m['Subject']))
        self.assertNotIn('直接回复本邮件',m.get_body().get_content())
    def test_identical_titles_resolve_only_the_direct_parent(self):
        a,b=TOKEN,'a'*32
        r=incoming()
        r.replace_header('Subject','回复: 【任务完成】项目 · 相同名称')
        r.replace_header('In-Reply-To','<mp.'+b+'@example.com>')
        r['References']='<mp.'+a+'@example.com> <mp.'+b+'@example.com>'
        self.assertIsNone(parse(r))
        self.assertEqual(reply(r.as_bytes(),ACCOUNT,{a,b})['token'],b)
        r.replace_header('Subject','自动回复: 【任务完成】项目 · 相同名称')
        self.assertIsNone(reply(r.as_bytes(),ACCOUNT,{a,b}))
    def test_real_qq_style(self):
        self.assertEqual(parse(incoming())['text'],'收到')
        self.assertEqual(parse(incoming('选第二项\n发件人：原作者\n原文'))['text'],'选第二项')
        self.assertEqual(parse(incoming('<div>下一步</div><blockquote>旧内容</blockquote>',True))['text'],'下一步')
        self.assertIsNone(parse(incoming('> 只有引用')))
        self.assertIsNone(parse(incoming('x'*6100)))
    def test_original_mail_dividers(self):
        for divider in ('         原始邮件', '\u3000原邮件\xa0', '\ufeff原始\u200b邮\u2060件',
                        '—— 原始邮件 ——', '原 始 邮 件', 'Original Message', 'ORIGINAL\xa0MESSAGE：'):
            with self.subTest(divider=divider):
                body='第一行\n\n第二行\n\n'+divider
                self.assertEqual(parse(incoming(body))['text'],'第一行\n\n第二行')
                self.assertEqual(parse(incoming(body+'\n旧内容'))['text'],'第一行\n\n第二行')
        self.assertIsNone(parse(incoming('原始邮件\n旧内容')))
    def test_original_mail_label_outside_html_quote(self):
        body='<div>继续</div><div>&nbsp;<span>原始</span>邮件&nbsp;</div><blockquote>旧内容</blockquote>'
        self.assertEqual(parse(incoming(body,True))['text'],'继续')
        body='<p>第一行</p><div>继续</div>&nbsp;<span>原始邮件</span><hr>旧内容'
        self.assertEqual(parse(incoming(body,True))['text'],'第一行\n继续')
        self.assertIsNone(parse(incoming('<p>原始邮件</p><div class="quote">旧内容</div>',True)))
    def test_invisible_padding_cannot_start_a_turn(self):
        self.assertIsNone(parse(incoming('\ufeff\n\u2060\n原始邮件\n旧内容')))
        self.assertEqual(parse(incoming('继续 👩\u200d💻\n\u2060\n原始邮件'))['text'],'继续 👩\u200d💻')
    def test_original_mail_mentions_are_body_text(self):
        body='请保留原始邮件\n原始邮件中的附件请单独保存。\nOriginal Message is a label.\n- 原始邮件\n- 回复'
        self.assertEqual(parse(incoming(body))['text'],body)
    def test_headers(self):
        for key,value in [('From','different@example.com'),('To','other@example.com'),('Subject','回复: [MP-'+'a'*32+']'),('In-Reply-To','<mp.'+'a'*32+'@example.com>')]:
            m=incoming();m.replace_header(key,value)
            self.assertIsNone(parse(m))
        for key,value in [('Auto-Submitted','auto-replied'),('X-Autoreply','yes'),('Authentication-Results','example.com; dmarc=fail'),('Precedence','bulk')]:
            m=incoming();m[key]=value;self.assertIsNone(parse(m))
    def test_attachments(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);root=base/'项目';root.mkdir()
            for name in ['成果.pdf','old.txt','密码.txt','config.json','secret.txt','key.pem','x.cmd','leak.txt','new.md']:
                (root/name).write_bytes(b'example')
            (root/'leak.txt').write_bytes(b'-----BEGIN PRIVATE KEY-----')
            (base/'outside.pdf').write_bytes(b'dummy')
            os.utime(root/'old.txt',(1,1))
            os.link(root/'new.md',root/'hard.md')
            (root/'big.zip').write_bytes(b'0'*(12*1024*1024+1))
            paths=[p.name for p in root.iterdir()]+['../outside.pdf',str(base/'outside.pdf'),'//server/share/example.pdf','/D:/other/out.txt']
            now=time.time()*1000
            job=dict(kind='done',paths=paths,cwd=str(root),start=now-10000,end=now,token=TOKEN,title='测试',body='结果')
            data,n=files(job)
            self.assertEqual(data,[('成果.pdf',b'example')])
            m,count,_=make_message(ACCOUNT,job)
            self.assertEqual(count,1)
            received=BytesParser(policy=policy.default).parsebytes(m.as_bytes())
            self.assertEqual(next(received.iter_attachments()).get_filename(),'成果.pdf')
            self.assertEqual(str(received['To']),ACCOUNT['to'])
    def test_skip_summary_has_reasons_not_file_names_or_contents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'report(1).pdf').write_bytes(b'new')
            (root/'draft.docx').write_bytes(b'old')
            os.utime(root/'draft.docx',(1,1))
            (root/'folder').mkdir()
            with (root/'huge.zip').open('wb') as big:big.truncate(MAX_BYTES+1)
            paths=['folder','old-path.zip','missing.pdf','draft.docx','huge.zip','../other.docx','report(1).pdf']
            now=time.time()*1000
            job=dict(kind='done',paths=paths,cwd=tmp,start=now-10000,end=now,token=TOKEN,title='项目',body='完成')
            with patch('mail.smtp') as fake:
                result=deliver(ACCOUNT,job)
                msg=fake.return_value.__enter__.return_value.send_message.call_args.args[0]
            self.assertEqual((result['attachments'],result['skipped']),(1,6))
            note=result['skipSummary']
            for item in ('文件夹不能直接附送 × 1','找不到文件 × 2','本轮开始前的旧文件 × 1',
                         '单个文件超过 12 MiB × 1','工作目录以外 × 1'):
                self.assertIn(item,note)
            body=msg.get_body().get_content()
            self.assertIn(note,body)
            for name in paths[:-1]:
                self.assertNotIn(name,body)
            self.assertNotIn(tmp,note)
            self.assertEqual([p.get_filename() for p in msg.iter_attachments()],['report(1).pdf'])
    def test_attachment_count_total_and_unavailable_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            names=[f'{i}.txt' for i in range(9)]
            for name in names:(root/name).write_bytes(b'abc')
            now=time.time()*1000
            job=dict(kind='done',paths=names,cwd=tmp,start=now-10000,end=now,token=TOKEN,title='项目',body='完成')
            msg,n,k=make_message(ACCOUNT,job)
            self.assertEqual((n,k),(8,1))
            self.assertIn('8 个附件上限',msg.get_body().get_content())
            with patch('mail.MAX_BYTES',5):
                msg,n,k=make_message(ACCOUNT,job)
                self.assertEqual((n,k),(1,8))
                self.assertIn('合计会超过',msg.get_body().get_content())
            msg,n,k=make_message(ACCOUNT,dict(job,cwd=str(root/'missing')))
            self.assertEqual((n,k),(0,9))
            self.assertIn('工作目录不可用',msg.get_body().get_content())
    def test_163_missing_uidnext(self):
        class Mailbox:
            initial_count=0
            def response(self,key):return key,[b'1' if key=='UIDVALIDITY' else None]
            def fetch(self,seq,keys):
                assert keys=='(UID)'
                return 'OK',[b'1 (UID 1797443105)']
        m=Mailbox();self.assertEqual(cursor(m),[1,0]);m.initial_count=1
        self.assertEqual(cursor(m),[1,1797443105])
    def test_only_matched_bodies(self):
        calls=[]
        class Mailbox:
            initial_count=2
            def response(self,key):return key,[b'1' if key=='UIDVALIDITY' else b'3']
            def uid(self,cmd,*args):
                if cmd=='SEARCH':
                    assert args==(None,'UID','1:2')
                    return 'OK',[b'1 2']
                uid,fields=args
                assert 'BODY.PEEK' in fields
                m=incoming()
                if uid=='1':m.replace_header('From','other@example.com')
                if 'HEADER.FIELDS' not in fields:calls.append(uid)
                return 'OK',[(b'1 FETCH',m.as_bytes())]
        @contextmanager
        def mock(a):yield Mailbox()
        with patch('mail.imap',mock):
            res=poll(ACCOUNT,dict(tokens=[TOKEN]))
            self.assertEqual(res['cursor'],[1,2]);self.assertEqual(calls,['2'])
            self.assertEqual(res['answers'][0]['text'],'收到')
    def test_encryption(self):
        if sys.platform=='win32':
            b=dpapi(b'example test');self.assertNotEqual(b,b'example test');self.assertEqual(dpapi(b,True),b'example test')

if __name__=='__main__':unittest.main()
