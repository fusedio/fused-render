# PROBE ONLY: the server process writes every DevTools event and command to a file.
import os, sys, threading, time, json
if os.environ.get("PROBE_TRACE") and sys.argv and sys.argv[0] == "-c":
    def go():
        while True:
            bc = sys.modules.get("fused_render.browser_chrome")
            if bc is not None and hasattr(bc, "shutdown"):
                break
            time.sleep(0.01)
        out = open(os.path.join(os.environ["PROBE_TRACE"], f"trace-{os.getpid()}.log"), "a", buffering=1, encoding="utf-8")
        def say(*a):
            try: out.write(f"{time.time():.3f} " + " ".join(str(x) for x in a) + "\n")
            except ValueError: pass
        ev, call, cr = bc.ProfileChrome._event, bc.Cdp.call, bc.Page._crash
        def event(self, m, p, s): say("EV", (s or "")[:6], m, json.dumps(p)[:260]); return ev(self, m, p, s)
        def _call(self, m, p=None, s=None, done=None):
            say("CALL", (s or "")[:6], m, json.dumps(p or {})[:90])
            def d(r, e):
                if e: say("ERR", m, e)
                if done: done(r, e)
            return call(self, m, p, s, d if done else (lambda r, e: e and say("ERR", m, e)))
        bc.ProfileChrome._event, bc.Cdp.call = event, _call
    threading.Thread(target=go, daemon=True).start()
