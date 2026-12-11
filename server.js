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
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const PROVIDER = OPENAI_KEY ? 'openai' : ANTHROPIC_KEY ? 'anthropic' : GEMINI_KEY ? 'gemini' : 'offline';
const MODEL_NAME = PROVIDER === 'openai' ? OPENAI_MODEL : PROVIDER === 'anthropic' ? ANTHROPIC_MODEL : PROVIDER === 'gemini' ? GEMINI_MODEL : null;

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
  const map = Object.fromEntries((process.env.HIGHFIVE_MOCK_HOSTS || '').split(',').filter(Boolean).map(x => x.split('=')));
  const bare = u.replace(/^https?:\/\//i, '').replace(/^www\./, '').split('/')[0];
  if (map[bare]) u = 'http://' + map[bare] + '/'; // dev-only: point a domain at a local mock
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return new URL(u);
}

// ---------- HTML parsing (regex is enough for a prototype) ----------
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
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
    // the site's own icon: apple-touch-icon first (largest), then any rel=icon
    icons: (html.match(/<link\b[^>]*>/gi) || []).map(attrs).filter(l => /icon/i.test(l.rel || '') && l.href)
      .sort((a, b) => (/apple/i.test(b.rel) - /apple/i.test(a.rel)) || ((parseInt(b.sizes) || 0) - (parseInt(a.sizes) || 0))).map(l => l.href),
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
    icon: (() => { try { return p.icons[0] ? new URL(p.icons[0], page.finalUrl || u.href).href : ''; } catch (_) { return ''; } })(),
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
  if (PROVIDER === 'gemini') {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.4, responseMimeType: 'application/json' } }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
    const txt = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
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
  return { mode: 'llm', provider: PROVIDER, model: MODEL_NAME, results };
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


// ---------- RANK: are you FOUND in AI answers? (AI with live web search) ----------
const SEARCH_MODEL = process.env.OPENAI_SEARCH_MODEL || 'gpt-4.1-mini';
const NOT_BRANDS = new Set(['amazon.com','reddit.com','youtube.com','wikipedia.org','forbes.com','nytimes.com','medium.com','quora.com','g2.com','capterra.com','linkedin.com','facebook.com','instagram.com','tiktok.com','x.com','twitter.com','google.com','apple.com','producthunt.com','trustpilot.com','walmart.com','target.com','ebay.com','bbc.co.uk','theverge.com','techcrunch.com']);
function rootDomain(h) {
  h = String(h || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '').replace(/:\d+$/, '');
  const p = h.split('.');
  if (p.length > 2 && /^(co|com|org|net|ac)$/.test(p[p.length - 2])) return p.slice(-3).join('.');
  return p.slice(-2).join('.');
}

async function genQuestions(question, n) {
  if (n <= 1) return [question];
  try {
    const out = await llmJSON('You write realistic questions shoppers type into AI assistants. Return JSON {"questions": [...]}.',
      `Write ${n - 1} different ways real customers would ask an AI for a recommendation in the same category as: "${question}". Vary need, budget and wording. Do not name any brand.`);
    return [question, ...(out.questions || []).slice(0, n - 1)];
  } catch (_) { return [question]; }
}

const RANK_INSTRUCTIONS = 'You are an AI shopping assistant. Use web search. Answer the user, recommending the best specific brands or products (up to 5, best first). On the very last line write exactly: BRANDS: Name | domain.com; Name | domain.com (in the order you recommended them).';
async function searchAnswer(q) {
  if (PROVIDER === 'openai') {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: SEARCH_MODEL, tools: [{ type: 'web_search' }], instructions: RANK_INSTRUCTIONS, input: q }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'OpenAI error');
    let text = j.output_text || ''; const cites = [];
    for (const o of j.output || []) for (const c of o.content || []) {
      if (c.text && !j.output_text) text += c.text;
      for (const a of c.annotations || []) if (a.url) cites.push(a.url);
    }
    return { text, cites };
  }
  if (PROVIDER === 'anthropic') {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: 1200, system: RANK_INSTRUCTIONS,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }], messages: [{ role: 'user', content: q }] }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Anthropic error');
    let text = ''; const cites = [];
    for (const c of j.content || []) {
      if (c.type === 'text') { text += c.text; for (const a of c.citations || []) if (a.url) cites.push(a.url); }
      if (c.type === 'web_search_tool_result') for (const x of c.content || []) if (x.url) cites.push(x.url);
    }
    return { text, cites };
  }
  if (PROVIDER === 'gemini') {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: RANK_INSTRUCTIONS }] }, contents: [{ role: 'user', parts: [{ text: q }] }],
        tools: [{ google_search: {} }] }),
    });
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
    const c = j.candidates?.[0] || {};
    const text = (c.content?.parts || []).map(p => p.text || '').join('');
    // Grounding links are Google redirect URLs; the chunk title is usually the source's domain.
    const cites = (c.groundingMetadata?.groundingChunks || []).map(g => g.web?.title || g.web?.uri || '').filter(Boolean);
    return { text, cites };
  }
  throw new Error('offline');
}

function parseBrands(text) {
  const line = (text.match(/BRANDS:\s*(.+)\s*$/im) || [])[1] || '';
  return line.split(';').map(x => x.split('|').map(y => y.trim())).filter(x => x[0])
    .map(([name, dom]) => ({ name: name.replace(/\*+/g, ''), domain: rootDomain(dom || '') }))
    .filter(b => b.domain && b.domain.includes('.') && !NOT_BRANDS.has(b.domain));
}

