#!/usr/bin/env python3
"""Round 5: verify c: (Cc) vs f: (From) on linux-block by comparing Message-ID sets."""
import re, urllib.error, urllib.parse, urllib.request
LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []
def log(s=""):
    out.append(s); print(s, flush=True)
def atom(q):
    url = f"{LORE}/linux-block/?" + urllib.parse.urlencode({"x": "A", "q": q, "l": "20"})
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/atom+xml"})
    with urllib.request.urlopen(req, timeout=60) as r:
        body = r.read(12_000_000)
    links = re.findall(rb'<link[^>]*href="(https://lore\.kernel\.org/linux-block/[^"]+)"', body)
    authors = re.findall(rb"<email>([^<]*)</email>", body)
    return [l.decode() for l in links], [a.decode() for a in authors]
for q in ["c:akkun11.open@gmail.com", "f:akkun11.open@gmail.com", "akkun11.open@gmail.com"]:
    links, authors = atom(q)
    log(f"## {q}: {len(links)} entries")
    for l, a in zip(links, authors):
        log(f"- {l} from={a}")
with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
