// @ts-nocheck
// runAgents(question, sites[]): Base44 port of runAgents() in server.js (issue #3).
// Input:  { question, sites: [{id, name, agentView, checks?}], brand?, label?, kind?, personas?, model?, save? = true }
//   - sites[0] with id "you" is the brand; competitors are "c1", "c2", … (same ids as public/app.js)
//   - personas: how many personas to run (1–5). Use 1 while testing to save credits.
// Output: { mode, provider, model, results[], runId } — same shape as POST /api/agents.
// Rules (TEAM.md): agents judge only the page snapshots (internet OFF), site order is
// shuffled per agent, "none" is allowed, and a choice that isn't a real site id becomes "none".
import { createClientFromRequest } from 'npm:@base44/sdk';

const PERSONAS = [
  { id: 'budget', name: 'Budget shopper', emoji: '💸', brief: 'You care most about price and a free way to start. You will not recommend something if you cannot tell what it costs.' },
  { id: 'rush', name: 'In a hurry', emoji: '⚡', brief: 'You need an answer in 10 seconds. You pick the site that says most clearly, up front, what it does and who it is for.' },
  { id: 'skeptic', name: 'Careful comparer', emoji: '🔍', brief: 'You want proof: specific features, examples, FAQs, and facts you can verify. Vague marketing loses.' },
  { id: 'autopilot', name: 'Autopilot agent', emoji: '🤖', brief: 'You are an automated agent. You trust structured, machine-readable facts (JSON-LD, llms.txt) and clear page text. Missing data = you skip it.' },
  { id: 'fit', name: 'Best-fit matcher', emoji: '🎯', brief: 'You pick whichever site best matches the exact need in the question, judged only by what the page says.' },
];

function shuffle(a, seed) { a = a.slice(); let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 9301 + 49297) % 233280; const j = Math.floor((s / 233280) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// Same prompt text as server.js. InvokeLLM takes one prompt, so system + user are joined.
function buildPrompt(p, question, order) {
  const system = `You are an AI shopping assistant answering a user's question. Persona: ${p.brief}
You may ONLY use the website snapshots given below. Do not use anything you already know about these brands.
Return JSON: {"choice": "<site id or none>", "confidence": 0-100, "reasons": ["max 3 short reasons, each under 14 words"], "missing": {"<site id>": "what that site was missing, under 12 words"}}.
Pick "none" if no site gives enough information.`;
  const user = `USER QUESTION: ${question}\n\n` + order.map(s => `=== SITE id="${s.id}" (${s.name}) ===\n${s.agentView}`).join('\n\n');
  return system + '\n\n' + user;
}

// {choice, confidence, reasons[], missing{}} with the real site ids filled in.
function schemaFor(sites) {
  return {
    type: 'object',
    properties: {
      choice: { type: 'string', enum: [...sites.map(s => s.id), 'none'], description: 'Site id you recommend, or none' },
      confidence: { type: 'number', description: '0-100' },
      reasons: { type: 'array', items: { type: 'string' }, description: 'Max 3 short reasons, each under 14 words' },
      missing: {
        type: 'object',
        description: 'For each site you did not pick: what it was missing, under 12 words',
        properties: Object.fromEntries(sites.map(s => [s.id, { type: 'string' }])),
      },
    },
    required: ['choice', 'confidence', 'reasons', 'missing'],
  };
}

const scoreOf = s => (s?.checks || []).reduce((t, c) => t + (c.ok ? (c.weight || 0) : 0), 0);

async function runAgents(core, { question, sites, personas = 5, model }) {
  const list = PERSONAS.slice(0, Math.max(1, Math.min(5, +personas || 5)));
  const schema = schemaFor(sites);
  const results = await Promise.all(list.map(async (p, i) => {
    const order = shuffle(sites, i + 7); // different order per agent, to reduce position bias
    try {
      const params = { prompt: buildPrompt(p, question, order), response_json_schema: schema, add_context_from_internet: false };
      if (model) params.model = model;
      let out = await core.InvokeLLM(params);
      if (typeof out === 'string') out = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
      const valid = sites.some(s => s.id === out.choice) ? out.choice : 'none';
      return { persona: p, choice: valid, confidence: Math.max(0, Math.min(100, +out.confidence || 0)), reasons: (out.reasons || []).slice(0, 3), missing: out.missing || {} };
    } catch (e) {
      return { persona: p, choice: 'none', confidence: 0, reasons: ['Agent error: ' + String(e?.message || e).slice(0, 80)], missing: {}, error: true };
    }
  }));
  return { mode: 'llm', provider: 'base44', model: model || 'base44-default', results };
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const input = await req.json().catch(() => ({}));
    const sites = Array.isArray(input.sites) ? input.sites.filter(s => s && s.id) : [];
    if (!sites.length) return Response.json({ error: 'sites[] is required' }, { status: 400 });

    const out = await runAgents(base44.asServiceRole.integrations.Core, { ...input, sites });

    let runId = null, saveError = null;
    if (input.save !== false) {
      const you = sites.find(s => s.id === 'you');
      try {
        const rec = await base44.asServiceRole.entities.Run.create({
          brand: input.brand || undefined,
          label: input.label || 'Before',
          kind: input.kind === 'preview' ? 'preview' : 'live',
          picked: out.results.filter(r => r.choice === 'you').length,
          total: out.results.length,
          hits: out.results.map(r => r.choice === 'you'),
          mode: out.mode, model: out.model,
          score: you ? scoreOf(you) : undefined,
          host: you?.name || undefined,
          question: input.question || undefined,
          results: out.results,
        });
        runId = rec?.id ?? null;
      } catch (e) { saveError = String(e?.message || e); }
    }
    return Response.json({ ...out, runId, ...(saveError ? { saveError } : {}) });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
