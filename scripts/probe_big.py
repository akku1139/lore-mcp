#!/usr/bin/env python3
"""Show each message of the 11 MiB thread as the live endpoint returns it. Writes report.md."""
import json, re, urllib.request
ENDPOINT = "https://lore-mcp-ten.vercel.app/api/mcp"
BIG = "20261202032044.1705331-1-ericcurtin17@gmail.com"
out = []
def log(s=""):
    out.append(s); print(s, flush=True)
_id = [0]
def call(name, args):
    _id[0] += 1
    body = json.dumps({"jsonrpc": "2.0", "id": _id[0], "method": "tools/call", "params": {"name": name, "arguments": args}}).encode()
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={"content-type": "application/json", "accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=200) as r:
        text = r.read().decode("utf-8", "replace")
    m = re.search(r"^data: (.*)$", text, re.M)
    res = json.loads(m.group(1) if m else text)["result"]
    t = res["content"][0]["text"]
    return json.loads(t) if not res.get("isError") else {"error": t}
log("## messages in the 11 MiB thread (headers mode)")
cursor = None
for page in range(3):
    args = {"message_id": BIG, "limit": 10, "body_mode": "headers"}
    if cursor: args["cursor"] = cursor
    d = call("lore_get_thread", args)
    if "error" in d:
        log(d["error"][:500]); break
    for m in d["messages"]:
        log(f"- [{m['index']}] mid={m['message_id']} subj={str(m['subject'])[:60]!r} from={(m['from'] or {}).get('address') if isinstance(m['from'], dict) else m['from']} decoding={m['body_decoding']} undecodable={m['body_undecodable']} note={(m.get('body_omitted_reason'))} chars={m['body_chars']}")
    cursor = d["next_cursor"]
    if not d["has_more"]: break
with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
