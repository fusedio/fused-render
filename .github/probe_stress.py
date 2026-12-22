import os,sys,time,logging,json
sys.path[:0]=['tests','.']; os.environ["FUSED_RENDER_LIVE_CHROME"]="1"
import test_browser_chrome_live as t
t.SERVER="import logging\nlogging.basicConfig(level=logging.DEBUG,format='%(relativeCreated)d %(threadName)s %(message)s')\nlogging.getLogger('websockets').setLevel(30)\n"+t.SERVER.replace("import sys, uvicorn","""import sys, uvicorn, time
from fused_render import browser_chrome as bc
o=bc.ProfileChrome._event
T0=time.time()
def ev(self,m,p,s):
    print('%.2f'%(time.time()-T0),'EV',m,json.dumps(p)[:200],(s or '')[:6],flush=True); return o(self,m,p,s)
import json
bc.ProfileChrome._event=ev
c=bc.Cdp.call
def call(self,m,p=None,s=None,done=None):
    print('%.2f'%(time.time()-T0),'CALL',m,json.dumps(p or {})[:120],(s or '')[:6],flush=True)
    def d(r,e):
        if e: print('ERR',m,e,flush=True)
        if done: done(r,e)
    return c(self,m,p,s,d)
bc.Cdp.call=call""")
import tempfile,pathlib,http.server,threading
home=pathlib.Path(tempfile.mkdtemp())
s=t.Server(home); bad=0
def log(): return [l for l in open(s.log,encoding="utf-8",errors="replace").read().splitlines() if "desktop/ready" not in l]
try:
    w=s.window()
    srv=http.server.ThreadingHTTPServer(("127.0.0.1",0),t._Site); threading.Thread(target=srv.serve_forever,daemon=True).start()
    U=f"http://127.0.0.1:{srv.server_port}/"
    for k in range(int(sys.argv[1])):
        w.show("w1",U)
        try:
            w.wait("title",lambda e:e["type"]=="state" and e["title"]=="Live one" and not e["loading"],8)
            v=t.View(w,"w1")
            if k%3==0: v.send(t="cdp",m="Runtime.evaluate",n=1,p={"expression":"1","returnByValue":True}); v.wait("r",lambda m:isinstance(m,dict))
            elif k%3==1: v.frame()
            else: v.click("popup"); o=w.wait("o",lambda e:e["type"]=="open",8); w.show(o["view"],None); w.wait("p",lambda e:e["type"]=="state" and e["title"]=="Popped",8)
        except AssertionError as e:
            bad+=1; print("BAD",k,str(e)[-900:],flush=True); print("\n".join(x[:330] for x in log()[-75:]),flush=True)
            if bad==3: break
        w.close(); w=s.window()
    print("runs",k+1,"bad",bad,flush=True)
finally:
    s.clean()
