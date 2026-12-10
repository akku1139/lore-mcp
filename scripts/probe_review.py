#!/usr/bin/env python3
"""Probe the items raised in review: tool schema, empty search, offset paging, date ranges. Writes report.md."""
import json
import re
import urllib.error
import urllib.parse
import urllib.request

LORE = "https://lore.kernel.org"
ENDPOINT = "https://lore-mcp-ten.vercel.app/api/mcp"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []


def log(s=""):
    out.append(s)
    print(s, flush=True)


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/atom+xml, */*;q=0.1"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.headers.get("content-type", ""), r.read(12_000_000)
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type", ""), e.read(12_000_000)


def atom_summary(list_name, q, limit, offset=None):
    params = {"x": "A", "q": q, "l": str(limit)}
    if offset:
        params["o"] = str(offset)
    status, ctype, body = get(f"{LORE}/{list_name}/?" + urllib.parse.urlencode(params))
    entries = re.findall(rb"<entry>.*?</entry>", body, re.S)
    updated = [m.decode() for m in re.findall(rb"<updated>([^<]+)</updated>", body)]
    links = [m.decode() for m in re.findall(rb'<link\s+href="(https://lore\.kernel\.org/[^"]+)"', body)]
    return status, ctype, len(body), len(entries), updated, links, body


# A. tool schema as the live endpoint advertises it
log("## A tools/list on the live endpoint")
req = urllib.request.Request(ENDPOINT, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).encode(),
                             method="POST", headers={"content-type": "application/json", "accept": "application/json, text/event-stream"})
with urllib.request.urlopen(req, timeout=60) as r:
    text = r.read().decode()
m = re.search(r"^data: (.*)$", text, re.M)
tools = json.loads(m.group(1) if m else text)["result"]["tools"]
for t in tools:
    props = sorted(t["inputSchema"].get("properties", {}).keys())
    log(f"- {t['name']}: {props}")

# B. empty search
log("")
log("## B empty search")
for q in ["zzqqxxnosuchsubject12345", "MT6589"]:
    status, ctype, size, n, _, _, body = atom_summary("linux-mediatek", q, 5, offset=100000 if q == "MT6589" else None)
    log(f"- q={q!r} offset={'100000' if q == 'MT6589' else '0'}: HTTP {status} ctype={ctype} bytes={size} entries={n}")
    log(f"  body head: {body[:160]!r}")
    log(f"  contains 'No results found': {b'No results found' in body}")

# C. MT6589 offset paging: raw counts from lore
log("")
log("## C MT6589 linux-mediatek paging (raw lore)")
for limit, offset in [(3, 0), (2, 1), (2, 2), (3, 0), (3, 3), (2, 0), (5, 0)]:
    status, ctype, size, n, updated, links, _ = atom_summary("linux-mediatek", "MT6589", limit, offset)
    first = links[2] if len(links) > 2 else None
    log(f"- limit={limit} offset={offset}: HTTP {status} bytes={size} entries={n} first_link={first}")

# D. single-day date forms
log("")
log("## D date forms on linux-mediatek")
for q in ["d:20261209", "d:20261209..20261209", "d:2026-12-09..2026-12-09", "d:20261209..20261210"]:
    status, ctype, size, n, updated, _, _ = atom_summary("linux-mediatek", q, 20)
    days = sorted({u[:10] for u in updated})
    log(f"- {q}: HTTP {status} entries={n} updated_days={days}")

with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
