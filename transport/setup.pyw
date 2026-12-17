from account import *
import re, threading, queue, uuid
from tkinter import Tk, StringVar
from tkinter import ttk
import sys

def setup():
    root=Tk()
    root.title('Magpie  ·  Codex 邮件设置  ·  收发分步验证')
    root.resizable(False,False)
    root.configure(bg='white')
    theme=ttk.Style()
    theme.theme_use('clam')
    theme.configure('.',font=('Microsoft YaHei UI',10),background='white',foreground='#203832')
    theme.configure('TEntry',padding=6,fieldbackground='#f7faf9')
    theme.configure('TButton',background='#126653',foreground='white',padding=8)
    theme.map('TButton',background=[('active','#185844'),('disabled','#859890')])
    f=ttk.Frame(root,padding=(25,20))
    f.grid()
    ttk.Label(f,text='连接任务邮箱  ·  分步验证',font=('Microsoft YaHei UI',16,'bold')).grid(row=0,column=0,columnspan=2,sticky='w')
    ttk.Label(f,text='为完成简报、成果附件和问题回复启用本机收发。',foreground='#60736c').grid(row=1,column=0,columnspan=2,pady=(5,14),sticky='w')
    try:
        old=load()
    except Exception:
        old={}
    fields={}
    defaults={'user':'','to':'','smtp':'smtp.163.com','smtp_port':'465','imap':'imap.163.com','imap_port':'993','password':''}
    if len(sys.argv)==3:
        defaults.update(user=sys.argv[1],to=sys.argv[2])
    labels=['发件邮箱','接收与回复邮箱','SMTP 服务器','SMTP 加密端口','IMAP 服务器','IMAP 加密端口','客户端授权码']
    for row,(key,label) in enumerate(zip(defaults,labels),2):
        ttk.Label(f,text=label).grid(row=row,column=0,sticky='w',pady=4,padx=(0,16))
        ent=ttk.Entry(f,width=31,show='●' if key=='password' else '')
        ent.grid(row=row,column=1,pady=4,sticky='ew')
        if key!='password': ent.insert(0,str(old.get(key,defaults[key])))
        fields[key]=ent
    msg=StringVar(value='仅在本机输入授权码。保存前检查 SMTP 和 IMAP，\n通过后由当前 Windows 用户加密保存。')
    ttk.Label(f,textvariable=msg,foreground='#386558',wraplength=395,justify='left').grid(row=10,column=0,columnspan=2,pady=13,sticky='w')
    results=queue.Queue()
    def check(a):
        try:
            with smtp(a): pass
            with imap(a) as m:
                a['cursor']=cursor(m)
                a['cursor_source']=m.cursor_source
            save(a)
            results.put('ok')
        except smtplib.SMTPAuthenticationError: results.put('SMTP 登录失败，请检查发件邮箱的授权码及服务开关。')
        except MailboxError as exc:
            results.put('SMTP 已通过，设置尚未保存。'+{
                'login':'IMAP 登录被拒绝。','identify':'IMAP 客户端标识被拒绝。','inbox':'IMAP 已登录，收件箱只读访问被拒绝。',
                'cursor':'IMAP 已登录，无法取得邮件序号。','read':'IMAP 已登录，邮件元数据读取失败。',
                'policy':'IMAP 服务返回 Unsafe Login，请检查网易邮箱的登录提醒。'
            }.get(str(exc),'IMAP 连接失败。'))
        except Exception as e: results.put('未保存。请检查网络和邮箱设置。'+type(e).__name__)
    def wait():
        if results.empty():
            root.after(150,wait)
            return
        result=results.get()
        if result=='ok':
            fields['password'].delete(0,'end')
            msg.set('连接成功，授权码已加密保存。可以关闭此窗口。')
            root.after(2600,root.destroy)
        else:
            msg.set(result)
            button.config(state='normal')
    def start():
        a={k:e.get().strip() for k,e in fields.items()}
        if not all(re.fullmatch(r'[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}',a[k],re.ASCII) for k in ['user','to']) or a['user'].lower()==a['to'].lower():
            msg.set('请输入两个不同的完整邮箱地址。');return
        if not a['password'] or not all(re.fullmatch(r'[a-zA-Z0-9.-]+',a[k]) and a[k+'_port'].isdecimal() and 0<int(a[k+'_port'])<65536 for k in ('imap','smtp')):
            msg.set('请检查服务器、端口及授权码。');return
        if a['user'].lower().endswith('@163.com') and (a['smtp']!='smtp.163.com' or a['imap']!='imap.163.com'):
            msg.set('163 邮箱请使用 smtp.163.com 和 imap.163.com。');return
        for k in ('smtp_port','imap_port'): a[k]=int(a[k])
        a['identity']=uuid.uuid4().hex
        button.config(state='disabled')
        msg.set('正在验证加密连接和收发权限，请稍候…')
        threading.Thread(target=check,args=(a,),daemon=True).start()
        root.after(150,wait)
    button=ttk.Button(f,text='验证并加密保存',command=start)
    button.grid(row=11,column=0,columnspan=2,sticky='ew')
    root.bind('<Return>',lambda e:start() if not button.instate(['disabled']) else None)
    root.update_idletasks()
    root.geometry('+%d+%d'%((root.winfo_screenwidth()-root.winfo_width())//2,(root.winfo_screenheight()-root.winfo_height())//2))
    fields['password' if old or len(sys.argv)==3 else 'user'].focus_set()
    root.mainloop()

if __name__=='__main__': setup()
