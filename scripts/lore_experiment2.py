#!/usr/bin/env python3
"""Round 2: find a base64 thread, verify Xapian filter prefixes on real data. Writes report.md."""
import gzip
import html
import re
import urllib.error
import urllib.parse
import urllib.request
import email
from email import policy

LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []


def log(s=""):
    out.append(s)
    print(s, flush=True)


def get(url, accept="*/*"):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read(12_000_000)
    except urllib.error.HTTPError as e:
        return e.code, e.read(500)
    except Exception as e:
        return "ERR", repr(e).encode()


def atom(list_name, params):
    q = {"x": "A", **params}
    status, body = get(f"{LORE}/{list_name}/?" + urllib.parse.urlencode(q), "application/atom+xml, */*;q=0.1")
    entries = []
    for m in re.finditer(rb"<entry>(.*?)</entry>", body, re.S):
        block = m.group(1)
        link = re.search(rb'<link[^>]*href="([^"]+)"', block)
        name = re.search(rb"<name>(.*?)</name>", block, re.S)
        email_ = re.search(rb"<email>(.*?)</email>", block, re.S)
        updated = re.search(rb"<updated>(.*?)</updated>", block)
        title = re.search(rb"<title[^>]*>(.*?)</title>", block, re.S)
        entries.append({
            "link": link.group(1).decode() if link else None,
            "author": name.group(1).decode(errors="replace") if name else None,
            "email": email_.group(1).decode(errors="replace") if email_ else None,
            "updated": updated.group(1).decode() if updated else None,
            "title": html.unescape(title.group(1).decode(errors="replace"))[:90] if title else None,
        })
    return status, len(body), entries


# ---------- A: link format ----------
log("## A Atom link format (first entry, linux-wireless S9082C)")
status, size, entries = atom("linux-wireless", {"q": "S9082C", "l": "5"})
log(f"- HTTP {status}, {size} bytes, {len(entries)} entries")
for e in entries[:5]:
    log(f"- link={e['link']}")
    log(f"  author={e['author']} <{e['email']}> updated={e['updated']} title={e['title']}")

# ---------- B: base64 thread ----------
log("")
log("## B base64 messages in a thread")
found = None
for query in ["S9082C", "SmartChip", "rtw88 base64", "rtw88 Content-Transfer-Encoding"]:
    status, size, entries = atom("linux-wireless", {"q": query, "l": "5"})
    for e in entries:
        if e["link"] and "/all/" in e["link"]:
            found = e["link"]
            break
    if found:
        log(f"- query {query!r} -> {found}")
        break
if found:
    mid = urllib.parse.unquote(found.split("/all/", 1)[1].rstrip("/"))
    status, body = get(f"{LORE}/all/{urllib.parse.quote(mid, safe='')}/t.mbox.gz", "application/gzip")
    raw = gzip.decompress(body) if status == 200 else b""
    msgs = [m for m in re.split(rb"^From mboxrd@z .*$", raw, flags=re.M) if m.strip()]
    log(f"- thread messages: {len(msgs)}")
    for i, m in enumerate(msgs):
        parsed = email.message_from_bytes(m, policy=policy.default)
        cte = (parsed.get("Content-Transfer-Encoding") or "-").lower()
        parts = [(p.get_content_type(), (p.get("Content-Transfer-Encoding") or "-").lower()) for p in parsed.walk()]
        log(f"  - [{i}] subj={str(parsed.get('Subject',''))[:60]!r} ctype={parsed.get_content_type()} cte={cte} parts={parts[:4]}")
else:
    log("- no candidate thread found")

# ---------- C: Xapian filter prefixes ----------
log("")
log("## C filter prefixes on linux-arm-kernel (takano32)")
checks = [
    ("plain email", {"q": "takano32@gmail.com", "l": "5"}),
    ("f:", {"q": "f:takano32@gmail.com", "l": "5"}),
    ("f: quoted", {"q": 'f:"takano32@gmail.com"', "l": "5"}),
    ("t:", {"q": "t:takano32@gmail.com", "l": "5"}),
    ("c:", {"q": "c:takano32@gmail.com", "l": "5"}),
    ("s: subject", {"q": 's:"dma-buf"', "l": "5"}),
    ("d: range", {"q": "f:takano32@gmail.com d:2026-01-01..2026-12-31", "l": "5"}),
]
for label, params in checks:
    status, size, entries = atom("linux-arm-kernel", params)
    authors = [f"{e['email']}" for e in entries]
    log(f"- {label} {params['q']!r}: HTTP {status}, {size} bytes, {len(entries)} entries, from={authors}")

log("")
log("## D date range on all, from-filter with a busy sender")
for label, params in [
    ("d: week", {"q": "d:2026-12-01..2026-12-09 s:patch", "l": "3"}),
    ("rt: relative", {"q": "rt:1.week.ago.. s:patch", "l": "3"}),
]:
    status, size, entries = atom("linux-mediatek", params)
    log(f"- {label}: HTTP {status}, {size} bytes, {len(entries)} entries, updated={[e['updated'] for e in entries]}")

with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
