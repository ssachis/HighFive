<p align="center"><img src="public/logo.png" alt="HighFive" width="220"></p>

# HighFive

**When AI shops for your customers, does it pick you?**

See when AI recommends your competitor. Fix your site so AI picks you. Prove it. Win all 5 AI shoppers and you get a high five.

Built at **Madison Avenue: The Media and Advertising Hackathon** (localhost:nyc × Plug and Play × Base44), December 11, 2026.
Track: **Ads After Search**, helping brands get seen inside AI answers and shopping agents.

---

## The problem

Shoppers are asking AI assistants what to buy instead of searching. To be recommended, a brand has to clear two hurdles:

1. **Get found.** The AI's search has to return the brand's site at all.
2. **Get chosen.** Once the AI reads the site, it has to pick that brand over the competitors.

Most brands fail one or both, and never find out. Existing tools give a readiness score or a visibility dashboard, but don't show proof that a change actually made AI pick the brand.

## What HighFive does

HighFive runs a simple loop: **See → Compare → Fix → Prove.**

| Step | What happens |
|---|---|
| **1. See: what AI sees** | Fetches the live page without JavaScript, the way many AI crawlers read it, and shows it next to the page a person sees. Flags what's missing: price, product details, clear answers, structured data. |
| **2. Compare: who AI picks** | Five AI shopper agents, each with a different need (Budget shopper, In a hurry, Careful comparer, Autopilot agent, Best-fit matcher), read the brand's page and competitors' pages in shuffled order. Each picks one product and explains why. |
| **3. Fix: make it AI-ready** | Writes what the agents were missing: an AI-readable product summary, FAQ answers, structured data (JSON-LD) and `llms.txt`. Checks that AI crawlers are allowed. Never invents facts; anything unverified is marked `[CONFIRM]`. |
| **4. Prove: before vs. after** | Re-runs the same shoppers, competitors and model on the fixed page and shows the change, for example "picked 0 of 5 → 5 of 5", with every agent's reasoning saved and clickable. |

An **Oasis** agent brings the results to where teams work, in Slack or WhatsApp. It reports wins and losses, explains why the brand is losing, asks a person to approve each fix, and re-checks every week.

## How it's built

- **Base44**: the whole app, including its database, backend functions and built-in AI calls.
  - A backend function fetches each URL's raw HTML and extracts the text, title, meta description and JSON-LD an AI agent can read.
  - Shopper agents use Base44's `InvokeLLM` with a JSON response schema (`choice`, `reasons`, `missing`).
  - Every run is stored, so results can be shown again without re-running.
- **Oasis**: the AI teammate in Slack or WhatsApp that reports results and handles approvals.

### Data model

| Entity | Fields |
|---|---|
| `Brand` | name, website, category |
| `Competitor` | brand, name, website |
| `Request` | shopper persona and need |
| `Run` | request, repeat, chosen site, reasons, missing info, timestamp |
| `Fix` | brand, generated content, status (proposed / approved / deployed) |

## How we keep the results honest

- **Same test, one change.** Before and after use the same shopper requests, competitors and model. Page order is shuffled on every run.
- **Stability check.** The original page is tested twice before any fix, to show the test gives consistent results.
- **Everything is inspectable.** Each agent's input and full answer is saved and can be opened.
- **No invented claims.** Generated fixes only use facts from the brand's own page; anything else is flagged `[CONFIRM]`.

## What HighFive does *not* claim

- **It does not guarantee placement in ChatGPT or any AI search.** Real AI search depends on crawling, search ranking and what other sites say about a brand, which takes days to weeks. HighFive makes a site findable and choosable, then tracks real AI answers over time.
- **The shopper agents are a simulation.** They show how an AI would choose *if* it reads the pages. Whether test winners also rise in real AI answers is what our weekly tracking is designed to measure.

## Demo

1. **Judge's brand, diagnosis only:** a real brand vs. two competitors, with AI shoppers' picks and reasons.
2. **Live fix on a site we own (waveforyou.co):** before scan → AI shopper test → fix deployed (`/llms.txt`, structured data, FAQ) → re-test.
3. **Oasis:** the agent messages the team in Slack and asks for approval before the fix ships.

## Roadmap

- **More assistants:** ChatGPT, Gemini, Perplexity and shopping agents, tracked side by side.
- **Real-answer tracking:** weekly checks of real AI answers for each brand's key questions, to measure whether test winners also win in real answers.
- **Pre-test before publishing:** A/B test new pages and product listings on AI shoppers before going live.
- **AI ad intelligence:** show where a brand already wins for free and where paying for AI ads (such as ChatGPT ads) would make a difference.
- **Agency mode:** run HighFive for many brands at once.

## Run the prototype

```
cd HighFive
cp .env.example .env    # add OPENAI_API_KEY or ANTHROPIC_API_KEY for real LLM agents
node server.js          # Node 18+, no packages to install
```

Open http://localhost:4321. Without a key, the agents are rule-based stand-ins, and the badge in the top-right says so. On a Mac you can double-click `start.command` instead.

Files:
- `server.js`: the scanner, the 5 agents and the fix writer
- `public/`: the 5-step UI
- `BASE44.md`: how each part moves into Base44
- `TEAM.md`: who owns what today

## Team

- Sachi Singh, Software Engineer
- Puneet Tulsiani, Software Developer

## Links

- Demo video: _link_
- Live app (Base44): https://high-five-a102ef32.base44.app
