#!/usr/bin/env python3
"""Probe lore.kernel.org endpoints the MCP server uses, from the current network.

Writes a Markdown report to report.md. Never raises: every failure is recorded in the report.
"""
import gzip
import io
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

UA = os.environ.get("PROBE_UA", "misc-mcp/1.0 (lore-kernel tool)")
ORIGIN = "https://lore.kernel.org"
TIMEOUT = 30

rows = []
notes = []


def request(url, accept):
    req = urllib.request.Request(url, headers={"Accept": accept, "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            body = resp.read(4 * 1024 * 1024)
            return resp.status, resp.headers.get("content-type", ""), resp.headers.get("server", ""), resp.headers.get("cf-ray", ""), body
    except urllib.error.HTTPError as e:
        body = e.read(4096)
        return e.code, e.headers.get("content-type", ""), e.headers.get("server", ""), e.headers.get("cf-ray", ""), body
    except Exception as e:  # network-level failures
        return "ERR", "", "", "", repr(e).encode()


def probe(name, url, accept):
    status, ctype, server, ray, body = request(url, accept)
    rows.append((name, str(status), ctype.split(";")[0], str(len(body)), server, ray))
    return status, body


# 1. search (same shape as searchLore in src/lore/client.ts)
search_url = f"{ORIGIN}/all/?" + urllib.parse.urlencode({"x": "A", "q": "dma-buf", "l": "5", "o": "0"})
status, body = probe("search (atom)", search_url, "application/atom+xml, application/xml;q=0.9, */*;q=0.1")

# 2. take a real message link out of the feed, then fetch raw and t.mbox.gz for it
link = None
if status == 200:
    # take the first <link href> inside an <entry>, skipping the feed's own query links
    for entry in re.findall(rb"<entry>(.*?)</entry>", body, re.S):
        for href in re.findall(rb'<link[^>]+href="(https://lore\.kernel\.org/all/[^"]+)"', entry):
            if b"?" not in href:
                link = href.decode()
                break
        if link:
            break
notes.append(f"feed message link: {link}")

if link:
    base = re.sub(r"/(raw|t\.mbox\.gz|t\.atom)$", "", link.rstrip("/"))
    probe("raw (from feed link)", f"{base}/raw", "message/rfc822, text/plain;q=0.9, */*;q=0.1")
    status, body = probe(
        "t.mbox.gz (from feed link)",
        f"{base}/t.mbox.gz",
        "application/gzip, application/octet-stream;q=0.9, */*;q=0.1",
    )
    if status == 200:
        try:
            data = gzip.decompress(body)
            notes.append(f"t.mbox.gz decompresses to {len(data)} bytes (first line: {data.split(b'\\n', 1)[0][:60]!r})")
        except Exception as e:
            notes.append(f"t.mbox.gz gzip decode failed: {e!r}")

# 3. Anubis / bot-protection hint: does an HTML page come back for a browser-like UA?
probe("search (browser UA)", search_url, "text/html,*/*;q=0.8")

lines = [
    f"lore endpoint probe (UA: `{UA}`)",
    "",
    "| endpoint | HTTP | content-type | bytes | server | cf-ray |",
    "|---|---|---|---|---|---|",
]
for name, st, ct, size, srv, ray in rows:
    lines.append(f"| {name} | {st} | {ct} | {size} | {srv} | {ray} |")
lines.append("")
lines.extend(f"- {n}" for n in notes)

report = "\n".join(lines) + "\n"
with open("report.md", "w", encoding="utf-8") as f:
    f.write(report)
print(report)
sys.exit(0)
