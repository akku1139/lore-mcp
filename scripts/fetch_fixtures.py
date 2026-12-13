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

# One message in both encodings lore serves it: /raw is an mbox of one message (envelope line and
# mboxrd quoting), the thread mbox is the same bytes with the separators of all its siblings.
# parseLoreMessage() must decode the two identically, so keep the pair in step.
# A thread whose withdrawal answers a Message-ID the archive never received, kept as a real t.mbox.gz
# (the reply is in the thread, its parent is not; the series is withdrawn by that reply).
withdrawn_mid = "20261213-uprobe-endbr-v1-0-fc7927b91c41@s.mail.nagoya-u.ac.jp"
withdrawn = get(f"{LORE}/all/{urllib.parse.quote(withdrawn_mid, safe='')}/t.mbox.gz", "application/gzip")
open(os.path.join(DEST, "uprobe-endbr-withdrawn.mbox.gz"), "wb").write(withdrawn)
print("uprobe-endbr-withdrawn.mbox.gz", len(withdrawn))

# Real mails where "withdrawn" is not about the submission (U-Boot bloblist: a specification
# version) and where the withdrawal names the patch (thunderbolt/atlantic: "withdraw patch 1/2").
for name, mid in [
    ("u-boot-bloblist.mbox.gz", "CAC_iWj+jF+qsOA1vWNP6=pMq=XCRahOVbccJQz-AWPACRHPm+g@mail.gmail.com"),
    ("thunderbolt-atlantic.mbox.gz", "3d1cc139-77a0-49aa-86c8-a723cd29b992@gmail.com"),
]:
    data = get(f"{LORE}/all/{urllib.parse.quote(mid, safe='')}/t.mbox.gz", "application/gzip")
    open(os.path.join(DEST, name), "wb").write(data)
    print(name, len(data))

# The same thread rooted at patch 1 instead of the cover letter: lore's view is narrower (the
# withdrawal is missing), which is what the tools have to work around.
patch_rooted_mid = "20261213-uprobe-endbr-v1-1-fc7927b91c41@s.mail.nagoya-u.ac.jp"
patch_rooted = get(f"{LORE}/all/{urllib.parse.quote(patch_rooted_mid, safe='')}/t.mbox.gz", "application/gzip")
open(os.path.join(DEST, "uprobe-endbr-patch-rooted.mbox.gz"), "wb").write(patch_rooted)
print("uprobe-endbr-patch-rooted.mbox.gz", len(patch_rooted))

raw_mid = "2587e8fc-018d-426a-8459-4e88e733a38c@rock-chips.com"
raw_path = f"{LORE}/all/{urllib.parse.quote(raw_mid, safe='')}/raw"
for name, path, accept in [
    ("raw-envelope.txt", raw_path, "message/rfc822, text/plain;q=0.9, */*;q=0.1"),
    ("raw-envelope-thread.mbox.gz", f"{LORE}/all/{urllib.parse.quote(raw_mid, safe='')}/t.mbox.gz", "application/gzip"),
]:
    data = get(path, accept)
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
