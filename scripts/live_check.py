#!/usr/bin/env python3
"""Call the deployed MCP endpoint for each case in the review and report what came back.

Writes report.md. Each check records PASS/FAIL with the evidence it looked at.
"""
import json
import os
import re
import urllib.request

ENDPOINT = os.environ.get("ENDPOINT", "https://lore-mcp-ten.vercel.app/api/mcp")
out = []
results = []


def log(s=""):
    out.append(s)
    print(s, flush=True)


def rpc(method, params, rid):
    body = json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}).encode()
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={
        "content-type": "application/json", "accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=120) as r:
        text = r.read().decode("utf-8", "replace")
    m = re.search(r"^data: (.*)$", text, re.M)
    return json.loads(m.group(1) if m else text)


_id = [0]


def call(name, args):
    _id[0] += 1
    resp = rpc("tools/call", {"name": name, "arguments": args}, _id[0])
    result = resp.get("result", {})
    text = result.get("content", [{}])[0].get("text", "")
    if result.get("isError"):
        kind = re.search(r"error_kind: (\S+)", text)
        return {"error": True, "kind": kind.group(1) if kind else "?", "text": text}
    return {"error": False, "data": json.loads(text)}


def check(name, ok, evidence):
    results.append((name, ok))
    log(f"- {'PASS' if ok else 'FAIL'} **{name}** — {evidence}")


log(f"# Live check against {ENDPOINT}")
log("")

# 1 / 2: MT6589 search that used to exceed 2 MiB
r = call("lore_search", {"query": "MT6589", "list": "linux-mediatek", "limit": 3})
check("1 search MT6589 linux-mediatek limit=3",
      not r["error"] and r["data"]["count"] <= 3,
      f"error={r.get('kind')} count={r.get('data', {}).get('count')} has_more={r.get('data', {}).get('has_more')}")

r = call("lore_search", {"query": "MT6589 drm", "list": "dri-devel", "limit": 3})
check("2 search 'MT6589 drm' dri-devel limit=3",
      not r["error"], f"error={r.get('kind')} count={r.get('data', {}).get('count')}")

# 3: person search by from
r = call("lore_search", {"from": "takano32@gmail.com", "list": "linux-arm-kernel", "limit": 5})
ok = not r["error"] and all("takano32" in (i["email"] or "") or "takano32" in (i["author"] or "")
                            for i in r["data"]["items"]) if not r["error"] else False
check("3 from=takano32@gmail.com on linux-arm-kernel",
      ok, f"error={r.get('kind')} emails={[i['email'] for i in r.get('data', {}).get('items', [])]}")

# search snippets must not be empty for XHTML bodies (regression: nested markup was dropped)
r = call("lore_search", {"from": "takano32@gmail.com", "list": "linux-arm-kernel", "limit": 3})
snips = [len(i["snippet"]) for i in r.get("data", {}).get("items", [])] if not r["error"] else []
check("search snippets are non-empty", bool(snips) and all(n > 0 for n in snips), f"snippet_lengths={snips}")

# cc filter (verified on linux-block)
r = call("lore_search", {"cc": "akkun11.open@gmail.com", "list": "linux-block", "limit": 10})
emails = [i["email"] for i in r.get("data", {}).get("items", [])] if not r["error"] else []
check("cc=akkun11.open@gmail.com on linux-block includes Andreas reply",
      any("hindborg" in (e or "") for e in emails), f"error={r.get('kind')} emails={emails}")

# 4: CCF 35-patch thread, paging
CCF = "20261013151734.3177690-1-akkun11.open@gmail.com"
pages, cursor, ids = [], None, []
for _ in range(10):
    args = {"message_id": CCF, "limit": 10, "body_mode": "headers"}
    if cursor:
        args["cursor"] = cursor
    r = call("lore_get_thread", args)
    if r["error"]:
        break
    d = r["data"]
    pages.append((d["offset"], d["returned_count"], d["has_more"]))
    # Count by position: one Message-ID can appear twice in an archive (one mail delivered to two lists).
    ids += [m["index"] for m in d["messages"]]
    cursor = d["next_cursor"]
    if not d["has_more"]:
        break
check("4 CCF thread: paging covers the whole thread without duplicates",
      len(ids) == len(set(ids)) and len(ids) == pages[-1][0] + pages[-1][1] and pages[-1][2] is False,
      f"pages(offset,returned,has_more)={pages} unique={len(set(ids))}")

# 5: PowerVR RFC body controls
POWERVR = "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev"
r = call("lore_get_thread", {"message_id": POWERVR, "limit": 50, "body_mode": "preview"})
if not r["error"]:
    d = r["data"]
    max_body = max((len(m["body"] or "") for m in d["messages"]), default=0)
    diff_marked = sum(1 for m in d["messages"] if "[diff omitted:" in (m["body"] or ""))
    check("5 PowerVR RFC: preview bodies are capped and diffs omitted",
          max_body <= 1000 and diff_marked > 0,
          f"total={d['total_count']} max_body={max_body} messages_with_diff_marker={diff_marked} truncated={d['truncated']}")
else:
    check("5 PowerVR RFC", False, f"error={r.get('kind')}")

# 6: rtw88 base64 thread
RTW = "8ce23a574df64dc7bdacb6f286d79184@realtek.com"
r = call("lore_get_thread", {"message_id": RTW, "limit": 50, "body_mode": "full"})
if not r["error"]:
    msgs = r["data"]["messages"]
    heur = [m for m in msgs if m["body_decoding"] == "base64-heuristic"]
    raw_b64 = [m for m in msgs if re.fullmatch(r"[A-Za-z0-9+/=\s]{64,}", m["body"] or "")]
    check("6 rtw88 thread: undeclared Base64 body is decoded, no raw Base64 returned",
          any("Hi Luka" in (m["body"] or "") for m in heur) and not raw_b64,
          f"heuristic_decoded={len(heur)} raw_base64_bodies={len(raw_b64)} undecodable={sum(m['body_undecodable'] for m in msgs)}")
else:
    check("6 rtw88 thread", False, f"error={r.get('kind')}")

# 7: rnull Applied notice: thread should show the Applied reply
RNULL = "20261209122150.62736-1-akkun11.open@gmail.com"
r = call("lore_get_thread", {"message_id": RNULL, "limit": 10, "body_mode": "full"})
if not r["error"]:
    applied = [m["message_id"] for m in r["data"]["messages"] if re.search(r"\bApplied\b", m["body"] or "")]
    check("7 rnull SPDX thread contains an Applied notice", bool(applied), f"message_ids={applied}")
else:
    check("7 rnull thread", False, f"error={r.get('kind')}")

# 8: error kinds
r = call("lore_get_thread", {"message_id": CCF, "cursor": "bad-cursor"})
check("8 invalid cursor -> invalid_cursor", r["error"] and r["kind"] == "invalid_cursor", f"kind={r.get('kind')}")
r = call("lore_get_message", {"message_id": "does-not-exist-000@example.invalid", "include_raw": False})
check("8 unknown Message-ID -> not_found", r["error"] and r["kind"] == "not_found", f"kind={r.get('kind')}")

# 9: review items
r = call("lore_search", {"query": "zzqqxxnosuchsubject12345", "list": "linux-mediatek", "limit": 3})
check("9 empty search is a normal empty result",
      not r["error"] and r["data"]["count"] == 0 and r["data"]["items"] == [],
      f"error={r.get('kind')} count={r.get('data', {}).get('count')}")

r = call("lore_search", {"query": "MT6589", "list": "linux-mediatek", "limit": 3, "offset": 9000})
check("9 offset past the end is an empty result",
      not r["error"] and r["data"]["count"] == 0, f"error={r.get('kind')} count={r.get('data', {}).get('count')}")

counts = []
for limit, offset in [(3, 0), (2, 1), (2, 2)]:
    r = call("lore_search", {"query": "MT6589", "list": "linux-mediatek", "limit": limit, "offset": offset})
    counts.append(r.get("data", {}).get("count") if not r["error"] else r.get("kind"))
check("9 MT6589 page sizes match the limit", counts == [3, 2, 2], f"counts for (3,0),(2,1),(2,2)={counts}")

r = call("lore_get_thread", {"message_id": "looks-like-cursor-abcdefghijklmnopqrstuvwxyz0123"})
check("9 cursor passed as message_id gives invalid_input with guidance",
      r["error"] and r["kind"] == "invalid_input" and "cursor argument" in r["text"], f"kind={r.get('kind')}")

r = call("lore_search", {"after": "2026-12-10", "before": "2026-12-10", "list": "linux-block", "limit": 20})
days = sorted({i["updated"][:10] for i in r.get("data", {}).get("items", [])}) if not r["error"] else []
check("9 single-day d: range returns only that day (Atom updated)",
      not r["error"] and days == ["2026-12-10"], f"error={r.get('kind')} days={days}")

# 10: series / status / summary / grouping / sort / cc snippet
r = call("lore_get_patch_series", {"message_id": "20261013151734.3177690-1-akkun11.open@gmail.com"})
if not r["error"]:
    d = r["data"]
    check("10 series: CCF 35-patch complete and in order",
          d["total"] == 35 and len(d["patches"]) == 35 and d["missing_patch_indices"] == [],
          f"total={d['total']} patches={len(d['patches'])} missing={d['missing_patch_indices']}")
else:
    check("10 series CCF", False, f"error={r.get('kind')}")

r = call("lore_get_patch_series", {"message_id": "20261112-powervr-sgx-v1-0-c69b84bac011@telaak.dev"})
check("10 series: PowerVR base-commit comes from the cover letter",
      not r["error"] and r["data"]["base_commit"]["value"] == "c88084027d0e922dd925b96e5a0d184ba04a8f43",
      f"error={r.get('kind')} base={r.get('data', {}).get('base_commit')}")

r = call("lore_get_patch_status", {"message_id": "20261209122150.62736-1-akkun11.open@gmail.com"})
if not r["error"]:
    t = r["data"]["target"]
    check("10 status: rnull SPDX patch is applied with a direct reply as evidence",
          t and t["state"] == "applied" and any(e["attribution"] == "direct_reply" for e in t["evidence"]),
          f"state={t and t['state']} evidence={[(e['state'], e['attribution'], e['message_id']) for e in t['evidence']] if t else None}")
else:
    check("10 status rnull", False, f"error={r.get('kind')}")

r = call("lore_get_thread_summary", {"message_id": "20261209122150.62736-1-akkun11.open@gmail.com"})
check("10 summary: decisions carry Message-IDs",
      not r["error"] and any(d["verdict"] == "applied" and d["message_id"] for d in r["data"]["decisions"]),
      f"error={r.get('kind')} decisions={[(d['verdict'], d['message_id']) for d in r.get('data', {}).get('decisions', [])]}")

r = call("lore_search", {"query": "MT6589", "list": "linux-mediatek", "limit": 10, "group_by_thread": True})
if not r["error"]:
    threads = r["data"]["threads"]
    members = sum(len(t["members"]) for t in threads)
    check("10 group_by_thread keeps every hit and labels the approximation",
          members == r["data"]["count"] and "approximate" in r["data"]["grouping"],
          f"hits={r['data']['count']} members={members} groups={len(threads)}")
else:
    check("10 group_by_thread", False, f"error={r.get('kind')}")

r = call("lore_search", {"query": "MT6589", "list": "linux-mediatek", "limit": 20})
if not r["error"]:
    upd = [i["updated"] for i in r["data"]["items"]]
    check("10 sort: lore returns hits newest first (checked on a 20-hit page)",
          upd == sorted(upd, reverse=True), f"first={upd[:3]} last={upd[-2:]}")
else:
    check("10 sort", False, f"error={r.get('kind')}")

r = call("lore_search", {"cc": "akkun11.open@gmail.com", "list": "linux-block", "limit": 5})
snips = [len(i["snippet"]) for i in r.get("data", {}).get("items", [])] if not r["error"] else []
check("10 cc search snippets are non-empty", bool(snips) and all(n > 0 for n in snips), f"snippet_lengths={snips}")

# 11: review follow-ups
r = call("lore_get_patch_status", {"message_id": "20261013151734.3177690-1-akkun11.open@gmail.com"})
if not r["error"]:
    ev = [(e["message_id"], e["line"]) for e in r["data"]["series_evidence"]]
    check("11 series_evidence has no duplicates", len(ev) == len(set(ev)), f"entries={len(ev)} unique={len(set(ev))} states={r['data']['series_states']}")
else:
    check("11 series_evidence", False, f"error={r.get('kind')}")

r = call("lore_get_patch_status", {"message_id": "20261209122150.62736-1-akkun11.open@gmail.com"})
if not r["error"]:
    commits = [e["commit"] for e in r["data"]["target"]["evidence"] if e["commit"]]
    check("11 applied status carries the commit from the message",
          "4fdf834ac7d24d6f10d3622ab8fd4b1020fca2fa" in commits, f"commits={commits}")
else:
    check("11 applied commit", False, f"error={r.get('kind')}")

r = call("lore_get_thread_summary", {"message_id": "20261209122150.62736-1-akkun11.open@gmail.com"})
if not r["error"]:
    qs = r["data"]["open_questions"]
    check("11 open questions carry a state",
          all(q["state"] in ("open", "possibly_answered") for q in qs), f"states={[q['state'] for q in qs]}")
else:
    check("11 summary questions", False, f"error={r.get('kind')}")

# 12: partial application, per patch
r = call("lore_get_patch_status", {"message_id": "20261013151734.3177690-1-akkun11.open@gmail.com"})
if not r["error"]:
    by = {p["index"]: p for p in r["data"]["patches"]}
    applied = sorted(i for i, p in by.items() if p["state"] == "applied")
    expected = [1,2,3,4,5,6,7,8,9,10,11,12,13,14,16,17,18,19,20,21,22,23,24,25,26,27,28,29,31,35]
    check("12 CCF: listed patches applied per patch, unlisted ones not",
          applied == expected and by[15]["state"] != "applied" and by[15]["listed_in_applied_notice"] is False,
          f"applied={len(applied)} patch15={by[15]['state']} listed={by[15]['listed_in_applied_notice']}")
    check("12 CCF: applied patches carry their commit",
          by[1]["applied"] and by[1]["applied"]["commit"] == "3c764a2e704fad616a96bcba09290fcd4344caeb",
          f"commit={by[1]['applied'] and by[1]['applied']['commit']}")
else:
    check("12 CCF partial", False, f"error={r.get('kind')}")

r = call("lore_get_thread_summary", {"message_id": "20261013151734.3177690-1-akkun11.open@gmail.com"})
if not r["error"]:
    states = {}
    for q in r["data"]["open_questions"]:
        states[q["state"]] = states.get(q["state"], 0) + 1
    check("12 CCF open questions are judged per patch (not all possibly_answered)",
          len(states) >= 1 and not (states.keys() == {"possibly_answered"} and r["data"]["open_questions_truncated"] is False and len(r["data"]["open_questions"]) > 1),
          f"states={states} truncated={r['data']['open_questions_truncated']}")
else:
    check("12 CCF questions", False, f"error={r.get('kind')}")

# 13: branch per patch, no borrowed commit at series level
r = call("lore_get_patch_status", {"message_id": "20261013151734.3177690-1-akkun11.open@gmail.com"})
if not r["error"]:
    by = {p["index"]: p for p in r["data"]["patches"]}
    check("13 CCF: applied patches carry the notice branch",
          all(by[i]["applied"]["branch"] == "v7.4-next/clk" for i in by if by[i]["state"] == "applied"),
          f"branches={sorted({by[i]['applied']['branch'] for i in by if by[i]['state']=='applied'}, key=str)}")
    check("13 CCF: series_evidence does not borrow a patch commit",
          all(e["commit"] is None for e in r["data"]["series_evidence"]),
          f"series_commits={[e['commit'] for e in r['data']['series_evidence']]}")
else:
    check("13 CCF branch", False, f"error={r.get('kind')}")

# 14: large real thread (RDMA page size, ~11.2 MiB message, 21 messages)
BIG = "20261202032044.1705331-1-ericcurtin17@gmail.com"
r = call("lore_get_message", {"message_id": BIG, "include_raw": False})
check("14 large message (~11.2 MiB) is fetched and parsed",
      not r["error"] and len(r["data"]["body"]) > 1000,
      f"error={r.get('kind')} body_chars={len(r.get('data', {}).get('body', ''))}")

ids, cursor, pages = [], None, []
for _ in range(10):
    args = {"message_id": BIG, "limit": 10, "body_mode": "headers"}
    if cursor:
        args["cursor"] = cursor
    r = call("lore_get_thread", args)
    if r["error"]:
        break
    d = r["data"]
    pages.append((d["offset"], d["returned_count"], d["total_count"]))
    # Count by position: one Message-ID can appear twice in an archive (one mail delivered to two lists).
    ids += [m["index"] for m in d["messages"]]
    cursor = d["next_cursor"]
    if not d["has_more"]:
        break
check("14 large thread: 21 messages, paged without loss or duplicates (by position)",
      ids == list(range(21)) and pages and pages[0][2] == 21,
      f"pages={pages} positions={ids[:3]}...{ids[-2:]}")

r = call("lore_get_patch_series", {"message_id": BIG})
check("14 large thread: cover letter gives a complete 5-patch series",
      not r["error"] and r["data"]["total"] == 5 and len(r["data"]["patches"]) == 5,
      f"error={r.get('kind')} total={r.get('data', {}).get('total')} patches={len(r.get('data', {}).get('patches', []))}")

# 15: series Nak through a reply chain (RDMA thread)
r = call("lore_get_patch_status", {"message_id": "20261202032044.1705331-2-ericcurtin17@gmail.com"})
if not r["error"]:
    states = [p["state"] for p in r["data"]["patches"]]
    check("15 RDMA: a Nacked-by in a reply chain under the cover rejects every patch",
          states and all(st == "rejected" for st in states), f"states={states}")
else:
    check("15 RDMA chain Nak", False, f"error={r.get('kind')}")

# 16: evidence is one per message, verdict and line (archive duplicates collapse)
r = call("lore_get_patch_status", {"message_id": "20261202032044.1705331-2-ericcurtin17@gmail.com"})
if not r["error"]:
    dup = 0
    for p in r["data"]["patches"]:
        keys = [(e["message_id"], e["state"], e["line"]) for e in p["evidence"]]
        dup += len(keys) - len(set(keys))
    check("16 RDMA: no duplicate evidence per patch", dup == 0, f"duplicate_evidence_entries={dup}")
else:
    check("16 RDMA evidence", False, f"error={r.get('kind')}")

# 17: 19-patch series has no false duplicate-posting warning
r = call("lore_get_patch_series", {"message_id": "cover.1768822707.git.sethmcmail@pm.me"})
if not r["error"]:
    notes = r["data"]["notes"]
    check("17 19-patch series: no false 'posted more than once' warning",
          not any("posted more than once" in n for n in notes) and r["data"]["total"] == 19,
          f"notes={notes}")
else:
    check("17 Seth series", False, f"error={r.get('kind')}")

passed = sum(1 for _, ok in results if ok)
log("")
log(f"**{passed}/{len(results)} checks passed**")
with open("report.md", "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
