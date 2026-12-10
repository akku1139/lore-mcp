#!/usr/bin/env python3
"""Measure real lore.kernel.org behaviour for the issues in the review. Writes report.md."""
import gzip
import io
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


def get(url, accept="*/*", limit=None):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read() if limit is None else r.read(limit)
            return r.status, r.headers.get("content-type", ""), data
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type", ""), e.read(500)
    except Exception as e:
        return "ERR", "", repr(e).encode()


def search(list_name, params):
    q = {"x": "A", **params}
    url = f"{LORE}/{list_name}/?" + urllib.parse.urlencode(q)
    status, ctype, body = get(url, "application/atom+xml, */*;q=0.1", limit=None)
    entries = len(re.findall(rb"<entry>", body)) if isinstance(body, bytes) else 0
    total = re.search(rb"totalResults>(\d+)<", body) if isinstance(body, bytes) else None
    return status, len(body) if isinstance(body, bytes) else 0, entries, (total.group(1).decode() if total else None), url, body


def mbox_stats(mid):
    enc = urllib.parse.quote(mid, safe="")
    status, ctype, body = get(f"{LORE}/all/{enc}/t.mbox.gz", "application/gzip, */*;q=0.1")
    if status != 200:
        return f"status={status}", None
    try:
        raw = gzip.decompress(body)
    except Exception as e:
        return f"gzip error {e!r}", None
    msgs = re.split(rb"^From mboxrd@z .*$", raw, flags=re.M)
    msgs = [m for m in msgs if m.strip()]
    return f"gz={len(body)} decompressed={len(raw)} messages={len(msgs)}", msgs


def mime_summary(msg_bytes):
    m = email.message_from_bytes(msg_bytes, policy=policy.default)
    parts = []
    for p in m.walk():
        parts.append((p.get_content_type(), (p.get("Content-Transfer-Encoding") or "-").lower()))
    cte = m.get("Content-Transfer-Encoding") or "-"
    return m.get("Subject", "")[:70], m.get_content_type(), cte, parts[:6]


# ---------- E1: search paging / limit behaviour ----------
log("## E1 search: does lore honour limit / page params?")
log("| query | list | params | HTTP | bytes | entries | totalResults |")
log("|---|---|---|---|---|---|---|")
for params in [
    {"q": "MT6589", "l": "3"},
    {"q": "MT6589", "n": "3"},
    {"q": "MT6589", "nr": "3"},
    {"q": "MT6589", "limit": "3"},
    {"q": "MT6589", "l": "3", "o": "3"},
    {"q": "MT6589"},
]:
    status, size, entries, total, url, _ = search("linux-mediatek", params)
    log(f"| MT6589 | linux-mediatek | {urllib.parse.urlencode({k: v for k, v in params.items() if k != 'q'})} | {status} | {size} | {entries} | {total} |")

log("")
log("## E1b search: MT6589 drm on dri-devel (reported as too large)")
for params in [{"q": "MT6589 drm", "l": "3"}, {"q": "MT6589 drm"}]:
    status, size, entries, total, url, _ = search("dri-devel", params)
    log(f"- {params}: HTTP {status}, {size} bytes, {entries} entries, total={total}")

# ---------- E2: real threads ----------
log("")
log("## E2 threads (t.mbox.gz)")
threads = {
    "CCF 35-patch (2026-10)": "20261013151734.3177690-1-akkun11.open@gmail.com",
    "PowerVR SGX RFC v1": "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev",
    "rnull SPDX (Applied)": "20261209122150.62736-1-akkun11.open@gmail.com",
}
for name, mid in threads.items():
    summary, msgs = mbox_stats(mid)
    log(f"- {name}: {summary}")
    if msgs:
        sizes = sorted((len(m) for m in msgs), reverse=True)
        log(f"  - largest message bytes: {sizes[:5]}; total bytes: {sum(sizes)}")
        for m in msgs[:3]:
            log(f"  - {mime_summary(m)}")

# ---------- E3: S9082C base64 thread, found through search ----------
log("")
log("## E3 rtw88 S9082C: find thread containing base64 replies")
status, size, entries, total, url, body = search("linux-wireless", {"q": "S9082C", "l": "5"})
log(f"- search status={status} entries={entries} total={total}")
mids = re.findall(rb'<link[^>]+href="https://lore\.kernel\.org/all/([^"?/]+)/"', body or b"")
mids = [m.decode() for m in mids][:3]
log(f"- candidate message ids: {mids}")
for mid in mids[:1]:
    summary, msgs = mbox_stats(urllib.parse.unquote(mid))
    log(f"- {mid}: {summary}")
    if msgs:
        for m in msgs[:8]:
            log(f"  - {mime_summary(m)}")

# ---------- E4: person search ----------
log("")
log("## E4 person search takano32@gmail.com on linux-arm-kernel")
for params in [{"q": "f:takano32@gmail.com", "l": "3"}, {"q": "takano32@gmail.com", "l": "3"}]:
    status, size, entries, total, url, _ = search("linux-arm-kernel", params)
    log(f"- {params}: HTTP {status}, {size} bytes, {entries} entries, total={total}")

with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
