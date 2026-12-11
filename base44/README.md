# HighFive backend on Base44

The prototype's server logic, moved to Base44 as code.

| Prototype (`server.js`) | Base44 | Issue |
|---|---|---|
| localStorage runs | entities `Brand`, `Competitor`, `Scan`, `Run`, `Fix`, `RankRun` (`entities/`) | #1, #15 |
| `GET /api/scan` → `scan()` | backend function `scanSite` | #2 |
| `POST /api/agents` → `runAgents()` | backend function `runAgents` (5 × `InvokeLLM`) | #3 |
| `POST /api/fixes` → `makeFixes()` | backend function `makeFixes` (1 × `InvokeLLM` + templates) | #4 |
| `POST /api/rank` + polling → `startRank()` / `summarize()` | backend function `rankSite` (1 + ~100 × `InvokeLLM` **with web search**), one call, returns `status: "done"` | #15 |
| "Copy weekly report" button | backend function `weeklyRecheck` (Rank top 5 → scan → agents, + posts to Oasis) | #8 |

## Deploy

From the repo root, with Node 18+:

```bash
npx base44 login                          # approve the code in your browser
npx base44 link --create --name HighFive  # first time only: creates the app
npx base44 deploy -y                      # pushes entities + functions
```

## Call from the UI (issue #5)

Same inputs and outputs as the prototype's API, so `public/app.js` only needs its `api` object swapped:

```js
const api = {
  scan:   url  => base44.functions.invoke('scanSite',  { url }),
  agents: body => base44.functions.invoke('runAgents', body),   // { question, sites, label, kind }
  fixes:  body => base44.functions.invoke('makeFixes', body),   // { scan, question, competitorGaps }
};
```

Depending on the SDK version, `invoke` may return the JSON wrapped as `{ data }`.

Extra inputs (all optional): `brand` (Brand id, saved on Scan/Run/Fix), `save: false` (don't store), and for `runAgents`, `personas: 1` (run one agent while testing, to save credits).

## Rank (issue #15)

`rankSite({ question, you, total = 100 })` writes `total / 5` question variants, asks each one 5 times to `InvokeLLM` **with** `add_context_from_internet: true` using the prototype's `RANK_INSTRUCTIONS`, parses the `BRANDS:` line and scores brands with the prototype's `parseBrands` + `summarize`. It returns the same JSON as `GET /api/rank/:id` with `status: "done"` (or `"error"` if no answer came back) and saves a `RankRun`. Credit-heavy: test with `total: 20`. It stops starting new calls after ~250 s, to stay inside Base44's 5-minute limit. Skipped calls count as failed. It also returns `rows` (every brand, sorted), so the page can merge its batches of 20 exactly. Temporary errors (429, timeouts, 5xx) are retried twice, after 2 s and 5 s, with 5 calls at a time. If Base44's monthly integration credits run out (HTTP 402), it stops at once, keeps the answers it already has and sets `creditsExhausted: true`.

## Weekly re-check + Oasis (issue #8)

`weeklyRecheck({ url, question, brand?, rankTotal = 20 })` runs Rank (20 answers), re-scans you + the **top 5** competitors (skipping any it can't read), asks the 5 AI shoppers again (saved as a `Run` labelled "Weekly · live"), compares with the previous live run for that site, and returns `report`: the same text as the "Copy weekly report" button, starting with `Found: X% of N AI answers mention you` and `AI recommends instead: …`.

Oasis can't fetch URLs, so HighFive pushes the report to Oasis through its REST API:

1. In Oasis, create a teammate "HighFive" in a room connected to your Slack. Instructions: *"When a HighFive weekly report arrives, post it to the team, say in one line why we're losing (from 'Still missing'), and ask whether to draft new fixes. Never suggest or ship fixes until a person approves."*
2. Oasis → Settings → API: create a key. Find the room id (`GET /organizations/{org_id}/rooms`) and the teammate's id.
3. Add Base44 secrets `OASIS_API_KEY`, `OASIS_ROOM_ID` and `OASIS_AGENT_ID`.
4. Call `weeklyRecheck` once a week. Each call posts the report into the room and mentions the teammate. `{ notify: false }` skips posting.

## Rules kept from the prototype (TEAM.md)

- Agents judge only the page snapshots: `add_context_from_internet` is off, site order is shuffled per agent, and `"none"` is allowed. A choice that isn't a real site id becomes `"none"`.
- Fixes use only facts from the page. Anything missing stays as `[CONFIRM: …]`. If the LLM call fails, the templates are used and `mode` is `"template"`.

## Check it still matches the prototype

`tests/parity.mjs` runs `server.js` and these functions on the same fake websites and fake LLM replies, then compares the output:

```bash
npm i --no-save esbuild && node tests/parity.mjs .
```
