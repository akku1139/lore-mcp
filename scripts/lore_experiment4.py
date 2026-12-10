#!/usr/bin/env python3
"""Round 4: raw bytes of the rtw88 thread, and a byte-level search for base64 headers."""
import gzip, re, urllib.error, urllib.parse, urllib.request

LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
out = []
def log(s=""):
    out.append(s); print(s, flush=True)

mid = "8ce23a574df64dc7bdacb6f286d79184@realtek.com"
req = urllib.request.Request(f"{LORE}/all/{urllib.parse.quote(mid, safe='')}/t.mbox.gz", headers={"User-Agent": UA, "Accept": "*/*"})
with urllib.request.urlopen(req, timeout=60) as r:
    raw = gzip.decompress(r.read())
log(f"decompressed bytes: {len(raw)}")
log("first 600 bytes:")
log("<<<" + raw[:600].decode("utf-8", "replace") + ">>>")
log(f"count 'Content-Transfer-Encoding: base64' (any case): {len(re.findall(rb'(?i)content-transfer-encoding:\s*base64', raw))}")
log(f"count 'Content-Transfer-Encoding: quoted-printable': {len(re.findall(rb'(?i)content-transfer-encoding:\s*quoted-printable', raw))}")
log(f"count '^From:' lines: {len(re.findall(rb'(?m)^From:', raw))}")
log(f"count 'Subject:' lines: {len(re.findall(rb'(?m)^Subject:', raw))}")
log(f"count 'From mboxrd@z' separators: {len(re.findall(rb'(?m)^From mboxrd@z ', raw))}")
log(f"count 'Content-Type: multipart' : {len(re.findall(rb'(?i)content-type:\s*multipart', raw))}")
for m in re.finditer(rb'(?im)^content-transfer-encoding:[^\r\n]*', raw):
    log(f"  CTE line: {m.group(0)[:80]!r}")
    break

with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
