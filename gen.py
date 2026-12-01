#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Collect pull request stats for the dashboard.

Writes site/data/prs.json: for each repository, every PR merged in the last
DAYS days (size, comments before merge, opened and merged times) and every
open PR (opened time, draft flag, size). Reads the public GitHub GraphQL API
with GITHUB_TOKEN (or `gh auth token`).

A merged PR's record never changes, so a run with --prev FILE keeps the
records in FILE and fetches only PRs merged since its newest one (with a
two-day overlap). That keeps a daily run to a few hundred GraphQL points,
inside the workflow token's hourly budget. Without --prev it fetches the
whole window (several thousand points: run it locally, not in CI).
"""
import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

ORG = "aurora-silicon"
REPOS = ["linux", "aura", "mesa", "aurora-installer", "speakerguardd"]
DAYS = 30
# Branch merges and syncs carry whole trees; leave them out, as the original did.
SKIP_TITLE = re.compile(r"^(Merge|Sync|Update Aurora Edge|Bring\b.*\binto\b)", re.I)

def token():
    t = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if not t:
        t = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True).stdout.strip()
    return t

TOKEN = token()
COST = [0]

def gql(query, variables):
    body = json.dumps({"query": query, "variables": variables}).encode()
    for attempt in range(6):
        req = urllib.request.Request("https://api.github.com/graphql", data=body, headers={
            "Authorization": f"bearer {TOKEN}", "Content-Type": "application/json",
            "User-Agent": "aurora-pr-stats"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                out = json.load(r)
        except Exception as e:  # 502s and timeouts happen on large pages
            print(f"retry {attempt}: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
            continue
        if out.get("errors"):
            print(f"retry {attempt}: {out['errors']}", file=sys.stderr)
            limited = any("RATE" in str(e.get("type", "")) for e in out["errors"])
            time.sleep((60 if limited else 5) * (attempt + 1))
            continue
        return out["data"]
    raise SystemExit("GraphQL kept failing")

# The three comment connections and the node fields each one needs.
CONNS = {
    "comments": "createdAt",
    "reviews": "submittedAt body",
    "reviewThreads": "comments(first: 1) { nodes { createdAt } }",
}
PR_FIELDS = """
  number title createdAt mergedAt isDraft additions deletions
  author { login }
