"""Single-operation mail transport. Only JSON passes over the local stdio pipes."""
import sys, re, json, mimetypes, ssl, imaplib, smtplib, os
from collections import Counter
from email.message import EmailMessage
from email.parser import BytesParser
from email import policy
from email.utils import formatdate
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote
from account import load, location, imap, smtp, cursor

TOKEN = re.compile(r'\bMP-([a-f0-9]{32})\b',re.I)
SAFE_EXT=set('pdf docx xlsx pptx doc xls ppt odt ods odp csv tsv md txt rst png jpg jpeg gif webp bmp svg mp3 wav m4a mp4 mov webm zip 7z tar gz py js mjs ts jsx tsx css html c cpp h ino java rs go v sv vhd mat ipynb'.split())
PRIVATE=re.compile(r'(?:^|[/\\_. -])(?:auth|private|secrets?|credentials?|session|login|passwords?|tokens?|cookies?|id_rsa|passwd|config|backups?|授权码|密钥|密码|账号|凭据)(?:$|[/\\_. -])',re.I)
MAX_BYTES=12*1024*1024
MAX_MESSAGE=400000

class SkipAttachment(Exception):
    """Only static, path-free labels may appear in the delivery report."""

def skip_summary(reasons):
    return '；'.join(f'{reason} × {count}' for reason,count in reasons.items())

def files(job,reasons=None):
    if not job.get('paths'): return [],0
    if reasons is None:reasons=Counter()
    try:
        root=Path(job['cwd']).resolve(strict=True)
        if not root.is_dir():raise OSError()
    except (OSError,ValueError,RuntimeError,KeyError,TypeError):
        reasons['工作目录不可用']+=len(job['paths'])
        return [],len(job['paths'])
    total=0
    chosen=[]
    skipped=0
    seen=set()
    for link in job['paths'][:50]:
        try:
            val=unquote(link.strip()).strip('<>')
            val=re.sub(r'^file:///(?=[A-Za-z]:)', '',val, flags=re.I)
            val=re.sub(r'^/(?=[A-Za-z]:[/\\])','',val)
            if val.startswith(('//','\\\\')) or ':' in val[2:] or '?' in val or '\0' in val:
                raise SkipAttachment('不是有效的本地文件路径')
            p=Path(val)
            if not p.is_absolute(): p=root/p
            if not p.is_relative_to(root) or '..' in p.parts:raise SkipAttachment('工作目录以外')
            rel=p.relative_to(root)
            if PRIVATE.search(str(rel)) or any(x.startswith('.') or x in ('node_modules','__pycache__') for x in rel.parts):
                raise SkipAttachment('受保护路径')
            current=root
            for part in rel.parts:
                current=current/part
                if current.is_symlink() or getattr(current,'is_junction',lambda:False)():raise SkipAttachment('链接或重定向路径')
            if p.resolve(strict=True)!=p:raise SkipAttachment('链接或重定向路径')
            if p.is_dir():raise SkipAttachment('文件夹不能直接附送')
            if not p.is_file() or p.suffix.lower().lstrip('.') not in SAFE_EXT:raise SkipAttachment('不支持的文件类型')
            if p in seen:continue
            seen.add(p)
            if len(chosen)>=8:raise SkipAttachment('已达 8 个附件上限')
            with p.open('rb') as f:
                stat=os.fstat(f.fileno())
                if stat.st_nlink!=1:raise SkipAttachment('硬链接')
                if stat.st_size>MAX_BYTES:raise SkipAttachment('单个文件超过 12 MiB')
                if stat.st_mtime*1000 < job['start']-2000:raise SkipAttachment('本轮开始前的旧文件')
                if stat.st_mtime*1000 > job['end']+2000:raise SkipAttachment('本轮结束后有改动')
                if total+stat.st_size>MAX_BYTES:raise SkipAttachment('附件合计会超过 12 MiB')
                data=f.read(MAX_BYTES-total+1)
                if len(data)!=stat.st_size or os.fstat(f.fileno()).st_mtime_ns!=stat.st_mtime_ns:raise SkipAttachment('读取期间文件有改动')
            if re.search(rb'-----BEGIN [\w ]*PRIVATE KEY-----|\bsk-[\w-]{20,}|(?:password|api_key|access_token)\s*[:=]\s*["\x27]?[^\s"\x27]{8,}',data,re.I):
                raise SkipAttachment('疑似含敏感信息')
            total+=len(data)
            chosen.append((p.name,data))
        except SkipAttachment as exc:reason=str(exc)
        except FileNotFoundError:reason='找不到文件'
        except (OSError,ValueError,RuntimeError,KeyError,TypeError):reason='无法读取或核实文件'
        else:continue
        reasons[reason]+=1
        skipped+=1
    return chosen, skipped

