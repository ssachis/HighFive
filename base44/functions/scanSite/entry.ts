// @ts-nocheck
// scanSite(url): Base44 port of scan() in server.js (issue #2).
// Input:  { url, brand?, save? = true }
// Output: exactly what GET /api/scan returns in the prototype, plus `scanId`.
// fetchText, normUrl, parseHtml, robotsAllows, isHtml and scan are copied from
// server.js unchanged, so scores and checks agree with the prototype.
import { createClientFromRequest } from 'npm:@base44/sdk';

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

// ---------- Base44 handler ----------
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const input = await req.json().catch(() => ({}));
    const result = await scan(input.url);

    let scanId = null, saveError = null;
    if (input.save !== false) {
      try {
        const rec = await base44.asServiceRole.entities.Scan.create({
          site: result.url, score: result.score, checks: result.checks, agentView: result.agentView,
          blockedBots: result.blockedBots, scannedAt: result.scannedAt,
          brand: input.brand || undefined, host: result.host, fetched: result.fetched, status: result.status,
          error: result.error || undefined, ms: result.ms, title: result.title, description: result.description,
          h1: result.h1, types: result.types,
        });
        scanId = rec?.id ?? null;
      } catch (e) { saveError = String(e?.message || e); }
    }
    return Response.json({ ...result, scanId, ...(saveError ? { saveError } : {}) });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
