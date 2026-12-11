// HighFive prototype server. Zero dependencies: needs Node 18 or newer.
// Run:  node server.js   then open http://localhost:4321
const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------- config (.env optional) ----------
try {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of env.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch (_) {}
const PORT = process.env.PORT || 4321;
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const PROVIDER = OPENAI_KEY ? 'openai' : ANTHROPIC_KEY ? 'anthropic' : 'offline';

const UA = 'Mozilla/5.0 (compatible; HighFiveScanner/0.1; +https://highfive.local)';
const AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'ClaudeBot', 'Google-Extended'];

// ---------- fetching ----------
async function fetchText(url, ms = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, redirect: 'follow', signal: ctrl.signal });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, ms: Date.now() - t0, finalUrl: r.url };
  } catch (e) {
    return { ok: false, status: 0, text: '', ms: Date.now() - t0, error: String(e.message || e) };
  } finally { clearTimeout(t); }
}

function normUrl(u) {
  u = String(u || '').trim();
  if (!u) throw new Error('No URL');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return new URL(u);
}

// ---------- HTML parsing (regex is enough for a prototype) ----------
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
const strip = s => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function attrs(tag) {
  const o = {};
  tag.replace(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g, (_, k, __, a, b) => { o[k.toLowerCase()] = decode(a ?? b ?? ''); });
  return o;
}

function parseHtml(html) {
  const title = strip((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const metas = (html.match(/<meta\b[^>]*>/gi) || []).map(attrs);
  const meta = n => (metas.find(m => (m.name || m.property || '').toLowerCase() === n) || {}).content || '';
  const jsonld = [];
  const types = new Set();
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1].trim());
      jsonld.push(data);
      (function walk(x) {
        if (Array.isArray(x)) return x.forEach(walk);
        if (x && typeof x === 'object') {
          if (x['@type']) [].concat(x['@type']).forEach(t => types.add(String(t)));
          Object.values(x).forEach(walk);
        }
      })(data);
    } catch (_) { jsonld.push({ _invalid: true }); }
  }
  const h1 = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => strip(m[1])).filter(Boolean);
  const heads = [...html.matchAll(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi)].map(m => strip(m[1])).filter(Boolean).slice(0, 14);
  const body = html
    .replace(/<head[\s\S]*?<\/head>/i, ' ')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ');
  const text = strip(body);
  return {
    title, description: meta('description'), ogTitle: meta('og:title'), ogDescription: meta('og:description'),
    jsonld, types: [...types], h1, heads, text,
  };
}

function robotsAllows(robots, bot) {
  if (!robots) return true;
  const groups = []; let cur = null; let lastWasAgent = false;
  for (let line of robots.split('\n')) {
    line = line.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') {
      if (!lastWasAgent || !cur) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase()); lastWasAgent = true;
    } else { lastWasAgent = false; if (cur && (k === 'allow' || k === 'disallow')) cur.rules.push({ k, v }); }
  }
  const g = groups.find(g => g.agents.includes(bot.toLowerCase())) || groups.find(g => g.agents.includes('*'));
  if (!g) return true;
  const blocksAll = g.rules.some(r => r.k === 'disallow' && r.v === '/');
  const allowsAll = g.rules.some(r => r.k === 'allow' && r.v === '/');
  return !blocksAll || allowsAll;
}

const isHtml = s => /^\s*(<!doctype|<html)/i.test(s || '');

