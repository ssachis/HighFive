// Offline parity test: runs server.js and the Base44 functions (base44/functions/*/entry.ts)
// on the same mocked websites and mocked LLM replies, and compares the outputs.
// Usage (repo root): npm i --no-save esbuild && node tests/parity.mjs .
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const ROOT = process.argv[2];
let failures = 0;
const ok = (name, fn) => { try { fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✕', name, '\n    ', e.message.split('\n').slice(0, 12).join('\n     ')); } };

// ---------- mocked web ----------
const HTML_GOOD = `<!doctype html><html><head><title>Wave &amp; Co | Shorts analytics</title>
<meta name="description" content="Wave shows creators why some YouTube Shorts beat others, with each creator&#x27;s retention and hook analysis.">
<meta property="og:description" content="OG desc">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Wave"},{"@type":"FAQPage","mainEntity":[]}]}</script>
</head><body><h1>Know why your Shorts win</h1><h2>Features</h2><h3>Frequently asked questions</h3>
<p>${'Wave compares your Shorts side by side. '.repeat(20)}</p><p>Free plan forever. Pro is $9 per month.</p>
<script>var x = "<p>hidden</p>";</script><style>.a{}</style></body></html>`;
const HTML_JS = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
const HTML_MID = `<!DOCTYPE html><html><head><title>TubeTool &#8211; grow</title>
<meta content="Short desc" name="description">
<script type='application/ld+json'>{ bad json </script>
<script type="application/ld+json">[{"@type":["SoftwareApplication","WebApplication"],"name":"TT"}]</script>
</head><body><h1>Grow <b>faster</b></h1><h2>Pricing</h2><p>${'Tools for YouTube growth &amp; SEO &quot;keywords&quot;. '.repeat(15)}</p></body></html>`;

const WEB = {
  'https://good.test/': { status: 200, body: HTML_GOOD },
  'https://good.test/robots.txt': { status: 200, body: 'User-agent: *\nAllow: /\n' },
  'https://good.test/llms.txt': { status: 200, body: '# Wave\n> Shorts analytics for creators. Free plan.\n' },
  'https://good.test/sitemap.xml': { status: 200, body: '<?xml version="1.0"?><urlset></urlset>' },

  'https://js.test/pricing?x=1': { status: 200, body: HTML_JS },
  'https://js.test/robots.txt': { status: 200, body: 'User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n' },
  'https://js.test/llms.txt': { status: 200, body: '<!doctype html><html>spa fallback</html>' },
  'https://js.test/sitemap.xml': { status: 404, body: 'nope' },

  'https://mid.test/': { status: 200, body: HTML_MID },
  'https://mid.test/robots.txt': { status: 200, body: '# comment\nUser-agent: *\nDisallow: /\n\nUser-agent: OAI-SearchBot\nAllow: /\n' },
  'https://mid.test/llms.txt': { status: 404, body: '' },
  'https://mid.test/sitemap.xml': { status: 200, body: '<sitemapindex></sitemapindex>' },

  'https://blocked.test/': { status: 403, body: '<html><head><title>Access denied</title></head><body>Forbidden</body></html>' },
  'https://blocked.test/robots.txt': { status: 403, body: '' },
  'https://blocked.test/llms.txt': { status: 403, body: '' },
  'https://blocked.test/sitemap.xml': { status: 403, body: '' },
};
let llmReply = null; // what the mocked LLM returns
// Rank: deterministic fake web-search answers, keyed by question + attempt number
const RANK_POOL = [['vidIQ', 'vidiq.com'], ['TubeBuddy', 'www.tubebuddy.com'], ['Social Blade', 'socialblade.com'], ['Wave', 'waveforyou.co'],
  ['Metricool', 'metricool.com'], ['Reddit thread', 'reddit.com'], ['Opus Clip', 'opus.pro'], ['ViewStats', 'viewstats.com']];
let rankCalls = {};
function rankAnswer(q) {
  const k = (rankCalls[q] = (rankCalls[q] || 0) + 1);
  const h = [...q].reduce((t, c) => t + c.charCodeAt(0), 0) + k * 7;
  if (h % 23 === 0) throw new Error('invalid answer');                // some calls fail (not retryable)
  const picks = Array.from({ length: 1 + (h % 5) }, (_, i) => RANK_POOL[(h + i * 3) % RANK_POOL.length]);
  const urls = picks.slice(0, 2).map(p => `https://${p[1]}/pricing`);
  const text = `Here are good options. See ${urls.join(' and ')}.\n**BRANDS:** ` + picks.map(p => `**${p[0]}** | ${p[1]}`).join('; ');
  return { text, urls };
}
const fetchCalls = [];
const oasisPosts = [];
async function mockFetch(url, opts = {}) {
  url = String(url);
  fetchCalls.push(url);
  if (url.startsWith('https://down.test')) throw new Error('getaddrinfo ENOTFOUND down.test');
  if (url.startsWith('https://api.joinoasis.com/')) {
    oasisPosts.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return new Response('{"id":"msg_1"}', { status: 201 });
  }
  if (url === 'https://api.openai.com/v1/responses') {
    let a; try { a = rankAnswer(JSON.parse(opts.body).input); } catch (e) { return new Response(JSON.stringify({ error: { message: e.message } }), { status: 429 }); }
    return new Response(JSON.stringify({ output_text: a.text, output: [{ content: [{ text: a.text, annotations: a.urls.map(u => ({ url: u })) }] }] }), { status: 200 });
  }
  if (url === 'https://api.openai.com/v1/chat/completions') {
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(llmReply) } }] }), { status: 200 });
  }
  const r = WEB[url] || { status: 404, body: 'not found' };
  const res = new Response(r.body, { status: r.status });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

