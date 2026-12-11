# HighFive: 2-minute demo script

**Before you go on stage:** have the Base44 app open, run both presets once, and save the numbers below. Fill each `[ ]` from a real run. Never say a number we didn't measure.

| | Oasis (judge) | Wave (ours) |
|---|---|---|
| Found: % of AI answers that mention you | 0% of 20 | 0% of 20 |
| #1 brand AI recommends instead | Cole (pocodot.ai), 50% | Virlo (virlo.ai), 55% |
| Readable text (characters) | 5,070 | 308 → 952 after fixes |
| Readiness before → after | 90 → 100 | 58 → 93 |
| Chosen by 5 shoppers, before → after | 0/5 → 0/5 → **4/5** after confirming WhatsApp | 4/5 → 5/5 |

_Measured on the live Base44 app, Dec 11, ~2:05 PM: one 20-answer Rank per preset, 20/20 answers came back each time (#15, #21)._
- **Wave:** against today's Rank top 5, shoppers pick Wave **4/5 before** fixes (Autopilot → Virlo) and **5/5 after**. The "5 out of 5" line below holds for the preview, or against the fallback competitors (#6).
- **Oasis:** fixes alone keep it at 0/5, because HighFive leaves `[CONFIRM: if WhatsApp is supported]` instead of guessing. Confirming that one fact ("works inside Slack, WhatsApp and iMessage") and re-testing gives **4/5**. The holdout says "no pricing information".
- Oasis's readable text shows 5,070 → 4,283 after fixes because of a preview counting bug (#21). Don't quote the after number until that's fixed.

---

**0:00 · Hook (10s)**
"Your customers don't Google anymore. They ask AI. And if the AI doesn't name you, you don't exist. So: is AI recommending you, or your competitors?"

**0:10 · Oasis, the judge's company (35s)**
Click **Oasis · judge's company** → **Find my top 5**.
- "We asked AI with live web search [100] times what the best AI teammate for Slack and WhatsApp is. Oasis shows up in [ ]% of answers. These are the 5 brands it recommends instead."
- Point at the crawler box: "This is exactly what AI crawlers get from joinoasis.com: raw HTML, no JavaScript."
- "And when 5 AI shoppers read the pages side by side, here's who they pick, and why not you."

**0:45 · Wave, our own product (30s)**
Click **Wave · our site**.
- "Wave is our YouTube Shorts analyzer. When AI actually reads our page, it picks us **5 out of 5** times."
- "But AI search finds us in [ ]% of 100 answers. Why? Look: crawlers see 308 characters. To AI, our page is almost empty."
- "So this was never a quality problem. It's a *being found* problem."

**1:15 · Optimize (25s)**
Click **Optimize my site**. Drag the divider.
- "HighFive writes the fixes from our own page: structured data, an FAQ, llms.txt. It never makes facts up; anything unsure is marked CONFIRM."
- "Right side: the same tests, with the fixes. Readable text goes from 308 to [ ], and readiness from [ ] to [ ]."
- Only if it's true: "We shipped these to waveforyou.co today. Here's the live re-scan."

**1:40 · Oasis keeps it going (10s)**
Show the Slack or WhatsApp message from the Oasis teammate.
- "Every week, HighFive asks the same 100 questions again and posts the change to the team through Oasis. It never ships a fix without a person's OK."

**1:50 · Close (10s)**
"HighFive finds who AI recommends instead of you, fixes your site, and proves it every week. Built on Base44, running live right now."

---

## If a judge pushes back

- **"Is this ChatGPT?"** "It's AI with live web search, the same kind of system. We say 'AI answers', not 'ChatGPT', because we can't query ChatGPT's app directly."
- **"Did the fix change ChatGPT today?"** "No. Search has to re-crawl the site first, which takes days. The left side changes weekly, and we track it. The right side changes now: once AI reads the fixed page, it chooses differently."
- **"Is this different from Profound or Peec?"** "They show a visibility dashboard. We show the gap: who AI picks instead of you, what its crawler actually sees, and the fix, tested before you ship it."
- **If the Wi-Fi fails:** play the backup video (#9).