// ---------- scan ----------
async function scan(rawUrl) {
  const u = normUrl(rawUrl);
  const origin = u.origin;
  const [page, robots, llms, sitemap] = await Promise.all([
    fetchText(u.href), fetchText(origin + '/robots.txt', 8000), fetchText(origin + '/llms.txt', 8000), fetchText(origin + '/sitemap.xml', 8000),
  ]);
  const p = parseHtml(page.text || '');
  const robotsTxt = robots.ok && !isHtml(robots.text) ? robots.text : '';
  const bots = AI_BOTS.map(b => ({ bot: b, allowed: robotsAllows(robotsTxt, b) }));
  const richTypes = ['Organization', 'Product', 'SoftwareApplication', 'LocalBusiness', 'Service', 'WebApplication', 'MobileApplication', 'Brand'];
  const hasRich = p.types.some(t => richTypes.includes(t));
  const hasFaqLd = p.types.includes('FAQPage');
  const faqText = /\bfaq\b|frequently asked|questions/i.test(p.heads.join(' ') + ' ' + p.text.slice(0, 20000));
  const offer = /\$\s?\d|pricing|price|free (plan|trial|forever)|per month|\/mo\b|sign up free|get started free/i.test(p.text);
  const llmsOk = llms.ok && !isHtml(llms.text) && llms.text.trim().length > 20;
  const sitemapOk = sitemap.ok && /<(urlset|sitemapindex)/i.test(sitemap.text);
  const blocked = bots.filter(b => !b.allowed).map(b => b.bot);

  const checks = [
    { id: 'readable', label: 'Agents can read the page without running JavaScript', weight: 20, ok: p.text.length >= 400,
      detail: `${p.text.length.toLocaleString()} characters of readable text`,
      why: 'Most AI crawlers read raw HTML. If your words only appear after JavaScript runs, agents see an empty page.' },
    { id: 'title', label: 'Clear page title', weight: 8, ok: p.title.length >= 10, detail: p.title || 'missing',
      why: 'The title is the first thing an agent uses to decide what you are.' },
    { id: 'description', label: 'Meta description says what you do', weight: 8, ok: p.description.length >= 50, detail: p.description || 'missing',
      why: 'A one-line summary agents can quote.' },
    { id: 'h1', label: 'One main headline (H1)', weight: 6, ok: p.h1.length >= 1, detail: p.h1[0] || 'missing',
      why: 'Tells agents the main claim of the page.' },
    { id: 'jsonld', label: 'Structured data (JSON-LD)', weight: 15, ok: p.jsonld.some(j => !j._invalid), detail: p.types.length ? p.types.join(', ') : 'none',
      why: 'Machine-readable facts: name, category, price, FAQs. Agents trust what they can parse.' },
    { id: 'entity', label: 'Says what kind of thing you are (Organization / Product / App)', weight: 8, ok: hasRich,
      detail: hasRich ? p.types.filter(t => richTypes.includes(t)).join(', ') : 'no product or organization type',
      why: 'Lets an agent match you to "find me a tool that…" questions.' },
    { id: 'faq', label: 'Answers buyer questions (FAQ)', weight: 10, ok: hasFaqLd || faqText, detail: hasFaqLd ? 'FAQPage markup' : faqText ? 'FAQ-style text' : 'none found',
      why: 'Agents pick sources that answer the exact question they were asked.' },
    { id: 'offer', label: 'Clear offer or pricing', weight: 7, ok: offer, detail: offer ? 'pricing / offer language found' : 'no pricing or offer found',
      why: 'Shopping agents compare cost. No price means "not enough information".' },
    { id: 'bots', label: 'AI crawlers allowed in robots.txt', weight: 10, ok: blocked.length === 0,
      detail: blocked.length ? 'blocked: ' + blocked.join(', ') : robotsTxt ? 'all allowed' : 'no robots.txt (allowed by default)',
      why: 'If GPTBot or OAI-SearchBot is blocked, ChatGPT cannot read you at all.' },
    { id: 'llms', label: 'llms.txt summary for AI', weight: 5, ok: llmsOk, detail: llmsOk ? 'present' : 'missing',
      why: 'A short plain-text brief written for language models.' },
    { id: 'sitemap', label: 'Sitemap', weight: 3, ok: sitemapOk, detail: sitemapOk ? 'present' : 'missing',
      why: 'Helps crawlers find every page.' },
  ];
  const score = page.ok ? checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0) : 0;

  const ldSummary = p.jsonld.filter(j => !j._invalid).map(j => JSON.stringify(j)).join('\n').slice(0, 1800);
  const agentView = [
    `URL: ${u.href}`,
    `TITLE: ${p.title || '(none)'}`,
    `DESCRIPTION: ${p.description || p.ogDescription || '(none)'}`,
    `H1: ${p.h1.join(' | ') || '(none)'}`,
    `SECTIONS: ${p.heads.join(' | ') || '(none)'}`,
    `STRUCTURED DATA: ${ldSummary || '(none)'}`,
    `LLMS.TXT: ${llmsOk ? llms.text.slice(0, 1200) : '(none)'}`,
    `PAGE TEXT: ${p.text.slice(0, 3500) || '(empty: page needs JavaScript to show content)'}`,
  ].join('\n');

  return {
    url: u.href, host: u.host, fetched: page.ok, status: page.status, error: page.error || null, ms: page.ms,
    title: p.title, description: p.description, h1: p.h1[0] || '', types: p.types,
    checks, score, blockedBots: blocked, agentView, scannedAt: new Date().toISOString(),
  };
}

