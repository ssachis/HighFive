# How we work today (submit by 4:00 PM, judging 4:15 PM)

**Sachi owns** the product flow, UI and design, and the system design. **The teammate owns** the build work listed in the GitHub issues.

Rules:
1. Keep the 5-step flow (Ask → Shelf → Compare → Fix → Prove) and the look of `public/` the same as the prototype. To change a screen, label or flow, comment on the issue and tag Sachi first.
2. Keep the agents' JSON shape the same: `{choice, confidence, reasons[], missing{}}`. The UI depends on it.
3. Never invent facts about a business in fixes. Missing facts stay as `[CONFIRM: …]`.
4. Keep the agents honest: they judge only the page snapshots (internet off), with shuffled site order, and "none" is allowed.
5. To save credits, test with 1 agent before running all 5, and reuse scans instead of re-fetching.
6. When an issue is done, post in it a screenshot or the output, plus the Base44 link.
