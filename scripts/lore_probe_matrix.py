#!/usr/bin/env python3
"""Compare lore.kernel.org responses: direct vs proxy, several header profiles.

Writes report.md. Never raises; every row records what came back.
"""
import re
import urllib.error
import urllib.parse
import urllib.request

LORE = "https://lore.kernel.org"
PROXY = "https://proxy-94a4.akku1139.workers.dev/v1?url="
TIMEOUT = 30

PROFILES = {
    # what this MCP's TypeScript fetch sends (Workers adds Accept-Encoding itself, see gzip profile)
    "mcp": {"User-Agent": "misc-mcp/1.0 (lore-kernel tool)", "Accept": "*/*"},
    "mcp+gzip": {"User-Agent": "misc-mcp/1.0 (lore-kernel tool)", "Accept": "*/*",
                 "Accept-Encoding": "gzip, br"},
    # a typical desktop browser, as forwarded by a header-passing proxy
    "browser": {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "ja,en-US;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-Dest": "document",
        "Upgrade-Insecure-Requests": "1",
    },
}

rows = []


def lore_search_url(param_name: str) -> str:
    # 'l' is what the TS server sends; 'n' is what the original Python skill sends
    return f"{LORE}/all/?" + urllib.parse.urlencode({"x": "A", "q": "dma-buf", param_name: "5"})


def run(label: str, url: str, profile: str) -> None:
    req = urllib.request.Request(url, headers=PROFILES[profile])
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            status = str(resp.status)
            ctype = resp.headers.get("content-type", "")
            server = resp.headers.get("server", "")
            head = resp.read(4096)
    except urllib.error.HTTPError as e:
        status = str(e.code)
        ctype = e.headers.get("content-type", "")
        server = e.headers.get("server", "")
        head = e.read(4096)
    except Exception as e:
        status, ctype, server, head = "ERR", "", "", repr(e).encode()[:200]
    lowered = head.lower()
    if b"anubis" in lowered:
        kind = "ANUBIS"
    elif b"<feed" in lowered:
        kind = "ATOM"
    else:
        kind = "other"
    rows.append((label, profile, status, ctype.split(";")[0], server, kind))


# direct to lore
for profile in PROFILES:
    for param in ("l", "n"):
        run(f"direct / param={param}", lore_search_url(param), profile)

# through the header-forwarding proxy
for profile in PROFILES:
    for param in ("l", "n"):
        run(f"proxy / param={param}", PROXY + urllib.parse.quote(lore_search_url(param), safe=""), profile)

lines = [
    "lore matrix probe (runner -> direct vs proxy)",
    "",
    "| target | header profile | HTTP | content-type | server | body |",
    "|---|---|---|---|---|---|",
]
for label, profile, status, ctype, server, kind in rows:
    lines.append(f"| {label} | {profile} | {status} | {ctype} | {server} | {kind} |")

report = "\n".join(lines) + "\n"
with open("report.md", "w", encoding="utf-8") as f:
    f.write(report)
print(report)