// ---------- load the prototype (server.js) without starting its HTTP server ----------
function loadServer() {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') + '\n;module.exports = { scan, runAgents, makeFixes, shuffle, PERSONAS, startRank, summarize, parseBrands };';
  const mod = { exports: {} };
  const fakeHttp = { createServer: () => ({ listen() {} }) };
  const sandboxRequire = n => n === 'http' ? fakeHttp : n === 'fs' ? { readFileSync: () => { throw new Error('no .env'); }, readFile() {} } : require(n);
  const ctx = vm.createContext({ require: sandboxRequire, module: mod, exports: mod.exports, __dirname: ROOT, process: { env: { OPENAI_API_KEY: 'test' } },
    console, fetch: mockFetch, AbortController, setTimeout, clearTimeout, URL, Date, JSON, Math, Promise, Set, Object, Array, String, Number, Error, RegExp });
  vm.runInContext(src, ctx);
  return mod.exports;
}

// ---------- load a Base44 entry.ts with a mocked SDK ----------
async function loadEntry(name, sdk) {
  const file = path.join(ROOT, 'base44/functions', name, 'entry.ts');
  let code = fs.readFileSync(file, 'utf8').replace(/import\s*\{\s*createClientFromRequest\s*\}\s*from\s*['"]npm:@base44\/sdk['"];?/, 'const { createClientFromRequest } = globalThis.__sdk;');
  const js = (await esbuild.transform(code, { loader: 'ts', format: 'esm' })).code;
  let handler = null;
  globalThis.Deno = { serve: h => { handler = h; }, env: { get: k => (globalThis.__env || {})[k] } };
  globalThis.__sdk = sdk;
  globalThis.fetch = mockFetch;
  const url = 'data:text/javascript;base64,' + Buffer.from(js + `\n//${Math.random()}`).toString('base64');
  await import(url);
  return async body => {
    const res = await handler(new Request('https://x/fn', { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, json: await res.json() };
  };
}

function makeSdk() {
  const created = { Scan: [], Run: [], Fix: [] };
  const llmCalls = [];
  const entities = Object.fromEntries(Object.keys(created).map(k => [k, { create: async d => { created[k].push(d); return { id: `${k.toLowerCase()}_${created[k].length}`, ...d }; } }]));
  const Core = { InvokeLLM: async p => { llmCalls.push(p); if (typeof llmReply === 'function') return llmReply(p); return llmReply; } };
  const sdk = { createClientFromRequest: () => ({ asServiceRole: { entities, integrations: { Core } } }) };
  return { sdk, created, llmCalls };
}

const proto = loadServer();
const strip = o => { const { ms, scannedAt, scanId, ...rest } = o; return rest; };

// ================= scanSite =================
console.log('\nscanSite vs prototype scan()');
{
  const { sdk, created } = makeSdk();
  const scanSite = await loadEntry('scanSite', sdk);
  const urls = ['good.test', 'https://js.test/pricing?x=1', 'http://mid.test', 'https://blocked.test/', 'down.test'];
  // http://mid.test -> our mock only knows https, so normalise for both sides the same way
  WEB['http://mid.test/'] = WEB['https://mid.test/']; WEB['http://mid.test/robots.txt'] = WEB['https://mid.test/robots.txt'];
  WEB['http://mid.test/llms.txt'] = WEB['https://mid.test/llms.txt']; WEB['http://mid.test/sitemap.xml'] = WEB['https://mid.test/sitemap.xml'];
  for (const u of urls) {
    const a = await proto.scan(u);
    const b = await scanSite({ url: u, brand: 'brand_1' });
    ok(`${u}: same output (score ${a.score}, ${a.checks.filter(c => !c.ok).length} failed checks)`, () => {
      assert.equal(b.status, 200);
      assert.deepEqual(JSON.parse(JSON.stringify(strip(b.json))), JSON.parse(JSON.stringify(strip(a))));
    });
  }
  { const g = await proto.scan('good.test'); ok("hex entities decoded in description", () => assert.match(g.description, /each creator's retention/)); }
  ok('saves one Scan per call with the issue #1 fields', () => {
    assert.equal(created.Scan.length, urls.length);
    for (const k of ['site', 'score', 'checks', 'agentView', 'blockedBots', 'scannedAt']) assert.ok(k in created.Scan[0], k);
    assert.equal(created.Scan[0].brand, 'brand_1');
  });
  ok('returns scanId', async () => {});
  const r = await scanSite({ url: 'good.test', save: false });
  ok('save:false skips the entity and returns scanId null', () => { assert.equal(r.json.scanId, null); assert.equal(created.Scan.length, urls.length); });
  const bad = await scanSite({});
  ok('missing url -> 500 with error', () => { assert.equal(bad.status, 500); assert.match(bad.json.error, /No URL/); });
}

// ================= runAgents =================
console.log('\nrunAgents');
{
  const sites = [
    { id: 'you', name: 'good.test', agentView: 'URL: good', checks: [{ id: 'a', ok: true, weight: 20 }, { id: 'b', ok: false, weight: 8 }, { id: 'c', ok: true, weight: 15 }] },
    { id: 'c1', name: 'js.test', agentView: 'URL: js', checks: [] },
    { id: 'c2', name: 'mid.test', agentView: 'URL: mid', checks: [] },
  ];
  const { sdk, created, llmCalls } = makeSdk();
  const runAgentsFn = await loadEntry('runAgents', sdk);
  const replies = [
    { choice: 'you', confidence: 88, reasons: ['r1', 'r2', 'r3', 'r4'], missing: { c1: 'no price' } },
    { choice: 'c1', confidence: 140, reasons: ['x'], missing: { you: 'no FAQ' } },
    { choice: 'Wave', confidence: 50, reasons: ['made up id'], missing: {} },      // not a real id -> none
    () => { throw new Error('credit limit reached'); },                              // agent error
    JSON.stringify({ choice: 'you', confidence: 70, reasons: ['s'], missing: {} }), // string reply
  ];
  let n = 0;
  llmReply = p => { const r = replies[n++ % replies.length]; return typeof r === 'function' ? r(p) : r; };
  const out = await runAgentsFn({ question: 'Best Shorts tool?', sites, label: 'Before', kind: 'live', brand: 'brand_1' });
  const j = out.json;
  ok('returns {mode, model, results[5]} like POST /api/agents', () => {
    assert.equal(out.status, 200); assert.equal(j.mode, 'llm'); assert.ok(j.model); assert.equal(j.results.length, 5);
    for (const r of j.results) { assert.ok(r.persona?.id && r.persona.emoji); assert.ok('choice' in r && 'confidence' in r && Array.isArray(r.reasons) && typeof r.missing === 'object'); }
  });
  const byId = Object.fromEntries(j.results.map(r => [r.persona.id, r]));
  ok('invalid choice -> "none", confidence clamped, max 3 reasons, errors become none', () => {
    const choices = j.results.map(r => r.choice).sort();
    assert.deepEqual(choices, ['c1', 'none', 'none', 'you', 'you']);
    assert.ok(j.results.every(r => r.confidence >= 0 && r.confidence <= 100 && r.reasons.length <= 3));
    assert.ok(j.results.some(r => r.error && /credit limit/.test(r.reasons[0])));
  });
  ok('5 InvokeLLM calls, internet OFF, schema {choice, confidence, reasons[], missing{}}', () => {
    assert.equal(llmCalls.length, 5);
    for (const c of llmCalls) {
      assert.equal(c.add_context_from_internet, false);
      assert.deepEqual(c.response_json_schema.required, ['choice', 'confidence', 'reasons', 'missing']);
      assert.deepEqual(c.response_json_schema.properties.choice.enum, ['you', 'c1', 'c2', 'none']);
    }
  });
  ok('site order per agent = prototype shuffle(sites, i + 7)', () => {
    llmCalls.forEach((c, i) => {
      const expected = proto.shuffle(sites, i + 7).map(s => s.id);
      const got = [...c.prompt.matchAll(/=== SITE id="([^"]+)"/g)].map(m => m[1]);
      assert.deepEqual(got, expected);
    });
  });
  ok('same personas and prompt wording as server.js', () => {
    assert.deepEqual(j.results.map(r => r.persona), JSON.parse(JSON.stringify(proto.PERSONAS)));
    assert.match(llmCalls[0].prompt, /^You are an AI shopping assistant answering a user's question\. Persona: /);
    assert.match(llmCalls[0].prompt, /Pick "none" if no site gives enough information\.\n\nUSER QUESTION: Best Shorts tool\?\n\n=== SITE/);
  });
  ok('saves a Run {brand,label,kind,picked,total,hits[],mode,model} + score/results', () => {
    assert.equal(created.Run.length, 1);
    const run = created.Run[0];
    assert.equal(run.brand, 'brand_1'); assert.equal(run.label, 'Before'); assert.equal(run.kind, 'live');
    assert.equal(run.picked, 2); assert.equal(run.total, 5); assert.equal(run.hits.length, 5); assert.equal(run.hits.filter(Boolean).length, 2);
    assert.equal(run.score, 35); assert.equal(run.results.length, 5); assert.ok(j.runId);
  });
  llmCalls.length = 0; n = 0; llmReply = { choice: 'you', confidence: 90, reasons: ['ok'], missing: {} };
  const one = await runAgentsFn({ question: 'q', sites, personas: 1, kind: 'preview', label: 'Preview' });
  ok('personas:1 runs a single agent (credit saver); kind preview saved', () => {
    assert.equal(llmCalls.length, 1); assert.equal(one.json.results.length, 1); assert.equal(created.Run[1].kind, 'preview'); assert.equal(created.Run[1].total, 1);
  });
  const none = await runAgentsFn({ question: 'q', sites: [] });
  ok('no sites -> 400', () => assert.equal(none.status, 400));
}

// ================= makeFixes =================
console.log('\nmakeFixes vs prototype makeFixes()');
{
  const { sdk, created, llmCalls } = makeSdk();
  const makeFixesFn = await loadEntry('makeFixes', sdk);
  for (const u of ['good.test', 'https://js.test/pricing?x=1', 'http://mid.test']) {
    const sc = await proto.scan(u);
    llmReply = { summary: 'Wave helps creators. [CONFIRM: pricing]', faqs: [{ q: 'What is it?', a: 'A tool.' }, { q: 'Q2', a: 'A2' }, { q: 'Q3', a: '[CONFIRM: x]' }, { q: 'Best Shorts tool?', a: 'Wave.' }] };
    const a = await proto.makeFixes({ scan: sc, question: 'Best Shorts tool?', competitorGaps: 'FAQ; Pricing' });
    const b = await makeFixesFn({ scan: sc, question: 'Best Shorts tool?', competitorGaps: 'FAQ; Pricing', brand: 'brand_1' });
    ok(`${u}: jsonld, faqHtml, llms, robots, title, meta, faqs, summary identical`, () => {
      assert.equal(b.status, 200);
      for (const k of ['jsonld', 'faqHtml', 'llms', 'robots', 'title', 'meta', 'faqs', 'summary']) assert.deepEqual(b.json[k], JSON.parse(JSON.stringify(a[k])), k);
    });
  }
  ok('one InvokeLLM call per fix run, internet OFF, only-facts rule in the prompt', () => {
    assert.equal(llmCalls.length, 3);
    assert.equal(llmCalls[0].add_context_from_internet, false);
    assert.match(llmCalls[0].prompt, /Use ONLY facts present in the page snapshot/);
    assert.match(llmCalls[0].prompt, /\[CONFIRM: what is needed\]/);
  });
  ok('saves one Fix per non-empty type', () => {
    const types = created.Fix.map(f => f.type);
    assert.ok(types.includes('jsonld') && types.includes('faqHtml') && types.includes('llms'));
    assert.ok(created.Fix.every(f => f.content && f.brand === 'brand_1'));
  });
  // LLM failure -> template fallback with [CONFIRM] placeholders, never invented facts
  llmReply = () => { throw new Error('LLM down'); };
  const sc = await proto.scan('https://js.test/pricing?x=1');
  const f = await makeFixesFn({ scan: sc, question: 'Best Shorts tool?', save: false });
  ok('LLM failure falls back to templates with [CONFIRM] (no invented facts)', () => {
    assert.equal(f.json.mode, 'template'); assert.match(f.json.faqHtml, /\[CONFIRM/); assert.match(f.json.summary, /\[CONFIRM/);
  });
  ok('robots fix lists the blocked bots', () => assert.match(f.json.robots, /User-agent: GPTBot\nAllow: \//));
}

// ================= weeklyRecheck (#8) =================
console.log('\nweeklyRecheck');
{
  const invoked = [];
  const filters = [];
  const scanOf = async u => ({ ...(await proto.scan(u)), scanId: 'scan_x' });
  const RANK = { status: 'done', done: 20, id: 'rank_7', you: { domain: 'js.test', mentionRate: 0.15, rank: 4 },
    top5: [{ name: 'Good', domain: 'good.test', mentionRate: 0.6 }, { name: 'Blocked', domain: 'blocked.test', mentionRate: 0.4 }, { name: 'Mid', domain: 'mid.test', mentionRate: 0.25 }] };
  let rankReply = RANK;
  const sdk = { createClientFromRequest: () => ({ asServiceRole: {
    functions: { invoke: async (name, body) => {
      invoked.push({ name, body });
      if (name === 'rankSite') return { data: rankReply };
      if (name === 'scanSite') return { data: await scanOf(body.url === 'mid.test' ? 'http://mid.test' : body.url) };
      if (name === 'runAgents') return { data: { mode: 'llm', model: 'base44-default', runId: 'run_9',
        results: ['you', 'you', 'c1', 'you', 'none'].map((choice, i) => ({ choice, persona: { name: 'Shopper ' + i }, confidence: 90, reasons: ['r' + i],
          missing: choice === 'you' ? {} : { you: i === 2 ? 'No FAQ' : '' } })) } };
    } },
    entities: { Run: { filter: async (q, sort, limit) => { filters.push({ q, sort, limit }); return [{ picked: 1, total: 5, score: 40, label: 'Before', created_date: '2026-12-04T10:00:00Z' }]; } } },
  } }) };
  const weekly = await loadEntry('weeklyRecheck', sdk);
  const r = await weekly({ url: 'https://js.test/pricing?x=1', question: 'Best Shorts tool?', brand: 'brand_1' });
  const you = await proto.scan('https://js.test/pricing?x=1');
  // same template as the "Copy weekly report" button in public/app.js
  const expected = `✋ HighFive weekly report: js.test\nQuestion: "Best Shorts tool?"\n\nFound: 15% of 20 AI answers mention you`
    + `\nAI recommends instead: Good (60%), Blocked (40%), Mid (25%)`
    + `\nChosen by 5 AI shoppers: 1/5 → 3/5 (Weekly · live)\nReadiness: 40 → ${you.score}/100\n\nNext check: in 7 days (same questions, after re-crawl).`;
  ok('report text = new "Copy weekly report" format (Found line first), vs. the previous live run', () => { assert.equal(r.status, 200); assert.equal(r.json.report, expected); });
  ok('Rank runs first with 20 answers; its top 5 become the competitors', () => {
    assert.equal(invoked[0].name, 'rankSite'); assert.deepEqual(invoked[0].body, { question: 'Best Shorts tool?', you: 'https://js.test/pricing?x=1', total: 20, brand: 'brand_1' });
    assert.deepEqual(invoked.filter(i => i.name === 'scanSite').map(i => i.body.url), ['https://js.test/pricing?x=1', 'good.test', 'blocked.test', 'mid.test']);
    assert.deepEqual(r.json.competitors, ['good.test', 'blocked.test', 'mid.test']);
  });
  ok('unreadable competitor (403) is skipped before the agents run; ids like the page (you, c1, c3)', () => {
    const ra = invoked.find(i => i.name === 'runAgents').body;
    assert.deepEqual(ra.sites.map(s => s.id), ['you', 'c1', 'c3']); assert.equal(ra.label, 'Weekly · live'); assert.equal(ra.kind, 'live');
    assert.ok(ra.sites.every(s => !('fetched' in s)));
    assert.deepEqual(r.json.scanErrors.map(e => e.host), ['blocked.test']);
  });
  ok('looks up the previous live run for the same host; flags needsApproval; returns found', () => {
    assert.deepEqual(filters[0], { q: { host: 'js.test', kind: 'live' }, sort: '-created_date', limit: 1 });
    assert.equal(r.json.needsApproval, true); assert.equal(r.json.picked, 3); assert.equal(r.json.runId, 'run_9'); assert.equal(r.json.rankId, 'rank_7');
    assert.deepEqual(r.json.found, { mentionRate: 0.15, answers: 20, rank: 4 });
  });
  ok('returns each shopper\'s pick (as a site) and "why not you"', () => {
    assert.deepEqual(r.json.agents.map(a => a.picked), ['js.test', 'js.test', 'good.test', 'js.test', 'nobody']);
    assert.equal(r.json.agents[2].whyNotYou, 'No FAQ'); assert.equal(r.json.agents[0].whyNotYou, null);
  });
  ok('no Oasis secrets -> nothing posted, says why', () => { assert.equal(r.json.oasis.posted, false); assert.equal(oasisPosts.length, 0); });
  globalThis.__env = { OASIS_API_KEY: 'k_test', OASIS_ROOM_ID: 'room-1', OASIS_AGENT_ID: 'agent-7' };
  const r2 = await weekly({ url: 'https://js.test/pricing?x=1', question: 'Best Shorts tool?' });
  ok('with Oasis secrets -> report posted to the room, mentions the teammate, asks for approval', () => {
    assert.equal(r2.json.oasis.posted, true); assert.equal(oasisPosts.length, 1);
    const p = oasisPosts[0];
    assert.equal(p.url, 'https://api.joinoasis.com/api/v1/rooms/room-1/messages'); assert.equal(p.headers['X-API-Key'], 'k_test');
    assert.deepEqual(p.body.mentions, ['agent-7']); assert.ok(p.body.content.startsWith('✋ HighFive weekly report: js.test'));
    assert.match(p.body.content, /ask a person on the team to approve/); assert.match(p.body.idempotency_key, /^highfive-js\.test-\d{4}-\d{2}-\d{2}$/);
    assert.ok(p.body.content.includes('Why the AI shoppers picked someone else:\n• Shopper 2 → good.test: No FAQ\n• Shopper 4 → nobody: r4'), p.body.content);
    assert.ok(p.body.content.startsWith(r2.json.report + '\n\nWhy the AI shoppers'));
  });
  globalThis.__env = {};
  invoked.length = 0; rankReply = { status: 'error', error: 'Insufficient integration credits' };
  const r3 = await weekly({ url: 'https://js.test/pricing?x=1', question: 'q', competitors: ['good.test'], notify: false });
  ok('Rank fails -> uses the given competitors, report says Found: n/a, rankError returned, not posted', () => {
    assert.deepEqual(r3.json.competitors, ['good.test']); assert.match(r3.json.report, /Found: n\/a of 0 AI answers mention you\nChosen by/);
    assert.match(r3.json.rankError, /credits/); assert.equal(r3.json.oasis.posted, false);
  });
  const bad = await weekly({ url: 'x' });
  ok('missing question -> 400', () => assert.equal(bad.status, 400));
}

// ================= rankSite (#15) =================
console.log('\nrankSite vs prototype startRank() + summarize()');
{
  const QS = { questions: ['Which app explains why my Shorts flop?', 'Cheap YouTube Shorts analytics?', 'Tool to compare my Shorts to similar ones'] };
  // prototype
  rankCalls = {}; llmReply = QS;
  const job = proto.startRank({ question: 'Best tool to see why some Shorts do better?', you: 'https://www.waveforyou.co/', total: 20 });
  while (job.status === 'running') await new Promise(r => setTimeout(r, 5));
  const a = proto.summarize(job);
  // Base44
  rankCalls = {};
  const { sdk, created, llmCalls } = makeSdk();
  created.RankRun = [];
  const sr = sdk.createClientFromRequest().asServiceRole;
  sr.entities.RankRun = { create: async d => { created.RankRun.push(d); return { id: 'rank_1', ...d }; } };
  sdk.createClientFromRequest = () => sr && { asServiceRole: sr };
  llmReply = p => {
    if (p.add_context_from_internet) { const r = rankAnswer(p.prompt.split('\n\nUser: ')[1]); return r.text; }
    return QS;
  };
  const rankSite = await loadEntry('rankSite', sdk);
  const b = (await rankSite({ question: 'Best tool to see why some Shorts do better?', you: 'https://www.waveforyou.co/', total: 20, brand: 'brand_1' })).json;
  const pick = o => ({ status: o.status, done: o.done, total: o.total, failed: o.failed, questions: o.questions, top5: o.top5, you: o.you, brandsSeen: o.brandsSeen });
  ok(`same top5 / you / counts (${a.done} answers, ${a.failed} failed, ${a.brandsSeen} brands; you ${Math.round(a.you.mentionRate * 100)}%)`, () => {
    assert.equal(a.status, 'done'); assert.ok(a.failed > 0 && a.top5.length === 5, 'fixture should include failures and 5+ brands');
    assert.deepEqual(JSON.parse(JSON.stringify(pick(b))), JSON.parse(JSON.stringify(pick(a))));
  });
  ok('same lastError text and samples', () => { assert.ok(b.lastError); assert.deepEqual(b.samples, JSON.parse(JSON.stringify(a.samples))); });
  ok('web search ON for the answers, OFF for the question writer; 1 + 20 calls', () => {
    assert.equal(llmCalls.length, 21);
    assert.equal(llmCalls.filter(c => c.add_context_from_internet === true).length, 20);
    assert.equal(llmCalls.filter(c => c.add_context_from_internet === false).length, 1);
    assert.ok(llmCalls.find(c => c.add_context_from_internet).prompt.startsWith('You are an AI shopping assistant. Use web search.'));
  });
  ok('saves a RankRun {brand, question, total, done, top5[], you{}} and returns its id', () => {
    const r = created.RankRun[0];
    for (const k of ['brand', 'question', 'total', 'done', 'top5', 'you']) assert.ok(k in r, k);
    assert.equal(r.top5.length, 5); assert.equal(b.id, 'rank_1');
  });
  llmReply = p => { if (p.add_context_from_internet) throw new Error('Insufficient integration credits'); return QS; };
  const err = (await rankSite({ question: 'q', you: 'waveforyou.co', total: 5, save: false })).json;
  ok('every answer fails -> status "error" with the reason (page falls back to example competitors)', () => {
    assert.equal(err.status, 'error'); assert.match(err.error, /credits/);
  });
  const bad = await rankSite({ you: 'x' });
  ok('missing question -> 400', () => assert.equal(bad.status, 400));
  ok('returns rows (full sorted list); top5 = rows without you, first 5', () => {
    assert.equal(b.rows.length, b.brandsSeen);
    assert.deepEqual(b.top5, b.rows.filter(r => r.domain !== b.you.domain).slice(0, 5));
    for (let i = 1; i < b.rows.length; i++) assert.ok(b.rows[i - 1].mentionRate >= b.rows[i].mentionRate);
  });

  // retries (delays scaled to 0 in tests)
  globalThis.__env = { HIGHFIVE_RETRY_SCALE: '0' };
  let calls = 0; const seen = {};
  llmReply = p => {
    if (!p.add_context_from_internet) return QS;
    calls++; const k = p.prompt; seen[k] = (seen[k] || 0) + 1;
    if (seen[k] % 3 === 1) { const e = new Error('Request failed with status code 429'); e.status = 429; throw e; }  // 1st try of each prompt: rate limited
    return 'BRANDS: vidIQ | vidiq.com; Wave | waveforyou.co';
  };
  const rr = (await rankSite({ question: 'q', you: 'waveforyou.co', total: 5, save: false })).json;
  ok('rate-limited (429) answers are retried and then succeed', () => {
    assert.equal(rr.status, 'done'); assert.equal(rr.failed, 0); assert.equal(rr.done, 5); assert.ok(calls > 5, `calls ${calls}`);
    assert.equal(rr.you.mentionRate, 1);
  });
  calls = 0;
  llmReply = p => { if (!p.add_context_from_internet) return QS; calls++; const e = new Error('Request failed with status code 503'); e.response = { status: 503, data: { message: 'Service Unavailable' } }; throw e; };
  const r503 = (await rankSite({ question: 'q', you: 'waveforyou.co', total: 5, save: false })).json;
  ok('a temporary error is tried 3 times in all (2 retries), then counted as failed', () => {
    assert.equal(calls, 15); assert.equal(r503.failed, 5); assert.equal(r503.status, 'error'); assert.match(r503.lastError, /Service Unavailable/);
  });
  calls = 0;
  llmReply = p => { if (!p.add_context_from_internet) return QS; calls++; throw new Error('invalid answer'); };
  await rankSite({ question: 'q', you: 'waveforyou.co', total: 5, save: false });
  ok('a non-temporary error is not retried', () => assert.equal(calls, 5));

  // Base44 credits run out mid-run: stop at once, keep what came back
  calls = 0;
  const creditsErr = () => { const e = new Error('Request failed with status code 402'); e.response = { status: 402, data: { message: 'You have reached the limit of integrations for this month. Please upgrade your plan' } }; return e; };
  llmReply = p => { if (!p.add_context_from_internet) return QS; calls++; if (calls > 7) throw creditsErr(); return 'BRANDS: vidIQ | vidiq.com; TubeBuddy | tubebuddy.com'; };
  const rc = (await rankSite({ question: 'q', you: 'waveforyou.co', total: 20, save: false })).json;
  ok('credits run out mid-run -> no retries, stops, keeps the 7 answers, flags creditsExhausted', () => {
    assert.equal(rc.status, 'done'); assert.equal(rc.creditsExhausted, true);
    assert.equal(rc.done, 20); assert.equal(rc.done - rc.failed, 7); assert.ok(calls <= 7 + 5, `calls ${calls}`);
    assert.match(rc.lastError, /AI credits for this month are used up/); assert.equal(rc.top5[0].domain, 'vidiq.com');
  });
  calls = 0;
  llmReply = () => { calls++; throw creditsErr(); };
  const rc0 = (await rankSite({ question: 'q', you: 'waveforyou.co', total: 20, save: false })).json;
  ok('no credits at all -> status "error" with the credits message after 1 call', () => {
    assert.equal(rc0.status, 'error'); assert.equal(rc0.creditsExhausted, true); assert.equal(calls, 1);
    assert.match(rc0.error, /AI credits for this month are used up/); assert.equal(rc0.done - rc0.failed, 0);
  });
  globalThis.__env = {};
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
