#!/usr/bin/env python3
"""Save real lore.kernel.org responses as test fixtures (run from GitHub Actions)."""
import os, urllib.error, urllib.parse, urllib.request

LORE = "https://lore.kernel.org"
UA = "misc-mcp/1.0 (lore-kernel tool)"
DEST = "test/fixtures"
os.makedirs(DEST, exist_ok=True)

def get(url, accept="*/*"):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read(12_000_000)

threads = {
    "ccf-35-patch.mbox.gz": "20261013151734.3177690-1-akkun11.open@gmail.com",
    "powervr-sgx-v1.mbox.gz": "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev",
    "rtw88-smartchip.mbox.gz": "8ce23a574df64dc7bdacb6f286d79184@realtek.com",
    "rnull-spdx.mbox.gz": "20261209122150.62736-1-akkun11.open@gmail.com",
    "seth-19patch.mbox.gz": "cover.1768822707.git.sethmcmail@pm.me",
}
for name, mid in threads.items():
    data = get(f"{LORE}/all/{urllib.parse.quote(mid, safe='')}/t.mbox.gz", "application/gzip")
    open(os.path.join(DEST, name), "wb").write(data)
    print(name, len(data))

atoms = {
    "search-mt6589-page2.atom": ("linux-mediatek", {"x": "A", "q": "MT6589", "l": "3", "o": "3"}),
    "search-takano32-from.atom": ("linux-arm-kernel", {"x": "A", "q": "f:takano32@gmail.com", "l": "5"}),
}
for name, (lst, params) in atoms.items():
    data = get(f"{LORE}/{lst}/?" + urllib.parse.urlencode(params), "application/atom+xml")
    open(os.path.join(DEST, name), "wb").write(data)
    print(name, len(data))
