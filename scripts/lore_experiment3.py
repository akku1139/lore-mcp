#!/usr/bin/env python3
"""Round 3: inspect the rtw88 SmartChip thread for base64 / QP encodings."""
import gzip, re, urllib.error, urllib.parse, urllib.request, email
from email import policy

LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []
def log(s=""):
    out.append(s); print(s, flush=True)

def get(url, accept="*/*"):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read(12_000_000)
    except urllib.error.HTTPError as e:
        return e.code, e.read(300)

roots = [
    "8ce23a574df64dc7bdacb6f286d79184@realtek.com",
    "010001a25d0ed629-379f22e8-03c9-495c-aa63-ba316b677ab1-000000@email.amazonses.com",
]
for mid in roots:
    status, body = get(f"{LORE}/all/{urllib.parse.quote(mid, safe='')}/t.mbox.gz", "application/gzip")
    log(f"## thread via {mid[:40]}: HTTP {status}, gz={len(body)}")
    if status != 200:
        continue
    raw = gzip.decompress(body)
    msgs = [m for m in re.split(rb"^From mboxrd@z .*$", raw, flags=re.M) if m.strip()]
    log(f"- messages: {len(msgs)}")
    for i, m in enumerate(msgs):
        p = email.message_from_bytes(m, policy=policy.default)
        parts = [(q.get_content_type(), (q.get("Content-Transfer-Encoding") or "-").lower(), q.get_content_charset() or "-") for q in p.walk()]
        cte = (p.get("Content-Transfer-Encoding") or "-").lower()
        log(f"- [{i}] from={str(p.get('From',''))[:40]!r} ctype={p.get_content_type()} cte={cte} parts={parts[:5]}")
        if any(t[1] == "base64" for t in parts):
            for q in p.walk():
                if (q.get("Content-Transfer-Encoding") or "").lower() == "base64":
                    payload = q.get_payload(decode=True) or b""
                    log(f"  - base64 part decoded {len(payload)} bytes; first line: {payload[:90]!r}")
                    break

with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
