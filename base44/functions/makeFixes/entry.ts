// @ts-nocheck
// makeFixes(scan, question, gaps): Base44 port of makeFixes() in server.js (issue #4).
// Input:  { scan, question, competitorGaps?, brand?, model?, save? = true }
//   - scan: a scanSite() result (needs host, title, description, checks, blockedBots, agentView)
// Output: { mode, jsonld, llms, faqHtml, robots, title, meta, faqs, summary, fixIds } — same as POST /api/fixes.
// Rule (TEAM.md): only facts from the page. Anything missing stays as [CONFIRM: …].
// One InvokeLLM call writes the summary and FAQs; everything else is templates.
import { createClientFromRequest } from 'npm:@base44/sdk';

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '2 sentences, only facts from the page snapshot' },
    faqs: {
      type: 'array',
      description: '4 FAQs; the last one answers the buyer question',
      items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } }, required: ['q', 'a'] },
    },
  },
  required: ['summary', 'faqs'],
};

async function makeFixes(core, { scan: s, question, competitorGaps, model }) {
  const host = s.host.replace(/^www\./, '');
  const name = (s.title || host).split(/[|–—-]/)[0].trim() || host;
  const desc = s.description || `[CONFIRM: one sentence on what ${name} does and who it is for]`;
  let faqs = [
    { q: `What is ${name}?`, a: desc },
    { q: `Who is ${name} for?`, a: '[CONFIRM: your ideal customer in one sentence]' },
    { q: `How much does ${name} cost?`, a: '[CONFIRM: price, free plan or free trial]' },
    { q: question || `How is ${name} different from alternatives?`, a: '[CONFIRM: answer this buyer question directly, 2 sentences]' },
  ];
  let summary = desc;
  let llmError = null;
  try {
    const params = {
      prompt: 'You write website copy that helps AI assistants understand a business. Use ONLY facts present in the page snapshot. Where a fact is missing, write [CONFIRM: what is needed] instead of inventing it. This is the final customer-facing copy: never mention the snapshot, the site or missing information (no \"the site does not say…\", no \"not mentioned\"). Put the [CONFIRM: …] exactly where the fact belongs, phrased as a short question the owner can answer, so the answer can replace it, e.g. \"Oasis works in Slack and [CONFIRM: Does it work in WhatsApp?].\" Return JSON {"summary": "2 sentences", "faqs": [{"q": "...", "a": "..."}] } with 4 FAQs; the last FAQ must answer the buyer question.'
        + `\n\nBUYER QUESTION: ${question}\nWHAT COMPETITORS HAD THAT THIS SITE LACKED: ${competitorGaps || 'n/a'}\n\nPAGE SNAPSHOT:\n${s.agentView}`,
      response_json_schema: FIX_SCHEMA,
      add_context_from_internet: false,
    };
    if (model) params.model = model;
    let out = await core.InvokeLLM(params);
    if (typeof out === 'string') out = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (Array.isArray(out.faqs) && out.faqs.length) faqs = out.faqs.slice(0, 5);
    if (out.summary) summary = out.summary;
  } catch (e) { llmError = String(e?.message || e).slice(0, 120); }

  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Organization', name, url: `https://${s.host}/`, description: summary },
      { '@type': 'SoftwareApplication', name, url: `https://${s.host}/`, applicationCategory: '[CONFIRM: e.g. BusinessApplication]', operatingSystem: 'Web', description: summary,
        offers: { '@type': 'Offer', price: '[CONFIRM: 0]', priceCurrency: 'USD' } },
      { '@type': 'FAQPage', mainEntity: faqs.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) },
    ],
  };
  const jsonld = `<script type="application/ld+json">\n${JSON.stringify(ld, null, 2)}\n</script>`;
  const llms = `# ${name}\n\n> ${summary}\n\n## What it does\n- [CONFIRM: main feature]\n- [CONFIRM: second feature]\n\n## Who it's for\n- [CONFIRM: ideal customer]\n\n## Pricing\n- [CONFIRM: price / free plan]\n\n## Key pages\n- [Home](https://${s.host}/)\n`;
  const faqHtml = `<section id="faq">\n  <h2>Frequently asked questions</h2>\n${faqs.map(f => `  <h3>${f.q}</h3>\n  <p>${f.a}</p>`).join('\n')}\n</section>`;
  const robots = s.blockedBots.length ? `# Let AI assistants read your site\n${s.blockedBots.map(b => `User-agent: ${b}\nAllow: /`).join('\n\n')}\n` : '';
  const titleOk = (s.checks.find(c => c.id === 'title') || {}).ok;
  const title = titleOk ? '' : `<title>${name}: ${summary.split(/[.!?]/)[0].slice(0, 50)}</title>`;
  const meta = s.description ? '' : `<meta name="description" content="${summary.replace(/"/g, '&quot;').slice(0, 155)}">`;
  return { mode: llmError ? 'template' : 'llm', jsonld, llms, faqHtml, robots, title, meta, faqs, summary, ...(llmError ? { llmError } : {}) };
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const input = await req.json().catch(() => ({}));
    const s = input.scan;
    if (!s || !s.host || !Array.isArray(s.checks)) return Response.json({ error: 'scan (a scanSite result) is required' }, { status: 400 });
    s.blockedBots = s.blockedBots || [];

    const out = await makeFixes(base44.asServiceRole.integrations.Core, input);

    const fixIds = {};
    let saveError = null;
    if (input.save !== false) {
      for (const type of ['jsonld', 'faqHtml', 'llms', 'robots', 'title', 'meta']) {
        if (!out[type]) continue; // e.g. no robots.txt fix needed
        try {
          const rec = await base44.asServiceRole.entities.Fix.create({ brand: input.brand || undefined, type, content: out[type], site: s.url || `https://${s.host}/` });
          fixIds[type] = rec?.id ?? null;
        } catch (e) { saveError = String(e?.message || e); }
      }
    }
    return Response.json({ ...out, fixIds, ...(saveError ? { saveError } : {}) });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