def make_message(a,job,reasons=None):
    token=job['token']
    if not re.fullmatch('[a-f0-9]{32}',token): raise ValueError()
    kind=job['kind']
    category={'test':'连接测试','done':'任务完成','ask':'等待回复','live':'等待回复','notice':'请在本机处理','desktop':'任务提问','error':'任务报错','stopped':'任务已中止'}[kind]
    msg=EmailMessage(policy=policy.SMTP)
    msg['From']=a['user']
    msg['To']=a['to']
    msg['Reply-To']=a['user']
    msg['Date']=formatdate(localtime=True)
    msg['Message-ID']='<mp.'+token+'@'+a['user'].split('@')[1]+'>'
    title=' '.join(job['title'].split())[:170]
    msg['Subject']='【'+category+'】'+title
    msg['Auto-Submitted']='auto-generated'
    msg['X-Auto-Response-Suppress']='All'
    if reasons is None:reasons=Counter()
    items,skipped=files(job,reasons) if kind in ('done','ask') else ([],0)
    if kind=='test': items=[('Magpie-mail-test.txt','邮件附件测试成功。\n此文件仅含示例文字，没有任何任务内容。\n'.encode())]
    if job.get('obsolete'):
        action='会话已有新一轮，请到最新一轮继续。'
    elif kind in ('error','stopped'):
        action='请打开原 Codex 会话查看详情。此邮件仅用于报告任务状态，不会自动重试。'
    elif not job.get('acceptReplies',True):
        action='已关闭邮件回复，请到原会话继续。'
    elif kind=='notice':
        action='此项需在本机处理，请勿回复口令、验证码或授权信息。'
    elif kind=='test':
        action='请用指定 QQ 邮箱直接回复“收到”。回信仅用于验证收件通道，不会启动任务。'
    elif kind=='live':
        action='直接回复本邮件。单题可写答案或选项序号，多题请按题号逐行作答，例如 1. A 和 2. B。'
    elif kind=='desktop':
        action='直接回复本邮件。单题可写答案或选项序号，多题请按题号逐行作答。回复会等这一轮结束后作为下一条输入。阻塞弹窗须在桌面操作，本机回答后回信失效。'
    else:
        action='直接回复本邮件，回信内容将作为同一会话的下一条用户输入。'
    sections=[category+'  /  '+title,job['body'][:6500]]
    if items: sections+=['随信附件（%d）\n'%len(items)+'\n'.join('• '+n for n,_ in items)]
    if skipped: sections+=['未附上 %d 项：%s。请到原会话查看。'%(skipped,skip_summary(reasons))]
    sections+=[action]
    if kind!='notice' and job.get('acceptReplies',True):
        sections+=['请保留原主题，把回复写在引用文字上方。每封邮件只接受一次回复，最长有效期 48 小时。新一轮开始后旧邮件失效。']
    sections+=['—— Magpie · Codex 邮件 ——']
    msg.set_content('\n\n'.join(sections),charset='utf-8',cte='base64')
    for name,data in items:
        mt=mimetypes.guess_type(name)[0] or 'application/octet-stream'
        major,minor=mt.split('/',1)
        msg.add_attachment(data,maintype=major,subtype=minor,filename=name)
    return msg,len(items),skipped

def deliver(a,job):
    reasons=Counter()
    msg,n,skipped=make_message(a,job,reasons)
    accepted=False
    sending=False
    try:
        with smtp(a) as client:
            sending=True
            client.send_message(msg)
            accepted=True
    except (smtplib.SMTPDataError,smtplib.SMTPRecipientsRefused,smtplib.SMTPSenderRefused) as exc:
        return {'error':'smtp_rejected','code':getattr(exc,'smtp_code',0)}
    except Exception:
        if not accepted:
            if sending:return {'error':'uncertain'}
            raise
    return {'ok':True,'attachments':n,'skipped':skipped,'skipSummary':skip_summary(reasons)}