""" + "".join(f"  {c}(first: 50) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {f} }} }}\n"
              for c, f in CONNS.items())

PAGE = """
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    %s(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { %s } }
  } }
}"""

PR_QUERY = """
query($owner: String!, $name: String!, $number: Int!) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { %s } }
}""" % PR_FIELDS

def complete(repo, n):
    """Fetch the rest of any comment connection that has more than one page."""
    for conn, fields in CONNS.items():
        c = n[conn]
        while c["pageInfo"]["hasNextPage"]:
            d = gql(PAGE % (conn, fields), {"owner": ORG, "name": repo, "number": n["number"],
                                            "after": c["pageInfo"]["endCursor"]})
            COST[0] += d["rateLimit"]["cost"]
            more = d["repository"]["pullRequest"][conn]
            c["nodes"] += more["nodes"]
            c["pageInfo"] = more["pageInfo"]
    return n

def totals_over(repo, numbers, limit):
    """PR numbers with more than `limit` items in any comment connection."""
    over = set()
    for i in range(0, len(numbers), 50):
        chunk = numbers[i:i + 50]
        fields = " ".join(f"p{n}: pullRequest(number: {n}) {{ "
                          + " ".join(f"{c} {{ totalCount }}" for c in CONNS) + " }"
                          for n in chunk)
        d = gql("query($owner: String!, $name: String!) { rateLimit { cost remaining } "
                "repository(owner: $owner, name: $name) { %s } }" % fields,
                {"owner": ORG, "name": repo})
        COST[0] += d["rateLimit"]["cost"]
        for n in chunk:
            pr = d["repository"][f"p{n}"]
            if pr and any(pr[c]["totalCount"] > limit for c in CONNS):
                over.add(n)
    return over

def fetch_pr(repo, number):
    d = gql(PR_QUERY, {"owner": ORG, "name": repo, "number": number})
    COST[0] += d["rateLimit"]["cost"]
    return complete(repo, d["repository"]["pullRequest"])

SEARCH = """
query($q: String!, $after: String) {
  rateLimit { cost remaining }
  search(query: $q, type: ISSUE, first: $n, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { %s } }
  }
}"""
SEARCH_MERGED = SEARCH.replace("$after: String)", "$after: String, $n: Int!)") % PR_FIELDS
SEARCH_OPEN = SEARCH.replace("$after: String)", "$after: String, $n: Int!)") % (
    "number createdAt isDraft additions deletions")

def search(q, query=None, n=20):
    after, out = None, []
    while True:
        d = gql(query or SEARCH_MERGED, {"q": q, "after": after, "n": n})
        s = d["search"]
        COST[0] += d["rateLimit"]["cost"]
        out += [n for n in s["nodes"] if n]
        if not s["pageInfo"]["hasNextPage"]:
            return out, s["issueCount"]
        after = s["pageInfo"]["endCursor"]

def iso(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))

def merged_record(n):
    m = n["mergedAt"]
    before = lambda t: t is not None and t < m
    # Conversation comments, reviews that carry a message, and inline review
    # threads, each counted when posted before the merge. Bots count too.
    c = sum(before(x["createdAt"]) for x in n["comments"]["nodes"])
    c += sum(before(x["submittedAt"]) and bool(x["body"].strip()) for x in n["reviews"]["nodes"])
    c += sum(bool(t["comments"]["nodes"]) and before(t["comments"]["nodes"][0]["createdAt"])
             for t in n["reviewThreads"]["nodes"])
    # v 2: every comment page counted (v 1 records stopped at the first 100).
    return {"n": n["number"], "o": n["createdAt"], "m": m,
            "l": n["additions"] + n["deletions"], "c": c,
            "a": (n["author"] or {}).get("login", "ghost"), "v": 2}

def collect(repo, now, prev):
    start = now - dt.timedelta(days=DAYS)
    stamp = lambda t: t.isoformat().replace("+00:00", "Z")
    kept = [r for r in prev.get("merged", []) if r["m"] >= stamp(start)]
    # Records from before full paging (v 1) read at most 100 items per
    # connection. One batched totals query tells which of them were complete:
    # those become v 2 as they are, the rest are refetched in full.
    old = [r["n"] for r in kept if r.get("v", 1) < 2]
    if old:
        over = totals_over(repo, old, 100)
        kept = [merged_record(fetch_pr(repo, r["n"])) if r["n"] in over
                else (dict(r, v=2) if r.get("v", 1) < 2 else r) for r in kept]
    skipped = [s for s in prev.get("skippedPrs", []) if s[1] >= stamp(start)]
    if kept:
        # Re-fetch the last two days of the previous run too: search can lag.
        start = max(start, iso(max(r["m"] for r in kept)) - dt.timedelta(days=2))
    merged = []
    # Search returns at most 1000 hits per query: walk the window in 3-day slices.
    day = start
    while day < now:
        end = min(day + dt.timedelta(days=3), now)
        q = f"repo:{ORG}/{repo} is:pr is:merged merged:{day:%Y-%m-%dT%H:%M:%SZ}..{end:%Y-%m-%dT%H:%M:%SZ}"
        nodes, count = search(q)
        if count > 1000:
            raise SystemExit(f"{q}: {count} hits, narrow the slice")
        for n in nodes:
            if SKIP_TITLE.match(n["title"]):
                skipped.append([n["number"], n["mergedAt"]])
            else:
                merged.append(merged_record(complete(repo, n)))
        day = end
    merged = sorted({r["n"]: r for r in kept + merged}.values(), key=lambda r: r["m"])
    skipped = sorted({s[0]: s for s in skipped}.values(), key=lambda s: s[1])
    nodes, _ = search(f"repo:{ORG}/{repo} is:pr is:open", SEARCH_OPEN, 100)
    open_prs = [{"n": n["number"], "o": n["createdAt"], "d": n["isDraft"],
                 "l": n["additions"] + n["deletions"]} for n in nodes]
    print(f"{repo}: {len(merged)} merged, {len(skipped)} branch merges left out, {len(open_prs)} open", file=sys.stderr)
    return {"merged": merged, "skipped": len(skipped), "skippedPrs": skipped, "open": open_prs}

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--prev", help="previous prs.json: keep its merged PRs, fetch only newer ones")
    ap.add_argument("repos", nargs="*", default=REPOS)
    args = ap.parse_args()
    prev = {}
    if args.prev:
        try:
            with open(args.prev) as f:
                prev = json.load(f).get("repos", {})
        except (OSError, ValueError) as e:
            print(f"no usable previous data ({e}): fetching the whole window", file=sys.stderr)
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
    data = {"generated": now.isoformat().replace("+00:00", "Z"), "days": DAYS, "org": ORG,
            "repos": {r: collect(r, now, prev.get(r, {})) for r in args.repos}}
    os.makedirs("site/data", exist_ok=True)
    print(f"GraphQL cost {COST[0]}", file=sys.stderr)
    with open("site/data/prs.json", "w") as f:
        json.dump(data, f, separators=(",", ":"))

if __name__ == "__main__":
    main()
