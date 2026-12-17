import os,sys,unittest,tempfile,time
from pathlib import Path
from email.message import EmailMessage
from email import policy
from email.parser import BytesParser
from unittest.mock import patch
from contextlib import contextmanager
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'transport'))
from account import cursor,dpapi
from mail import reply,files,make_message,clean,poll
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
    def test_real_qq_style(self):
        self.assertEqual(parse(incoming())['text'],'收到')
        self.assertEqual(parse(incoming('选第二项\n发件人：原作者\n原文'))['text'],'选第二项')
        self.assertEqual(parse(incoming('<div>下一步</div><blockquote>旧内容</blockquote>',True))['text'],'下一步')
        self.assertIsNone(parse(incoming('> 只有引用')))
        self.assertIsNone(parse(incoming('x'*6100)))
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