const jobs = new Map();
function startRank({ question, you, total = 100 }) {
  const id = Math.random().toString(36).slice(2, 10);
  const youDomain = rootDomain(you);
  const job = { id, question, youDomain, total, done: 0, failed: 0, answers: [], questions: [], status: 'running', startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      if (PROVIDER === 'offline' && !process.env.HIGHFIVE_MOCK) throw new Error('Rank needs an API key: it asks real AI models with live web search. Add GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY to .env');
      const perQ = 5, nq = Math.max(1, Math.round(total / perQ));
      job.questions = process.env.HIGHFIVE_MOCK ? mockQuestions(question, nq) : await genQuestions(question, nq);
      job.total = job.questions.length * perQ;
      const tasks = job.questions.flatMap(q => Array.from({ length: perQ }, () => q));
      let i = 0;
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (i < tasks.length) {
          const q = tasks[i++];
          try {
            const a = process.env.HIGHFIVE_MOCK ? await mockAnswer(youDomain) : await searchAnswer(q);
            job.answers.push({ q, brands: parseBrands(a.text), cites: a.cites.map(rootDomain) });
          } catch (e) { job.failed++; job.lastError = String(e.message || e).slice(0, 160); }
          job.done++;
        }
      }));
      job.status = 'done';
    } catch (e) { job.status = 'error'; job.error = String(e.message || e); }
  })();
  return job;
}

function summarize(job) {
  const n = job.answers.length || 1; const agg = {};
  for (const a of job.answers) {
    const seen = new Set();
    a.brands.forEach((b, pos) => {
      if (seen.has(b.domain)) return; seen.add(b.domain);
      const x = agg[b.domain] ||= { domain: b.domain, names: {}, mentions: 0, top: 0, posSum: 0, cited: 0 };
      x.mentions++; x.posSum += pos + 1; if (pos === 0) x.top++; x.names[b.name] = (x.names[b.name] || 0) + 1;
    });
    for (const d of new Set(a.cites)) if (agg[d]) agg[d].cited++;
  }
  const rows = Object.values(agg).map(x => ({ domain: x.domain, name: Object.entries(x.names).sort((a, b) => b[1] - a[1])[0][0],
    mentionRate: x.mentions / n, topRate: x.top / n, avgPos: +(x.posSum / x.mentions).toFixed(1), cited: x.cited }))
    .sort((a, b) => b.mentionRate - a.mentionRate || a.avgPos - b.avgPos);
  const youRow = rows.find(r => r.domain === job.youDomain) || { domain: job.youDomain, name: job.youDomain, mentionRate: 0, topRate: 0, avgPos: null, cited: 0 };
  const top5 = rows.filter(r => r.domain !== job.youDomain).slice(0, 5);
  const youRank = rows.findIndex(r => r.domain === job.youDomain);
  return { id: job.id, status: job.status, error: job.error, done: job.done, total: job.total, failed: job.failed, lastError: job.lastError,
    questions: job.questions, top5, you: { ...youRow, rank: youRank >= 0 ? youRank + 1 : null }, brandsSeen: rows.length,
    mode: process.env.HIGHFIVE_MOCK ? 'mock' : PROVIDER, model: PROVIDER === 'openai' ? SEARCH_MODEL : MODEL_NAME,
    samples: job.answers.slice(-3).map(a => ({ q: a.q, brands: a.brands.map(b => b.name) })) };
}

// Dev-only mock (HIGHFIVE_MOCK=1) so the UI can be built without spending credits. Labelled "mock" everywhere.
function mockQuestions(q, n) { return Array.from({ length: n }, (_, i) => i ? q + ' (variant ' + i + ')' : q); }
async function mockAnswer(you) {
  await new Promise(r => setTimeout(r, 60 + Math.random() * 120));
  const pool = [['vidIQ', 'vidiq.com', .8], ['TubeBuddy', 'tubebuddy.com', .7], ['Social Blade', 'socialblade.com', .45], ['Metricool', 'metricool.com', .3], ['Opus Clip', 'opus.pro', .28], ['Viewstats', 'viewstats.com', .2]];
  const picked = pool.filter(p => Math.random() < p[2]).sort(() => Math.random() - .5);
  return { text: 'BRANDS: ' + picked.map(p => p[0] + ' | ' + p[1]).join('; '), cites: picked.map(p => 'https://' + p[1]) };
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
        'You write website copy that helps AI assistants understand a business. Use ONLY facts present in the page snapshot. Where a fact is missing, write [CONFIRM: what is needed] instead of inventing it. This is the final customer-facing copy: never mention the snapshot, the site or missing information (no \"the site does not say…\", no \"not mentioned\"). Put the [CONFIRM: …] exactly where the fact belongs, phrased as a short question the owner can answer, so the answer can replace it, e.g. \"Oasis works in Slack and [CONFIRM: Does it work in WhatsApp?].\" Return JSON {"summary": "2 sentences", "faqs": [{"q": "...", "a": "..."}] } with 4 FAQs; the last FAQ must answer the buyer question.',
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
    if (u.pathname === '/api/status') return send(res, 200, { provider: PROVIDER, mock: !!process.env.HIGHFIVE_MOCK, model: MODEL_NAME });
    if (u.pathname === '/api/rank' && req.method === 'POST') { const b = await body(req); return send(res, 200, summarize(startRank(b))); }
    if (u.pathname.startsWith('/api/rank/')) { const j = jobs.get(u.pathname.split('/').pop()); return j ? send(res, 200, summarize(j)) : send(res, 404, { error: 'no job' }); }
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
  console.log(`  Agents: ${PROVIDER === 'offline' ? 'OFFLINE rule-based stand-ins (add GEMINI_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY to .env for real LLM agents)' : PROVIDER + ' / ' + MODEL_NAME}\n`);
});