class Extract(HTMLParser):
    blocks=('p','div','li','tr')
    def __init__(self):
        super().__init__()
        self.parts=[]
        self.ignore=False
        self.hidden=0
        self.after_block=False
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style','head'):self.hidden+=1
        if tag in ('blockquote','hr') or any(re.search('quote|mailoriginal|divrplyfwdmsg|appendonsend|originalcontent|signature',v or '',re.I) for k,v in attrs if k in ['id','class']):self.ignore=True
        if tag=='br' or tag in self.blocks:
            self.parts.append('\n')
            self.after_block=False
    def handle_endtag(self,tag):
        if tag in ('script','style','head'):self.hidden=max(self.hidden-1,0)
        if tag in self.blocks:self.after_block=True
    def handle_data(self,text):
        if self.ignore or self.hidden:return
        # An inline quote label can follow a closing block without a <br>.
        if self.after_block:
            if not text.strip():return
            self.parts.append('\n')
            self.after_block=False
        self.parts.append(text)

# QQ may put a plain label outside the quoted block. Match the entire line
# so a sentence mentioning the original message stays in the reply.
ORIGINAL_LABEL=re.compile(
    r'(?:[-_–—－]{2,}\s*)?(?:原\s*(?:始\s*)?邮\s*件|original\s+message)'
    r'(?:\s*[:：])?(?:\s*[-_–—－]{2,})?',re.I)
LABEL_FORMATTING=str.maketrans('','','\ufeff\u2060\u200c\u200d\u200e\u200f')
QUOTE=re.compile(r'^(?:>|-{2,}\s*(?:原始邮件|原邮件|转发|original message|forwarded message)|_{5,}|On .+wrote\s*[:：]|(?:发件人|发送时间|原始邮件|From|Sent|Date|主题)\s*[:：]|在.{1,220}写道\s*[:：]|.*<[^>]+@[^>]+>.*写道|--\s*$|(?:发自|来自|发送自).{0,18}(?:邮箱|iPhone|iPad|Android)|Sent from my|获取 Outlook|—— Magpie|请保留原主题)',re.I)
def clean(msg):
    part=msg.get_body(preferencelist=('plain','html'))
    if not part:return ''
    s=part.get_content()
    if part.get_content_type()=='text/html':
        extract=Extract();extract.feed(s);s=''.join(extract.parts)
    lines=[]
    for line in s.replace('\u200b','').replace('\xa0',' ').splitlines():
        label=line.translate(LABEL_FORMATTING).strip()
        if ORIGINAL_LABEL.fullmatch(label) or QUOTE.match(label):break
        # Preserve joiners in actual text (including emoji), not empty padding.
        lines.append(line.rstrip() if label else '')
    text='\n'.join(lines).strip()
    if not text or len(text)>6000 or TOKEN.search(text) or re.search(r'[\x00-\x08\x0b-\x1f]',text):return ''
    return text

def match_headers(msg,a,tokens):
    def addresses(name):
        return [ad.addr_spec.lower() for header in msg.get_all(name,[]) for ad in header.addresses]
    if len(msg.get_all('From',[]))!=1 or addresses('From')!=[a['to'].lower()] or a['user'].lower() not in addresses('To'):return
    if addresses('Sender') and addresses('Sender')!=[a['to'].lower()]:return
    if str(msg.get('Auto-Submitted','no')).lower()!='no' or msg.get('List-Id') or msg.get('X-Autoreply') or msg.get('X-Autorespond') or str(msg.get('Precedence','')).lower() in ['bulk','list','junk']:return
    if any(len(msg.get_all(k,[]))>1 for k in ('Subject','In-Reply-To','References')):return
    subject=str(msg.get('Subject',''))
    # The name itself may describe an auto-reply or forwarding feature.
    prefix=re.split(r'【(?:任务完成|等待回复|任务提问|请在本机处理|连接测试)】',subject,1)[0]
    if re.search(r'自动回复|自动答复|回复助手|auto.?reply|out of office|delivery status|退信|转发|\bfwd?\s*[:：]',prefix,re.I):return
    legacy=TOKEN.findall(subject)
    if len(legacy)>1:return
    # Direct parent takes precedence. Never search earlier ancestors for an
    # active task or infer the target from a human-readable conversation name.
    parent=str(msg.get('In-Reply-To','')).strip()
    refs=str(msg.get('References','')).strip()
    if parent or refs:
        ids=re.findall(r'<[^<>\s]+>',parent or refs)
        if not ids or (parent and len(ids)!=1):return
        domain=re.escape(a['user'].rsplit('@',1)[1])
        match=re.fullmatch(r'<mp\.([a-f0-9]{32})@'+domain+r'>',ids[-1],re.I)
        if not match:return
        token=match[1].lower()
        if legacy and legacy[0].lower()!=token:return
    elif legacy:
        token=legacy[0].lower()  # Replies to notifications from earlier versions.
    else:return
    if token not in tokens:return
    if re.search(r'\b(?:dkim|dmarc|spf)\s*=\s*(?:fail|softfail|permerror)\b',' '.join(str(h) for h in msg.get_all('Authentication-Results',[])),re.I):return
    return token

