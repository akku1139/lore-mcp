#!/usr/bin/env python3
"""Ask the live endpoint about the reported messages: tool descriptions, message headers, timeline kinds."""
import json, re, urllib.request
ENDPOINT = "https://lore-mcp-ten.vercel.app/api/mcp"
MIDS = ["9a09bf31-4716-4c6a-99cf-19ea4328f3e6@siemens.com", "9daba6e5-fa82-4ed9-b9f2-078dacec46f0@linux.dev"]
out = []
def log(s=""):
    out.append(s); print(s, flush=True)
_id = [0]
def rpc(method, params):
    _id[0] += 1
    body = json.dumps({"jsonrpc": "2.0", "id": _id[0], "method": method, "params": params}).encode()
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={"content-type": "application/json", "accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=240) as r:
        text = r.read().decode("utf-8", "replace")
    m = re.search(r"^data: (.*)$", text, re.M)
    return json.loads(m.group(1) if m else text)["result"]
def call(name, args):
    res = rpc("tools/call", {"name": name, "arguments": args})
    t = res["content"][0]["text"]
    return json.loads(t) if not res.get("isError") else {"error": t[:300]}
log("## tool descriptions (live)")
for t in rpc("tools/list", {})["tools"]:
    if t["name"] == "lore_get_thread_summary":
        log(t["description"])
for mid in MIDS:
    log(f"\n## {mid}")
    m = call("lore_get_message", {"message_id": mid, "include_raw": False})
    if "error" in m:
        log("message error: " + m["error"])
    else:
        log(f"subject={m['subject']!r} in_reply_to={m['in_reply_to']!r} references={str(m['references'])[:120]!r}")
    s = call("lore_get_thread_summary", {"message_id": mid})
    if "error" in s:
        log("summary error: " + s["error"])
    else:
        for e in s["timeline"]:
            if e["message_id"] == mid:
                log(f"timeline kind for this message: {e['kind']} subject={e['subject']!r}")
        log(f"timeline kinds in thread: {sorted({e['kind'] for e in s['timeline']})}")
with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
