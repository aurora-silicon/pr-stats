# PR stats

Pull request size, review comments and time to merge for the main Aurora Silicon repositories, over the last 30 days. It's the dashboard for our merge policy: median time to merge under 6 hours.

Live at [prs.aurorasilicon.org](https://prs.aurorasilicon.org). Based on ewb's original [Aurora Linux PR stats](https://weirdware.io/aurora/pr-stats.html) page.

- `gen.py --prev FILE` keeps the merged PRs in FILE and fetches only newer ones (a daily run costs a few hundred GraphQL points; a run without `--prev` costs several thousand, so the first data came from `seed/prs.json`). It reads the GitHub GraphQL API and writes `site/data/prs.json`: every PR merged in the window (lines changed, comments before merge, opened and merged times, author) and every open PR. Branch-merge and sync PRs are left out. Repositories: `REPOS` in `gen.py`.
- Comment counts follow every page of each connection (conversation comments, reviews, review threads), so a PR with more than 50 of one kind counts them all.
- `site/` is a static page with no external requests. It computes daily and weekly percentiles in the browser.
- `.github/workflows/pages.yml` runs `gen.py` daily (and on a push to `main`) and deploys `site/` to GitHub Pages.

Run it locally:

```sh
python3 gen.py --prev seed/prs.json   # needs GITHUB_TOKEN or a logged-in gh
python3 gen.py --prev seed/prs.json linux   # one repository
python3 -m http.server -d site 8000
```