def reply(raw,a,tokens):
    msg=BytesParser(policy=policy.default).parsebytes(raw)
    token=match_headers(msg,a,tokens)
    if not token:return
    text=clean(msg)
    if not text:return
    return {'token':token,'text':text}

def poll(a,args):
    tokens=set(args['tokens'])
    with imap(a) as m:
        validity,high=cursor(m)
        prev,low=args.get('cursor') or a['cursor'] or [validity,high]
        if validity!=prev:return {'cursor':[validity,high],'answers':[],'reset':True}
        if high<=low or not tokens:return {'cursor':[validity,max(low,high)],'answers':[]}
        # NetEase may return an empty result for FROM/SUBJECT even on a direct
        # QQ reply. Only fetch envelope fields for new UIDs and match locally.
        status,lines=m.uid('SEARCH',None,'UID',f'{low+1}:{high}')
        if status!='OK':raise imaplib.IMAP4.error('Search')
        ids=sorted(int(x) for x in lines[0].split() if low<int(x)<=high)
        answers=[]
        for uid in ids[:20]:
            status,parts=m.uid('FETCH',str(uid),'(BODY.PEEK[HEADER.FIELDS (SUBJECT FROM TO SENDER IN-REPLY-TO REFERENCES AUTO-SUBMITTED PRECEDENCE LIST-ID AUTHENTICATION-RESULTS X-AUTOREPLY X-AUTORESPOND)])')
            if status!='OK':raise imaplib.IMAP4.error('Headers')
            head=next((p[1] for p in parts if isinstance(p,tuple)),b'')
            if not head:continue
            try:
                if not match_headers(BytesParser(policy=policy.default).parsebytes(head,headersonly=True),a,tokens):continue
            except (ValueError,TypeError,UnicodeError,AttributeError,LookupError,RecursionError):continue
            status,parts=m.uid('FETCH',str(uid),'(BODY.PEEK[]<0.400001>)')
            if status!='OK':raise imaplib.IMAP4.error('Fetch')
            raw=next((p[1] for p in parts if isinstance(p,tuple)),b'')
            if not raw or len(raw)>MAX_MESSAGE: continue
            try: item=reply(raw,a,tokens)
            except (ValueError,TypeError,UnicodeError,AttributeError,LookupError,RecursionError):continue
            if item:answers.append(item)
        return {'cursor':[validity,ids[19] if len(ids)>20 else high],'answers':answers}

def main(args):
    if not location().exists():return {'error':'setup'}
    a=load()
    if args['op']=='info':return {key:a[key] for key in ('user','to','identity','cursor')}
    if args.get('identity')!=a['identity']:return {'error':'changed'}
    if args['op']=='send':return deliver(a,args['job'])
    if args['op']=='poll':return poll(a,args)
    raise ValueError()

if __name__=='__main__':
    try: result=main(json.loads(sys.stdin.buffer.read()))
    except smtplib.SMTPAuthenticationError:result={'error':'smtp_auth'}
    except imaplib.IMAP4.error:result={'error':'imap'}
    except ssl.SSLError:result={'error':'tls'}
    except (OSError,smtplib.SMTPException):result={'error':'connection'}
    except Exception:result={'error':'local'}
    sys.stdout.buffer.write(json.dumps(result,ensure_ascii=True).encode())
