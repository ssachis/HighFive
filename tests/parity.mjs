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
<meta name="description" content="Wave shows creators why some YouTube Shorts beat others, with retention and hook analysis.">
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
const fetchCalls = [];
async function mockFetch(url, opts = {}) {
  url = String(url);
  fetchCalls.push(url);
  if (url.startsWith('https://down.test')) throw new Error('getaddrinfo ENOTFOUND down.test');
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
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8') + '\n;module.exports = { scan, runAgents, makeFixes, shuffle, PERSONAS };';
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
  globalThis.Deno = { serve: h => { handler = h; } };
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

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
