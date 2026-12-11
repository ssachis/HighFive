# HighFive handoff, Dec 11, 2:45 PM (from Sachi's session to Puneet)

Submit by **4:00 PM**. Judging at **4:15 PM**. Live app: https://high-five-a102ef32.base44.app (Base44 app id `6b1c3db8e1e13976a102ef32`).

## What HighFive does (as built)
1. **Landing:** the user types **only a URL**. The question is optional: if it's left empty, a seed question is written from the site's own title or description, with no AI call (`seedQuestion` in `public/app.js`). **▶ Try demo mode** replays saved runs.
2. **Results screen (dashboard):** it grows out of the button ("land and expand").
   - **4 headline numbers:** Mentioned in AI answers · 5 AI shoppers pick you · Ready for AI /100 · Words AI can read. In After mode they show the change.
   - **Who AI recommends:** an interactive column chart in the logo colours. It has a Mentioned / Picked first switch, hover tooltips, and click-a-competitor for "They have it, you don't". It shows real site icons (`scanSite` returns `icon`). "Questions AI was asked" lists the questions underneath.
   - **Why AI skips you** in plain language → **Fix my site** → **What HighFive fixed:** fix cards with "Copy for my developer", the "A few facts only you know" form, Re-test, **⤓ Download fixes (.zip)**, and "I updated my site → check again".
   - **What 5 AI shoppers said**, with the logo of the brand each one picked.
   - The **Before / After toggle** is top right, next to **⤓** (download the run) and **</> Logs** (raw HTML, checks grid, code, runs: developer view).
3. **Record & replay:** every finished live run is saved in the browser. A replay is labelled "Saved run · recorded <time>". ⤓ downloads it as `<site>.json`. Put the files in `public/demos/` so demo mode works on any laptop.

## Backend (Base44 functions, all in `base44/functions/`)
`scanSite` (+ `icon`) · `runAgents` (5 InvokeLLM shoppers, internet off) · `makeFixes` · `rankSite` (web-search answers; the page calls it in batches of 20) · `weeklyRecheck` (Oasis report, why-not-you). Parity tests: `NODE_PATH=… node tests/parity.mjs .` (all passing at a197993).

## Real results so far (20-answer runs, live app)
| Site | Found in AI answers | Shoppers before → after Fix | Ready for AI |
|---|---|---|---|
| **Base44** (sponsor) | **25%**, #8 (Bubble 75%, FlutterFlow 65%, Lovable 60%, Softr 50%, Glide 45%) | 4/5 → 5/5 | 100 → 100 |
| **Oasis** (judges) | 0% (Cole 50%, SPIRITT 50%, Lindy 45%, Ezail 30%, Arlo 30%) | 0/5 → 0/5 → **4/5 after confirming WhatsApp** in the facts form | 90 → 100 |
| **Wave** (ours) | 0% (Virlo 55%, Metricool 45%, Sprout Social 30%…) | 2–4/5 → **5/5** | 58 → 93 |

**Pitch order** (`DEMO.md`): Base44 ("AI-ready isn't enough to get found") → Oasis (one confirmed fact: 0/5 → 4/5) → Wave (we fix and ship on our own site).

## Rules (still apply)
- **Credits are almost gone:** 20 answers only, no 100-answer runs, and don't re-run Rank on stage. Use demo mode.
- Never invent facts in fixes: anything missing stays `[CONFIRM: …]`.
- **Deploy:** whoever holds the Base44 login runs `git pull && npx base44 deploy -y` and answers **No** to "Build the site first?". Hard-refresh with Cmd+Shift+R afterwards (assets are versioned `?v=N`; bump N when you change `app.js` or `style.css`).
- Sachi owns the design. Keep the layout; fix bugs.

## Open work (now Puneet's)
- **#27 Oasis integration** (see the issue): connect `weeklyRecheck` to a real Oasis room, for the "Best use of Oasis" prize.
- **#26 / #25:** save the demo runs (`public/demos/base44.com.json`, `joinoasis.com.json`, `waveforyou.co.json`), the backup Loom video, and the submission form (#9: team name, description, links). Sachi does the final check before 4:00.
- **#7:** the Wave fixes. The facts are in the issue; deploying them to waveforyou.co is optional.
- Known small items: the seed question can read oddly on sites with brand-only titles (it falls back to "best alternative to <site>"). Lovable blocks the scanner, so it's skipped in comparisons.