// ---------- LLM ----------
async function llmJSON(system, user) {
  if (PROVIDER === 'openai') {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: OPENAI_MODEL, temperature: 0.4, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'OpenAI error');
    return JSON.parse(j.choices[0].message.content);
  }
  if (PROVIDER === 'anthropic') {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: 900, temperature: 0.4, system: system + '\nReply with JSON only.',
        messages: [{ role: 'user', content: user }] }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Anthropic error');
    const txt = j.content.map(c => c.text || '').join('');
    return JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  }
  throw new Error('offline');
}

const PERSONAS = [
  { id: 'budget', name: 'Budget shopper', emoji: '💸', brief: 'You care most about price and a free way to start. You will not recommend something if you cannot tell what it costs.' },
  { id: 'rush', name: 'In a hurry', emoji: '⚡', brief: 'You need an answer in 10 seconds. You pick the site that says most clearly, up front, what it does and who it is for.' },
  { id: 'skeptic', name: 'Careful comparer', emoji: '🔍', brief: 'You want proof: specific features, examples, FAQs, and facts you can verify. Vague marketing loses.' },
  { id: 'autopilot', name: 'Autopilot agent', emoji: '🤖', brief: 'You are an automated agent. You trust structured, machine-readable facts (JSON-LD, llms.txt) and clear page text. Missing data = you skip it.' },
  { id: 'fit', name: 'Best-fit matcher', emoji: '🎯', brief: 'You pick whichever site best matches the exact need in the question, judged only by what the page says.' },
];

