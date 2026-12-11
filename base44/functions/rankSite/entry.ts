// @ts-nocheck
// rankSite: HighFive's Rank / "Found" step on Base44 (issue #15). Port of startRank + summarize in server.js.
// Asks AI with LIVE WEB SEARCH (add_context_from_internet: true — the opposite of the shopper agents)
// ~`total` buyer questions, parses the brands it recommends, and returns the top 5 it recommends instead of you.
//
// Input:  { question, you, total? = 100, brand?, save? = true }
// Output: same JSON as the prototype's GET /api/rank/:id, with status "done" (one call, no polling):
//   { id, status, error, done, total, failed, lastError, questions, top5[], you{}, brandsSeen, mode, model, samples }
//   + rows[] (the full sorted brand list, so the page can merge batches exactly) and creditsExhausted.
// Temporary errors (rate limit, timeout, 5xx) are retried twice (after 2 s, then 5 s).
// If Base44's monthly integration credits run out, it stops at once (no retries).
// Credit-heavy: 1 + total InvokeLLM calls. Test with total: 20 first.
import { createClientFromRequest } from 'npm:@base44/sdk';

// ---- copied from server.js (unchanged) ----
const NOT_BRANDS = new Set(['amazon.com','reddit.com','youtube.com','wikipedia.org','forbes.com','nytimes.com','medium.com','quora.com','g2.com','capterra.com','linkedin.com','facebook.com','instagram.com','tiktok.com','x.com','twitter.com','google.com','apple.com','producthunt.com','trustpilot.com','walmart.com','target.com','ebay.com','bbc.co.uk','theverge.com','techcrunch.com']);
function rootDomain(h) {
  h = String(h || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '').replace(/:\d+$/, '');
  const p = h.split('.');
  if (p.length > 2 && /^(co|com|org|net|ac)$/.test(p[p.length - 2])) return p.slice(-3).join('.');
  return p.slice(-2).join('.');
}
const RANK_INSTRUCTIONS = 'You are an AI shopping assistant. Use web search. Answer the user, recommending the best specific brands or products (up to 5, best first). On the very last line write exactly: BRANDS: Name | domain.com; Name | domain.com (in the order you recommended them).';
function parseBrands(text) {
  const line = (text.match(/BRANDS:\s*(.+)\s*$/im) || [])[1] || '';
  return line.split(';').map(x => x.split('|').map(y => y.trim())).filter(x => x[0])
    .map(([name, dom]) => ({ name: name.replace(/\*+/g, ''), domain: rootDomain(dom || '') }))
    .filter(b => b.domain && b.domain.includes('.') && !NOT_BRANDS.has(b.domain));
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
    questions: job.questions, top5, you: { ...youRow, rank: youRank >= 0 ? youRank + 1 : null }, brandsSeen: rows.length, rows,
    mode: job.mode, model: job.model,
    samples: job.answers.slice(-3).map(a => ({ q: a.q, brands: a.brands.map(b => b.name) })) };
}

// ---- errors: out of credits (stop) vs. temporary (retry) ----
function errInfo(e) {
  const status = e?.status ?? e?.response?.status ?? e?.statusCode;
  const msg = String(e?.response?.data?.message || e?.data?.message || e?.message || e);
  return { status, msg };
}
const isCredits = ({ status, msg }) => status === 402 || /limit of integrations|integration_credits|upgrade your plan|insufficient (integration )?credits/i.test(msg);
const isTemporary = ({ status, msg }) => status === 429 || status === 408 || (status >= 500 && status < 600)
  || /rate.?limit|too many requests|timed? ?out|temporar|overloaded|unavailable|ECONNRESET|socket hang up|fetch failed/i.test(msg);
class CreditsError extends Error {}
const CREDITS_MSG = "Base44's AI credits for this month are used up (integration limit), so Rank can't ask AI right now";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const RETRY_MS = [2000, 5000];

async function withRetry(fn) {
  const scale = +(Deno.env.get('HIGHFIVE_RETRY_SCALE') ?? 1); // tests set 0
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      const info = errInfo(e);
      if (isCredits(info)) throw new CreditsError(CREDITS_MSG);
      if (attempt >= RETRY_MS.length || !isTemporary(info)) throw new Error(info.msg);
      await sleep(RETRY_MS[attempt] * scale);
    }
  }
}

