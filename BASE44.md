# Moving HighFive into Base44

The hackathon needs the project to be on Base44. Here's how each part of this prototype maps over.

| Prototype | Base44 |
|---|---|
| `scan()` in server.js | **Backend function** `scanSite(url)`. Paste the `scan`, `parseHtml`, `robotsAllows` and `fetchText` functions; they use only `fetch`. |
| `runAgents()` (5 personas) | 5 calls to **`InvokeLLM`**. Use each persona's `system` text as the prompt, send the 3 page snapshots, and set `response_json_schema` to `{choice, confidence, reasons[], missing{}}`. Leave `add_context_from_internet` **off**, so the agents only judge the pages. |
| `makeFixes()` | One `InvokeLLM` call with the same prompt, plus the template code for JSON-LD / llms.txt / robots.txt. |
| localStorage runs | **Entities**: `Brand {url, question}`, `Competitor {brand, url}`, `Scan {site, score, checks[], agentView}`, `Run {brand, label, kind: live/preview, picked, total, hits[]}`, `Fix {brand, type, content}` |
| UI | Paste the prompt below into Base44's builder. |

## Prompt to paste into Base44

> Build "HighFive". The tagline is "When AI shops for your customers, does it pick you?" It's a single-page app with 5 steps in a top pill nav: Ask, Shelf, Compare, Fix, Prove.
> Style: warm paper background #f5f2ec, ink #17151c, one violet accent #5a3cf0, green #14894b for wins, red #d4462f for gaps. Headings in Instrument Serif; body text in Geist. Use rounded 18px cards with thin #e4dfd6 borders and lots of white space. Keep it calm, not flashy.
> **Ask:** a large question input ("What would your customer ask an AI?"). Below it, three URL inputs: Your site (violet tint), Competitor, Competitor. A black "Ask 5 AI shoppers →" button.
> **Shelf:** a meter of 5 hand slots (✋), grey until filled, with a "N / 5 picked you" label. Fill each slot with a spring animation as an agent picks you. At 5/5, say "High five!". Below that, one card per site plus a "None" card. As each agent decides, drop its emoji token onto the site it chose. Then show 5 agent cards (emoji, name, who it picked, 3 reasons, and a red "Why not you" note).
> **Compare:** score rings out of 100 per site, then a table of checks × sites with ✓/✕. A red left border and a GAP tag mark rows where a competitor passes and you fail.
> **Fix:** tabs (Structured data, FAQ, llms.txt, robots.txt, Title, Meta description) over a dark, editable code box with a Copy button. Buttons: "Preview: ask the 5 shoppers again with these fixes" and "I deployed it → re-scan the live site".
> **Prove:** a row of run cards labelled BEFORE · LIVE, PREVIEW · NOT LIVE and AFTER · LIVE, each with a big pick count, 5 mini hand squares and the readiness score. Under them, a lavender note explaining what it proves and what it doesn't, and a "Copy weekly report (for Oasis / Slack)" button.

## Oasis

Point an Oasis agent at the weekly report text, or the `Run` entity. Each week it re-runs the scan, posts "picked 1/5 → 4/5" to Slack or WhatsApp, and asks for approval before suggesting new fixes.