function shuffle(a, seed) { a = a.slice(); let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 9301 + 49297) % 233280; const j = Math.floor((s / 233280) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

async function runAgents({ question, sites }) {
  if (PROVIDER === 'offline') return { mode: 'offline', results: PERSONAS.map(p => offlineAgent(p, question, sites)) };
  const results = await Promise.all(PERSONAS.map(async (p, i) => {
    const order = shuffle(sites, i + 7); // different order per agent, to reduce position bias
    const system = `You are an AI shopping assistant answering a user's question. Persona: ${p.brief}
You may ONLY use the website snapshots given below. Do not use anything you already know about these brands.
Return JSON: {"choice": "<site id or none>", "confidence": 0-100, "reasons": ["max 3 short reasons, each under 14 words"], "missing": {"<site id>": "what that site was missing, under 12 words"}}.
Pick "none" if no site gives enough information.`;
    const user = `USER QUESTION: ${question}\n\n` + order.map(s => `=== SITE id="${s.id}" (${s.name}) ===\n${s.agentView}`).join('\n\n');
    try {
      const out = await llmJSON(system, user);
      const valid = sites.some(s => s.id === out.choice) ? out.choice : 'none';
      return { persona: p, choice: valid, confidence: Math.max(0, Math.min(100, +out.confidence || 0)), reasons: (out.reasons || []).slice(0, 3), missing: out.missing || {} };
    } catch (e) {
      return { persona: p, choice: 'none', confidence: 0, reasons: ['Agent error: ' + String(e.message).slice(0, 80)], missing: {}, error: true };
    }
  }));
  return { mode: 'llm', provider: PROVIDER, model: PROVIDER === 'openai' ? OPENAI_MODEL : ANTHROPIC_MODEL, results };
}

// Offline stand-in: rule-based, clearly labelled in the UI. Uses only the scan results.
const PERSONA_WEIGHTS = {
  budget: { offer: 3, description: 1, faq: 1, readable: 1 },
  rush: { title: 2, description: 2, h1: 2, readable: 1 },
  skeptic: { faq: 3, readable: 2, jsonld: 1, entity: 1 },
  autopilot: { jsonld: 3, entity: 2, llms: 2, bots: 2 },
  fit: { readable: 2, description: 1, h1: 1, faq: 1 },
};
function offlineAgent(p, question, sites) {
  const words = String(question).toLowerCase().match(/[a-z]{4,}/g) || [];
  const w = PERSONA_WEIGHTS[p.id];
  const scored = sites.map(s => {
    const checks = Object.fromEntries((s.checks || []).map(c => [c.id, c.ok]));
    let sc = 0; for (const k in w) if (checks[k]) sc += w[k];
    const view = (s.agentView || '').toLowerCase();
    const hits = words.filter(x => view.includes(x)).length;
    sc += p.id === 'fit' ? hits * 1.5 : hits * 0.5;
    if (!checks.readable) sc -= 4;
    const missing = Object.keys(w).filter(k => !checks[k]).map(k => (s.checks.find(c => c.id === k) || {}).label).filter(Boolean);
    return { s, sc, missing };
  }).sort((a, b) => b.sc - a.sc);
  const best = scored[0];
  const pick = best && best.sc >= 3 ? best.s.id : 'none';
  const reasons = pick === 'none' ? ['No site gave enough information'] :
    Object.keys(w).filter(k => (best.s.checks.find(c => c.id === k) || {}).ok).slice(0, 3).map(k => 'Has: ' + best.s.checks.find(c => c.id === k).label);
  const missing = Object.fromEntries(scored.filter(x => x.s.id !== pick && x.missing.length).map(x => [x.s.id, 'Missing: ' + x.missing.slice(0, 2)
.join('; ')]));
  return { persona: p, choice: pick, confidence: Math.min(95, Math.round(40 + (best?.sc || 0) * 5)), reasons, missing };
}

// ---------- fixes ----------
async function makeFixes({ scan: s, question, competitorGaps }) {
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
  if (PROVIDER !== 'offline') {
    try {
      const out = await llmJSON(
        'You write website copy that helps AI assistants understand a business. Use ONLY facts present in the page snapshot. Where a fact is missing, write [CONFIRM: what is needed] instead of inventing it. Return JSON {"summary": "2 sentences", "faqs": [{"q": "...", "a": "..."}] } with 4 FAQs; the last FAQ must answer the buyer question.',
        `BUYER QUESTION: ${question}\nWHAT COMPETITORS HAD THAT THIS SITE LACKED: ${competitorGaps || 'n/a'}\n\nPAGE SNAPSHOT:\n${s.agentView}`);
      if (Array.isArray(out.faqs) && out.faqs.length) faqs = out.faqs.slice(0, 5);
      if (out.summary) summary = out.summary;
    } catch (_) {}
  }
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
  return { mode: PROVIDER, jsonld, llms, faqHtml, robots, title, meta, faqs, summary };
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => { try { r(JSON.parse(d || '{}')); } catch { r({}); } }); }); }

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/status') return send(res, 200, { provider: PROVIDER, model: PROVIDER === 'openai' ? OPENAI_MODEL : PROVIDER === 'anthropic' ? ANTHROPIC_MODEL : null });
    if (u.pathname === '/api/scan') return send(res, 200, await scan(u.searchParams.get('url')));
    if (u.pathname === '/api/agents' && req.method === 'POST') return send(res, 200, await runAgents(await body(req)));
    if (u.pathname === '/api/fixes' && req.method === 'POST') return send(res, 200, await makeFixes(await body(req)));
    let file = path.join(__dirname, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(__dirname, 'public'))) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(data);
    });
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}).listen(PORT, () => {
  console.log(`\n  ✋ HighFive is running → http://localhost:${PORT}`);
  console.log(`  Agents: ${PROVIDER === 'offline' ? 'OFFLINE rule-based stand-ins (add OPENAI_API_KEY or ANTHROPIC_API_KEY to .env for real LLM agents)' : PROVIDER + ' / ' + (PROVIDER === 'openai' ? OPENAI_MODEL : ANTHROPIC_MODEL)}\n`);
});