// ---- Base44 versions of genQuestions / searchAnswer ----
async function genQuestions(core, question, n) {
  if (n <= 1) return [question];
  try {
    let out = await withRetry(() => core.InvokeLLM({
      prompt: 'You write realistic questions shoppers type into AI assistants. Return JSON {"questions": [...]}.\n\n'
        + `Write ${n - 1} different ways real customers would ask an AI for a recommendation in the same category as: "${question}". Vary need, budget and wording. Do not name any brand.`,
      response_json_schema: { type: 'object', properties: { questions: { type: 'array', items: { type: 'string' } } }, required: ['questions'] },
      add_context_from_internet: false,
    }));
    if (typeof out === 'string') out = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    return [question, ...(out.questions || []).filter(q => typeof q === 'string' && q.trim()).slice(0, n - 1)];
  } catch (e) { if (e instanceof CreditsError) throw e; return [question]; }
}

// InvokeLLM with web search returns text, not citation objects, so "cites" = the URLs written in the answer.
async function searchAnswer(core, q) {
  let text = await withRetry(() => core.InvokeLLM({ prompt: RANK_INSTRUCTIONS + '\n\nUser: ' + q, add_context_from_internet: true }));
  if (typeof text !== 'string') text = JSON.stringify(text);
  const cites = [...text.matchAll(/https?:\/\/[^\s)\]>"'<,]+/g)].map(m => m[0]);
  return { text, cites };
}

const PER_Q = 5, WORKERS = 5, DEADLINE_MS = 250000; // Base44 functions stop at 5 minutes

async function rank(core, { question, you, total = 100 }) {
  const t0 = Date.now();
  const job = { id: null, question, youDomain: rootDomain(you), total, done: 0, failed: 0, answers: [], questions: [], status: 'running',
    mode: 'base44', model: 'Base44 InvokeLLM + web search' };
  const nq = Math.max(1, Math.round(total / PER_Q));
  try { job.questions = await genQuestions(core, question, nq); }
  catch (e) {
    job.questions = [question]; job.total = PER_Q; job.done = PER_Q; job.failed = PER_Q;
    job.status = 'error'; job.error = job.lastError = e.message; job.creditsExhausted = true; job.ms = Date.now() - t0;
    return job;
  }
  job.total = job.questions.length * PER_Q;
  const tasks = job.questions.flatMap(q => Array.from({ length: PER_Q }, () => q));
  let i = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (i < tasks.length) {
      const q = tasks[i++];
      if (job.creditsExhausted) { job.failed++; job.done++; continue; }
      if (Date.now() - t0 > DEADLINE_MS) { job.failed++; job.done++; job.lastError = 'Skipped: Base44 5-minute limit'; continue; }
      try {
        const a = await searchAnswer(core, q);
        job.answers.push({ q, brands: parseBrands(a.text), cites: a.cites.map(rootDomain) });
      } catch (e) {
        job.failed++;
        if (e instanceof CreditsError) { job.creditsExhausted = true; job.lastError = e.message; }
        else if (!job.creditsExhausted) job.lastError = String(e?.message || e).slice(0, 160);
      }
      job.done++;
    }
  }));
  job.status = 'done';
  if (!job.answers.length) { job.status = 'error'; job.error = job.creditsExhausted ? job.lastError : 'Rank failed: no AI answers came back' + (job.lastError ? ` (${job.lastError})` : ''); }
  job.ms = Date.now() - t0;
  return job;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const input = await req.json().catch(() => ({}));
    if (!input.question || !input.you) return Response.json({ status: 'error', error: 'question and you are required' }, { status: 400 });
    const total = Math.max(5, Math.min(100, +input.total || 100));
    const job = await rank(base44.asServiceRole.integrations.Core, { question: input.question, you: input.you, total });
    let out = summarize(job);

    if (input.save !== false) {
      try {
        const rec = await base44.asServiceRole.entities.RankRun.create({
          brand: input.brand || undefined, question: input.question, site: input.you, youDomain: job.youDomain,
          total: out.total, done: out.done, failed: out.failed, top5: out.top5, you: out.you,
          questions: out.questions, brandsSeen: out.brandsSeen, status: out.status, error: out.error || undefined,
          lastError: out.lastError || undefined, model: out.model, ms: job.ms,
        });
        out = { ...out, id: rec?.id ?? null };
      } catch (e) { out = { ...out, saveError: String(e?.message || e) }; }
    }
    return Response.json({ ...out, ms: job.ms, ...(job.creditsExhausted ? { creditsExhausted: true } : {}) });
  } catch (e) {
    return Response.json({ status: 'error', error: String(e?.message || e) }, { status: 500 });
  }
});
