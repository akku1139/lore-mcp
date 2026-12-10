#!/usr/bin/env python3
"""Compare d: forms on a low-volume list, where the whole result set fits in one page. Writes report.md."""
import re, urllib.error, urllib.parse, urllib.request
LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []
def log(s=""):
    out.append(s); print(s, flush=True)
def atom(list_name, q, limit):
    url = f"{LORE}/{list_name}/?" + urllib.parse.urlencode({"x": "A", "q": q, "l": str(limit)})
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/atom+xml"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            status, body = r.status, r.read(12_000_000)
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read(12_000_000)
    updated = [m.decode()[:10] for m in re.findall(rb"<updated>([^<]+)</updated>", body)]
    return status, updated
log("## d: forms on linux-block (low volume)")
for q in ["d:20261209", "d:20261209..20261209", "d:20261210..20261210", "d:20261209..20261210", "d:2026-12-09..2026-12-09", "rt:1.week.ago.."]:
    status, updated = atom("linux-block", q, 20)
    log(f"- {q}: HTTP {status} entries={len(updated)} days={sorted(set(updated))} per_day={ {d: updated.count(d) for d in sorted(set(updated))} }")
log("")
log("## d: forms on linux-mediatek, limit 20, per-day counts")
for q in ["d:20261209..20261209", "d:20261210..20261210"]:
    status, updated = atom("linux-mediatek", q, 20)
    log(f"- {q}: HTTP {status} entries={len(updated)} per_day={ {d: updated.count(d) for d in sorted(set(updated))} }")
with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
