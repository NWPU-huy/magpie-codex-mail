"""Local user scope only. No application password is passed through a command line."""
import ctypes as ct
from ctypes import wintypes as wt
import imaplib
import smtplib
import ssl
import os
from pathlib import Path
import json
import re
import tempfile
from contextlib import contextmanager

def location():
    return Path(os.environ['LOCALAPPDATA']) / 'MagpieCodexMail' / 'account.bin'

class Blob(ct.Structure):
    _fields_ = [('length', wt.DWORD), ('data', ct.POINTER(ct.c_ubyte))]

def dpapi(data, decrypt=False):
    source = Blob(len(data), ct.cast(ct.create_string_buffer(data), ct.POINTER(ct.c_ubyte)))
    target = Blob()
    crypt = ct.WinDLL('crypt32', use_last_error=True)
    func = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    if not func(ct.byref(source), None, None, None, None, 1, ct.byref(target)):
        raise ct.WinError(ct.get_last_error())
    try:
        return ct.string_at(target.data, target.length)
    finally:
        ct.memset(target.data, 0, target.length)
        ct.windll.kernel32.LocalFree(target.data)

def save(data):
    file = location()
    file.parent.mkdir(parents=True, exist_ok=True)
    encrypted = dpapi(json.dumps(data,ensure_ascii=False).encode())
    with tempfile.NamedTemporaryFile(dir=file.parent,delete=False) as out:
        out.write(encrypted)
    os.replace(out.name,file)

def load():
    return json.loads(dpapi(location().read_bytes(), True))

@contextmanager
def smtp(account):
    ctx = ssl.create_default_context()
    with smtplib.SMTP_SSL(account['smtp'],account['smtp_port'],timeout=20,context=ctx) as s:
        s.ehlo()
        s.login(account['user'],account['password'])
        yield s

@contextmanager
def imap(account):
    ctx = ssl.create_default_context()
    stage='connect'
    try:
        with imaplib.IMAP4_SSL(account['imap'],account['imap_port'],ssl_context=ctx,timeout=20) as m:
            stage='login'
            m.login(account['user'],account['password'])
            if 'ID' in m.capabilities:
                stage='identify'
                imaplib.Commands.setdefault('ID', ('AUTH','SELECTED'))
                m._simple_command('ID','("name" "MagpieMail" "version" "0.1.1" "vendor" "MagpieMail" "support-email" "' + account['user'] + '")')
            stage='inbox'
            status,data=m.select('INBOX',readonly=True)
            if status!='OK':
                raise imaplib.IMAP4.error(str(data))
            m.initial_count=int(data[0] or 0)
            stage='read'
            yield m
            stage='logout'
    except imaplib.IMAP4.error as exc:
        if isinstance(exc,MailboxError):raise
        if 'unsafe login' in str(exc).lower():stage='policy'
        raise MailboxError(stage) from None

class MailboxError(imaplib.IMAP4.error):
    pass

def cursor(m):
    v=m.response('UIDVALIDITY')[1][0]
    nxt=m.response('UIDNEXT')[1][0]
    source='EXAMINE'
    if not v:
        source='STATUS'
        try:
            ok,data=m.status('INBOX','(UIDVALIDITY UIDNEXT)')
            if ok=='OK':
                fields=dict(re.findall(rb'(UIDVALIDITY|UIDNEXT)\s+([0-9]+)',b' '.join(data).upper()))
                v=fields.get(b'UIDVALIDITY',v)
                nxt=fields.get(b'UIDNEXT',nxt)
        except imaplib.IMAP4.error:pass
    if not nxt and not m.initial_count:
        source='EMPTY'
        nxt=b'1'
    if not nxt:
        source='FETCH'
        typ,data=m.fetch(str(m.initial_count),'(UID)')
        match=re.search(rb'\bUID\s+(\d+)',data[0] or b'') if typ=='OK' else None
        if match:nxt=int(match[1])+1
    if not (v and nxt):raise MailboxError('cursor')
    m.cursor_source=source
    return [int(v),int(nxt)-1]

def validate(a):
    with smtp(a): pass
    with imap(a) as m:
        a['cursor']=cursor(m)
        a['cursor_source']=m.cursor_source
