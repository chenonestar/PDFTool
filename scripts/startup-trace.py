"""列出浏览器启动跟踪文件（--trace-startup）里浏览器进程耗时最长的步骤，给 startup-bench.ps1 用。"""
import collections
import json
import sys

sys.stdout.reconfigure(encoding="utf-8")
ev = json.load(open(sys.argv[1], encoding="utf-8", errors="replace"))
ev = ev["traceEvents"] if isinstance(ev, dict) else ev
name = {e["pid"]: e["args"].get("name") for e in ev if e.get("name") == "process_name"}
thread = {(e["pid"], e["tid"]): e["args"].get("name") for e in ev if e.get("name") == "thread_name"}
print("进程：", name)
browser = [p for p, n in name.items() if n and "Browser" in n]
stack, slices = collections.defaultdict(list), []
ts0 = min(e["ts"] for e in ev if e.get("ts"))
for e in sorted((e for e in ev if e.get("ts") and e["pid"] in browser), key=lambda e: e["ts"]):
    k = (e["pid"], e["tid"])
    if e["ph"] == "X":
        slices.append((e["ts"], e.get("dur", 0), k, e))
    elif e["ph"] == "B":
        stack[k].append(e)
    elif e["ph"] == "E" and stack[k]:
        b = stack[k].pop()
        slices.append((b["ts"], e["ts"] - b["ts"], k, b))
long = sorted((s for s in slices if s[1] > 150000), key=lambda s: s[0])
for ts, dur, k, e in long[:90]:
    a = json.dumps(e.get("args", {}), ensure_ascii=False)[:170]
    print("%7.2f 秒起 %6.2f 秒  %-26s %s %s" % ((ts - ts0) / 1e6, dur / 1e6, (thread.get(k) or "?")[:26], e["name"][:60], a))
