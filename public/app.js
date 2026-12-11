// HighFive front end. Plain JS, no build step.
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = x => Math.round((x || 0) * 100) + '%';

const FALLBACK = { // used only when Rank can't run (no API key)
  'waveforyou.co': ['vidiq.com', 'tubebuddy.com', 'socialblade.com', 'metricool.com', 'opus.pro'],
  'joinoasis.com': ['lindy.ai', 'zapier.com', 'dust.tt', 'relay.app', 'motion.so'],
};
const S = { you: null, sites: [], question: '', n: 100, rank: null, fixes: null, fixTab: 'jsonld', runs: [], status: {} };

function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600); }
// ---------- backend: prototype server or Base44 (adapter from Puneet's PR #14) ----------
// <meta name="base44-app-id"> set → call Base44 backend functions. Empty → prototype /api routes (node server.js).
// On localhost (node server.js) always use the local API so Rank works there; on Base44 use the functions.
const B44_APP_ID = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? '' : (document.querySelector('meta[name="base44-app-id"]')?.content.trim() || '');
let b44client = null;
async function b44() {
  if (!b44client) { const { createClient } = await import('https://esm.sh/@base44/sdk'); b44client = createClient({ appId: B44_APP_ID }); }
  return b44client;
}
async function invoke(name, body) {
  const r = await (await b44()).functions.invoke(name, body);
  const out = r && r.data !== undefined ? r.data : r;
  if (out && out.error && !out.results && !out.checks && !out.jsonld && !out.status) throw new Error(out.error);
  return out;
}

// Base44 functions stop after 5 minutes, so 100 answers run as batches of 20 and are merged here.
// Merge uses each batch's full brand list (`rows`) when rankSite returns it, else its top 5.
async function rankInBatches(body) {
  const size = 20, n = Math.max(1, Math.round((body.total || 20) / size));
  const parts = [];
  for (let k = 0; k < n; k++) {
    const part = await invoke('rankSite', { ...body, total: size }).catch(e => ({ status: 'error', error: String(e.message || e), done: size, failed: size }));
    parts.push(part);
    const merged = mergeRank(parts, body, n * size);
    if (k < n - 1) { merged.status = 'running'; renderRank(merged); }
    else return merged;
  }
}
function mergeRank(parts, body, plannedTotal) {
  const ok = parts.filter(p => p && p.status !== 'error');
  const agg = {}; let answered = 0, done = 0, failed = 0, lastError = '';
  for (const p of parts) { done += p.done || 0; failed += p.failed || 0; if (p.lastError || p.error) lastError = p.lastError || p.error; }
  for (const p of ok) {
    const n = Math.max(0, (p.done || 0) - (p.failed || 0)); answered += n;
    for (const r of (p.rows || [...(p.top5 || []), p.you].filter(Boolean))) {
      const a = agg[r.domain] ||= { domain: r.domain, name: r.name, m: 0, t: 0, pos: 0, cited: 0 };
      const m = (r.mentionRate || 0) * n; a.m += m; a.t += (r.topRate || 0) * n; a.pos += (r.avgPos || 0) * m; a.cited += r.cited || 0;
    }
  }
  const youDomain = (ok[0]?.you?.domain) || body.you;
  const rows = Object.values(agg).map(a => ({ domain: a.domain, name: a.name, mentionRate: answered ? a.m / answered : 0, topRate: answered ? a.t / answered : 0,
    avgPos: a.m ? +(a.pos / a.m).toFixed(1) : null, cited: a.cited })).sort((x, y) => y.mentionRate - x.mentionRate);
  const yi = rows.findIndex(r => r.domain === youDomain);
  const you = yi >= 0 ? { ...rows[yi], rank: rows[yi].mentionRate ? yi + 1 : null } : { domain: youDomain, name: youDomain, mentionRate: 0, topRate: 0 };
  return { status: ok.length ? 'done' : 'error', error: ok.length ? null : lastError, done, total: plannedTotal, failed, lastError,
    top5: rows.filter(r => r.domain !== youDomain).slice(0, 5), you, answered, mode: 'base44', model: 'Base44 InvokeLLM + web search' };
}

const http = {
  get: u => fetch(u).then(r => r.json()),
  post: (u, b) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json()),
};
const api = B44_APP_ID ? {
  status: async () => ({ provider: 'base44', model: 'Base44 InvokeLLM' }),
  scan: url => invoke('scanSite', { url }),
  agents: body => invoke('runAgents', body),
  fixes: body => invoke('makeFixes', body),
  rankStart: body => rankInBatches(body),               // Base44: batches of 20 (each call has a 5-minute limit), merged
  rankPoll: async id => { throw new Error('no polling in Base44 mode'); },
} : {
  status: () => http.get('/api/status'),
  scan: url => http.get('/api/scan?url=' + encodeURIComponent(url)),
  agents: body => http.post('/api/agents', body),
  fixes: body => http.post('/api/fixes', body),
  rankStart: body => http.post('/api/rank', body),
  rankPoll: id => http.get('/api/rank/' + id),
};

// ---------- status ----------
api.status().then(s => {
  S.status = s; const m = $('#mode');
  if (s.mock) { m.textContent = 'mock data · dev only'; m.classList.add('warn'); }
  else if (s.provider === 'offline') { m.textContent = 'offline · add an API key for live AI'; m.classList.add('warn'); }
  else { m.textContent = s.provider === 'base44' ? 'live AI · Base44' : `live AI · ${s.model}`; m.classList.add('live'); }
}).catch(() => { $('#mode').textContent = 'server not running'; });

S.n = 20;
const host = u => String(u || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
const words = site => {
  if (site?.addedWords != null) return (words(S.you) || 0) + site.addedWords;
  const chars = +String(site?.checks?.find(c => c.id === 'readable')?.detail || '').replace(/[^0-9]/g, '') || 0;
  return Math.round(chars / 6);
};

// Count a number up, for a little life.
function countTo(el, to, fmt = v => Math.round(v), ms = 900) {
  const from = +el.dataset.v || 0; el.dataset.v = to;
  const t0 = performance.now();
  (function step(t) {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  })(t0);
  el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
}

// ---------- landing ----------
$$('#size button').forEach(b => b.onclick = () => { $$('#size button').forEach(x => x.classList.remove('on')); b.classList.add('on'); S.n = +b.dataset.n; });
$$('.presets button').forEach(b => b.onclick = () => { $('#you').value = b.dataset.you; $('#question').value = b.dataset.q; });
$('#newSearch').onclick = $('#home').onclick = () => {
  $('#stage').hidden = true; $('#stage').className = 'stage'; $('#sheet').classList.remove('open');
  $('#brief').hidden = false; $('#brief').classList.remove('leave'); $('#query').hidden = true; $('#newSearch').hidden = true;
  document.body.classList.remove('staged');
};

$('#form').onsubmit = async e => {
  e.preventDefault();
  if (S.busy) return; S.busy = true;
  S.question = $('#question').value.trim();
  const youInput = $('#you').value.trim();
  Object.assign(S, { runs: [], fixes: null, rawFixes: null, facts: {}, sites: [], optimized: false, optimizing: false, fixed: null });

  // land & expand: the stage grows out of the button
  const r = $('#form .go').getBoundingClientRect();
  const stage = $('#stage');
  stage.style.setProperty('--cx', (r.left + r.width / 2) + 'px');
  stage.style.setProperty('--cy', (r.top + r.height / 2 - 64) + 'px');
  resetStage(youInput);
  $('#brief').classList.add('leave');
  stage.hidden = false; void stage.offsetWidth; stage.classList.add('expand');
  document.body.classList.add('staged');
  setTimeout(() => { $('#brief').hidden = true; }, 450);
  $('#query').innerHTML = `<b>${esc(host(youInput))}</b><span>“${esc(S.question)}”</span>`;
  $('#query').hidden = false; $('#newSearch').hidden = false;

  try {
    $('#bCap').innerHTML = 'Reading your site…';
    const youScan = await api.scan(youInput);
    if (!youScan.fetched) {
      $('#bHero').textContent = '?'; $('#bHero').className = 'heroNum ok';
      $('#bCap').innerHTML = `We couldn't reach <b>${esc(host(youInput))}</b>. Check the address and try again.`;
      $('#rankProg').className = 'progressTop done'; S.busy = false; return;
    }
    $('#bCap').innerHTML = 'Asking AI with live web search…';
    const comps = await runRank(youInput);
    S.you = { ...youScan, id: 'you', you: true };
    renderBeforeTiles(); renderCrawl('L', S.you);
    const compScans = await Promise.all(comps.map((d, i) => api.scan(d).then(s => ({ ...s, id: 'c' + (i + 1) })).catch(() => ({ fetched: false, host: d }))));
    S.sites = [S.you, ...compScans.filter(s => s.fetched)];
    const unreadable = compScans.filter(s => !s.fetched).map(s => s.host);
    if (unreadable.length) toast(`${unreadable.join(', ')} block scanners, so they're skipped`);
    renderMatrix(); renderWhy();
    await runShelf('L', S.sites, { label: 'Before', kind: 'live' });
    stage.classList.add('ready');
  } catch (err) { toast('Something went wrong: ' + String(err.message || err).slice(0, 90)); }
  S.busy = false;
};

function resetStage(you) {
  const h = host(you);
  $('#bSite').textContent = h; $('#aSite').textContent = h;
  $('#bHero').textContent = '…'; $('#bHero').className = 'heroNum'; delete $('#bHero').dataset.v;
  $('#bCap').innerHTML = 'Asking AI with live web search…'; $('#bRivals').innerHTML = '';
  $('#aHero').textContent = '←'; delete $('#aHero').dataset.v; $('#aCap').textContent = 'Slide to fix your site.'; $('#aNote').innerHTML = '';
  ['bT2', 'bT3', 'bT4', 'aT2', 'aT3', 'aT4'].forEach(id => { $('#' + id).textContent = '–'; $('#' + id).className = ''; delete $('#' + id).dataset.v; });
  $('#bHands').innerHTML = $('#aHands').innerHTML = '';
  $('#whyList').innerHTML = ''; $('#quotes').innerHTML = ''; $('#fixBody').hidden = true; $('#fixEmpty').hidden = false;
  $('#viewR').innerHTML = '<span class="nil">Slide the divider to optimize first.</span>'; $('#botsR').innerHTML = '';
  $('#agentsR').innerHTML = ''; $('#handsR').innerHTML = ''; $('#runs').innerHTML = '';
  setX(74, false);
}

// ---------- FOUND: where you rank in AI answers ----------
async function runRank(you) {
  $('#board').innerHTML = ''; $('#rankProg').className = 'progressTop'; $('#rankProg i').style.width = '0';
  let job = await api.rankStart({ question: S.question, you, total: S.n }).catch(e => ({ status: 'error', error: String(e.message || e) }));
  while (job.status === 'running') {
    renderRank(job); await sleep(700);
    job = await api.rankPoll(job.id);
  }
  S.rank = job;
  const fb = FALLBACK[host(you)] || [];
  if (job.status === 'error') {
    $('#rankProg').className = 'progressTop done';
    $('#bHero').textContent = '?'; $('#bHero').className = 'heroNum ok';
    $('#bCap').innerHTML = `We couldn't ask AI right now <span style="opacity:.6">(${esc(String(job.error).slice(0, 80))})</span>.`;
    $('#board').innerHTML = `<li class="locked" style="display:block">${esc(job.error)}${fb.length ? '<br><br>Comparing with example competitors instead: <b>' + esc(fb.join(', ')) + '</b>' : ''}</li>`;
    return fb;
  }
  renderRank(job);
  if (job.done && job.failed === job.done) { toast('Every AI call failed: ' + String(job.lastError || '').slice(0, 80)); return fb; }
  return job.top5.length ? job.top5.map(r => r.domain) : fb;
}

function renderRank(j) {
  $('#rankProg i').style.width = (j.total ? (j.done / j.total) * 100 : 0) + '%';
  if (j.status === 'done') $('#rankProg').className = 'progressTop done';
  const y = j.you || {}; const got = j.answered ?? Math.max(0, (j.done || 0) - (j.failed || 0));
  $('#rankMeta').textContent = `Based on ${got} AI answers with live web search${j.failed ? ` · ${j.failed} didn't come back` : ''}${j.mode === 'mock' ? ' · MOCK DATA' : ''}.`;
  // hero
  const hero = $('#bHero');
  hero.className = 'heroNum' + (y.mentionRate ? ' ok' : '');
  countTo(hero, Math.round((y.mentionRate || 0) * 100), v => Math.round(v) + '%');
  const top = (j.top5 || []);
  $('#bCap').innerHTML = j.status === 'running'
    ? `of ${got} AI answers so far mention <b>${esc(host(y.domain))}</b>… still asking`
    : (y.mentionRate ? `of ${got} AI answers mention <b>${esc(host(y.domain))}</b>.` : `of ${got} AI answers mention <b>${esc(host(y.domain))}</b>. AI recommends these instead:`);
  const have = new Set($$('#bRivals .rival').map(x => x.dataset.d));
  if (j.status !== 'running' || !have.size) $('#bRivals').innerHTML = top.slice(0, 5).map((r, i) => `<span class="rival" data-d="${esc(r.domain)}" style="animation-delay:${i * 90}ms">${esc(r.name)} <small>${pct(r.mentionRate)}</small></span>`).join('');
  // drawer: top 5
  const max = Math.max(0.01, ...top.map(r => r.mentionRate), y.mentionRate || 0);
  const row = (r, i, you) => `<li class="${you ? 'you' : ''}" style="animation-delay:${i * 60}ms"><span class="n">${you ? (r.rank ? '#' + r.rank : '–') : i + 1}</span>
    <span class="nm"><b>${esc(you ? 'You' : r.name)}</b><small>${esc(r.domain)}${r.topRate ? ` · first pick in ${pct(r.topRate)} of answers` : ''}</small></span>
    <span class="bar2"><i style="width:${(r.mentionRate / max) * 100}%"></i></span><span class="pct">${pct(r.mentionRate)}</span></li>`;
  $('#rankBig').innerHTML = `<strong class="${y.mentionRate ? '' : 'bad'}">${pct(y.mentionRate)}</strong><span>of AI answers mention you</span>`;
  $('#board').innerHTML = top.map((r, i) => row(r, i)).join('') + '<li class="sep"></li>' + row(y, 6, true);
}

// ---------- tiles ----------
function renderBeforeTiles() {
  const y = S.you; const read = y.checks?.find(c => c.id === 'readable');
  const w = words(y);
  countTo($('#bT2'), w, v => '≈' + Math.round(v) + ' words'); $('#bT2').className = read?.ok ? '' : 'bad';
  countTo($('#bT3'), y.score || 0, v => Math.round(v) + '/100'); $('#bT3').className = (y.score || 0) >= 80 ? '' : 'bad';
}
function setHandsMini(el, n) { el.innerHTML = Array.from({ length: 5 }, (_, i) => `<em class="${i < n ? 'hit' : ''}" style="transition-delay:${i * 80}ms">✋</em>`).join(''); }

// ---------- CHOSEN: the 5 AI shoppers ----------
async function runShelf(side, sites, run) {
  const hands = $('#hands' + side), list = $('#agents' + side), mini = $(side === 'L' ? '#bHands' : '#aHands'), tile = $(side === 'L' ? '#bT4' : '#aT4');
  setHands(hands, 0, false); setHandsMini(mini, 0);
  tile.textContent = 'asking…'; tile.className = 'shimmer';
  list.innerHTML = Array.from({ length: 5 }, () => '<div class="agent wait">.</div>').join('');
  const out = await api.agents({ question: S.question, label: run.label, kind: run.kind, sites: sites.map(s => ({ id: s.id, name: s.host, agentView: s.agentView, checks: s.checks })) }).catch(e => ({ results: [], error: String(e) }));
  const res = out.results || []; let mine = 0;
  tile.className = '';
  for (let i = 0; i < res.length; i++) {
    await sleep(320); const r = res[i];
    if (r.choice === 'you') mine++;
    setHands(hands, mine, false); setHandsMini(mini, mine); tile.innerHTML = `${mine}<small>/ 5</small>`;
    const name = r.choice === 'none' ? 'nobody' : r.choice === 'you' ? 'you' : (sites.find(s => s.id === r.choice)?.host || r.choice);
    const miss = r.choice !== 'you' && r.missing?.you;
    list.children[i].outerHTML = `<div class="agent"><span class="e">${r.persona.emoji}</span><div class="t"><b>${esc(r.persona.name)}</b>
      <div class="p ${r.choice === 'you' ? 'me' : ''}">picked ${esc(name)}${r.confidence ? ' · ' + r.confidence + '%' : ''}</div>
      <div class="why">${esc((r.reasons || [])[0] || '')}</div>${miss ? `<div class="miss">Why not you: ${esc(r.missing.you)}</div>` : ''}</div></div>`;
  }
  if (!res.length) { tile.textContent = '–'; toast('The AI shoppers did not answer: ' + String(out.error || '').slice(0, 80)); }
  setHands(hands, mine, true, res.length);
  tile.className = mine === 5 ? 'good' : mine === 0 ? 'bad' : '';
  if (side === 'L') renderQuotes(res, sites);
  S.runs.push({ ...run, picked: mine, total: res.length, score: sites.find(s => s.you)?.score, mode: out.mode, model: out.model, at: Date.now() });
  renderRuns();
  return mine;
}
function setHands(el, n, final, total = 5) {
  el.innerHTML = Array.from({ length: 5 }, (_, i) => `<div class="slot ${i < n ? 'hit' : ''}">✋</div>`).join('') +
    `<div class="lbl"><strong>${n} / ${total}</strong><span>${final ? 'picked you' : 'deciding…'}</span></div>`;
}
function renderQuotes(res, sites) {
  $('#quotes').innerHTML = res.map((r, i) => {
    const name = r.choice === 'none' ? 'nobody' : r.choice === 'you' ? 'you' : (sites.find(s => s.id === r.choice)?.host || r.choice);
    const miss = r.choice !== 'you' && r.missing?.you;
    return `<div class="quote" style="animation-delay:${i * 70}ms"><b>${r.persona.emoji} ${esc(r.persona.name)}</b> <span class="p ${r.choice === 'you' ? 'me' : ''}">picked ${esc(name)}</span>
      <q>${esc((r.reasons || [])[0] || '')}</q>${miss ? `<div class="miss">Why not you: ${esc(r.missing.you)}</div>` : ''}</div>`;
  }).join('');
}

// ---------- WHY NOT YOU: plain language ----------
const PLAIN = {
  readable: { bad: w => w ? `AI can only read about ${w} words of your homepage` : "AI can't read any words on your homepage", good: 'AI can read your homepage', why: 'Most AI tools read the raw page and skip anything that loads with code later.' },
  title: { bad: () => "Your page title doesn't say what you do", good: 'Your page title says what you do', why: 'The title is the first thing AI uses to decide what you are.' },
  description: { bad: () => 'No short summary of your business', good: 'Has a short summary AI can quote', why: 'A one-line summary is what AI quotes when it recommends you.' },
  h1: { bad: () => 'No clear main headline', good: 'Clear main headline', why: 'Tells AI your main promise in one line.' },
  jsonld: { bad: () => 'No fact sheet for AI', good: 'Has a fact sheet for AI', why: 'Name, category and price in a format AI reads instantly.' },
  entity: { bad: () => "AI can't tell what kind of business you are", good: 'Says what kind of business you are', why: 'So AI can match you to "find me a tool that…" questions.' },
  faq: { bad: () => "Doesn't answer your customers' questions", good: "Answers your customers' questions", why: 'AI picks pages that answer the exact question it was asked.' },
  offer: { bad: () => 'No price or offer on the page', good: 'Shows a price or offer', why: 'AI shoppers compare cost. No price means "not enough info".' },
  bots: { bad: () => 'Some AI tools are blocked from your site', good: 'AI tools are allowed in', why: 'If ChatGPT\'s crawler is blocked, it can\'t read you at all.' },
  llms: { bad: () => 'No intro written for AI', good: 'Has an intro written for AI', why: 'A short plain-text file (llms.txt) that tells AI what you do.' },
  sitemap: { bad: () => 'No map of your pages', good: 'Has a map of your pages', why: 'Helps AI find every page.' },
};
function renderWhy() {
  const you = S.you, comps = S.sites.filter(s => !s.you), w = words(you);
  const items = (you.checks || []).slice().sort((a, b) => (a.ok - b.ok) || (b.weight - a.weight)).map((c, i) => {
    const p = PLAIN[c.id] || { bad: () => c.label, good: c.label, why: c.why };
    const n = comps.filter(s => s.checks?.find(x => x.id === c.id)?.ok).length;
    return c.ok ? `<li class="ok" style="animation-delay:${i * 40}ms"><span class="ic">✓</span><div><b>${esc(p.good)}</b></div></li>`
      : `<li style="animation-delay:${i * 40}ms"><span class="ic">!</span><div><b>${esc(p.bad(w))}</b><p>${esc(p.why)}${comps.length ? ` ${n} of your ${comps.length} competitors get this right.` : ''}</p></div></li>`;
  });
  $('#whyList').innerHTML = items.join('');
}

// ---------- the sliding window ----------
function setX(p, animate = true) {
  const st = $('#stage'); st.classList.toggle('dragging', !animate);
  st.style.setProperty('--x', p + '%'); S.x = p;
  st.classList.toggle('narrowA', 100 - p < 36); st.classList.toggle('narrowB', p < 36);
  const t = $('#aTeaser'); if (t) t.innerHTML = S.optimized ? '<small>With HighFive</small>← Slide to see your fixed site' : '<small>With HighFive</small>← Slide to fix your site';
}
(() => {
  const stage = $('#stage'), knob = $('#knob'); let drag = false;
  const move = e => {
    if (!drag) return; const r = stage.getBoundingClientRect();
    const p = Math.min(92, Math.max(8, ((e.clientX - r.left) / r.width) * 100));
    setX(p, false);
    if (p < 62) triggerOptimize();
  };
  knob.addEventListener('pointerdown', e => { drag = true; knob.setPointerCapture(e.pointerId); stage.classList.remove('ready'); setX(S.x, false); });
  knob.addEventListener('pointermove', move);
  knob.addEventListener('pointerup', () => { drag = false; stage.classList.remove('dragging'); });
  knob.addEventListener('dblclick', () => setX(50));
  $('#hint').onclick = () => { setX(50); triggerOptimize(); };
  document.addEventListener('keydown', e => {
    if ($('#stage').hidden || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (e.key === 'ArrowLeft') { setX(Math.max(4, S.x - 8)); if (S.x < 62) triggerOptimize(); }
    if (e.key === 'ArrowRight') setX(Math.min(96, S.x + 8));
  });
})();

function triggerOptimize() {
  if (S.optimized || S.optimizing || !S.you || S.busy) { if (S.busy && !S.optimized) toast('One moment, still reading the sites…'); return; }
  optimize();
}

// ---------- OPTIMIZE ----------
async function optimize() {
  S.optimizing = true;
  ['aHero', 'aT2', 'aT3', 'aT4'].forEach(id => $('#' + id).className = 'shimmer');
  $('#aHero').textContent = '00'; $('#aCap').textContent = 'Writing fixes from your own page…';
  const gaps = (S.you.checks || []).filter(c => !c.ok).map(c => c.label).join('; ');
  try {
    S.rawFixes = await api.fixes({ scan: S.you, question: S.question, competitorGaps: gaps });
  } catch (e) { toast('Could not write fixes: ' + String(e.message || e).slice(0, 80)); S.optimizing = false; return; }
  S.optimized = true; S.optimizing = false; $('#stage').classList.add('optimized');
  buildFacts(); renderFixCards(); renderFixTabs();
  $('#fixEmpty').hidden = true; $('#fixBody').hidden = false;
  await retest();
}

function applyFacts(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string'
    ? v.replace(/\[CONFIRM:\s*([^\]]*)\]/g, (m, q) => (S.facts[q.trim()] || '').trim() || m) : v;
  return out;
}
function friendly(q) {
  if (/BusinessApplication|applicationCategory|e\.g\./i.test(q) && /Application/.test(q)) return 'What kind of app is it? (e.g. Business, Education, Multimedia)';
  if (/^\$?0$/.test(q)) return 'Price in US dollars (type 0 if it is free)';
  return q.charAt(0).toUpperCase() + q.slice(1);
}
function buildFacts() {
  const qs = [...new Set(Object.values(S.rawFixes).filter(v => typeof v === 'string').flatMap(v => [...v.matchAll(/\[CONFIRM:\s*([^\]]*)\]/g)].map(m => m[1].trim())))];
  $('#facts').innerHTML = qs.length ? `<h4>A few facts only you know</h4><p>We never guess facts about your business. Fill these in and every fix updates.</p>` +
    qs.map((q, i) => `<label class="fact"><span>${esc(friendly(q))}</span><input data-q="${esc(q)}" value="${esc(S.facts[q] || '')}" placeholder="Type the answer"></label>`).join('') : '';
  $$('#facts input').forEach(inp => inp.oninput = () => { S.facts[inp.dataset.q] = inp.value; S.fixes = applyFacts(S.rawFixes); renderFixTabs(); });
  S.fixes = applyFacts(S.rawFixes);
}
const FIXCARD = [
  { ids: ['readable', 'faq'], tab: 'faqHtml', t: 'Add a short FAQ to your homepage', p: 'Answers the questions customers ask AI, in text AI can read.', where: 'Add this as visible text on your homepage (not loaded by JavaScript).' },
  { ids: ['jsonld', 'entity', 'offer'], tab: 'jsonld', t: 'Add a fact sheet for AI', p: 'Your name, what you are and your price, in a format AI reads instantly.', where: 'Paste inside the <head> of your homepage.' },
  { ids: ['llms'], tab: 'llms', t: 'Add an intro for AI (llms.txt)', p: 'A short text file that tells AI what you do.', where: 'Save as a plain text file at yoursite.com/llms.txt' },
  { ids: ['bots'], tab: 'robots', t: 'Let AI tools into your site', p: 'Unblocks ChatGPT, Claude and Perplexity crawlers.', where: 'Add these lines to yoursite.com/robots.txt' },
  { ids: ['title'], tab: 'title', t: 'Give your page a clear title', p: 'Says what you do in a few words.', where: 'Replace the <title> in your <head>.' },
  { ids: ['description'], tab: 'meta', t: 'Add a one-line summary', p: 'What AI quotes when it recommends you.', where: 'Paste inside your <head>.' },
];
function renderFixCards() {
  const failed = new Set((S.you.checks || []).filter(c => !c.ok).map(c => c.id));
  const cards = FIXCARD.filter(c => c.ids.some(id => failed.has(id)) && S.rawFixes[c.tab]);
  $('#fixCards').innerHTML = cards.map((c, i) => `<li style="animation-delay:${i * 70}ms"><span class="ic">${i + 1}</span><div><b>${esc(c.t)}</b><p>${esc(c.p)}</p></div><button data-tab="${c.tab}">Copy for my developer</button></li>`).join('');
  $$('#fixCards button').forEach(b => b.onclick = () => {
    const c = FIXCARD.find(x => x.tab === b.dataset.tab);
    navigator.clipboard.writeText(`${c.t}\n${c.where}\n\n${S.fixes[c.tab]}`).then(() => { toast('Copied. Send it to whoever runs your website'); b.textContent = 'Copied ✓'; });
  });
}

async function retest(label = 'With fixes') {
  S.fixes = applyFacts(S.rawFixes || {});
  const fixed = withFixes(S.you, S.fixes); S.fixed = fixed;
  renderCrawl('R', fixed, S.you.agentView);
  const d = fixed.score - S.you.score;
  $('#scoreDelta').textContent = `readiness ${S.you.score} → ${fixed.score}`;
  ['aHero', 'aT2', 'aT3'].forEach(id => $('#' + id).className = '');
  $('#aHero').className = 'heroNum';
  countTo($('#aHero'), fixed.score, v => Math.round(v));
  $('#aCap').innerHTML = `<b>Ready for AI: ${fixed.score}/100</b>${d > 0 ? ` (up from ${S.you.score})` : ''}. AI can now read, understand and quote your site.`;
  $('#aNote').innerHTML = `Your share of AI answers updates once AI search re-reads your site. HighFive checks again every week.`;
  countTo($('#aT2'), words(fixed), v => '≈' + Math.round(v) + ' words'); $('#aT2').className = fixed.checks.find(c => c.id === 'readable')?.ok ? 'good' : '';
  countTo($('#aT3'), fixed.score, v => Math.round(v) + '/100'); $('#aT3').className = fixed.score >= 80 ? 'good' : '';
  const left = (Object.values(S.fixes).filter(v => typeof v === 'string').join(' ').match(/\[CONFIRM/g) || []).length;
  $('#confirmLeft').textContent = left ? `${left} facts still to fill in` : 'all facts filled in';
  const mine = await runShelf('R', S.sites.map(s => s.you ? fixed : s), { label, kind: 'preview' });
  if (mine === 5) celebrate();
}
$('#rerun').onclick = () => { retest('With your answers'); toast('Re-testing with your answers…'); };
$('#rescan').onclick = async () => {
  toast('Reading ' + S.you.host + ' again…');
  const fresh = await api.scan(S.you.url);
  const live = { ...fresh, id: 'you', you: true };
  renderCrawl('R', live, S.you.agentView);
  countTo($('#aHero'), live.score, v => Math.round(v));
  $('#aCap').innerHTML = `<b>Live site now: ${live.score}/100</b> (was ${S.you.score}).`;
  countTo($('#aT2'), words(live), v => '≈' + Math.round(v) + ' words');
  countTo($('#aT3'), live.score, v => Math.round(v) + '/100');
  await runShelf('R', S.sites.map(s => s.you ? live : s), { label: 'After · live', kind: 'live' });
};

function celebrate() {
  const k = $('#knob').getBoundingClientRect(), st = $('#stage').getBoundingClientRect();
  for (let i = 0; i < 14; i++) {
    const b = document.createElement('div'); b.className = 'burst'; b.textContent = i % 3 ? '✋' : '✨';
    b.style.left = (k.left - st.left + 20) + 'px'; b.style.top = (k.top - st.top + 10) + 'px';
    b.style.setProperty('--dx', (Math.cos(i / 14 * 6.28) * (120 + Math.random() * 80)) + 'px');
    b.style.setProperty('--dy', (Math.sin(i / 14 * 6.28) * (120 + Math.random() * 80)) + 'px');
    b.style.setProperty('--r', (Math.random() * 60 - 30) + 'deg'); b.style.animationDelay = (i * 25) + 'ms';
    $('#stage').appendChild(b); setTimeout(() => b.remove(), 1500);
  }
  toast('High five! All 5 AI shoppers pick you');
}

// ---------- drawer ----------
$('#detailsBtn').onclick = () => $('#sheet').classList.add('open');
$('#sheetClose').onclick = () => $('#sheet').classList.remove('open');
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#sheet').classList.remove('open'); });
$$('#stabs button').forEach(b => b.onclick = () => {
  $$('#stabs button').forEach(x => x.classList.toggle('on', x === b));
  $$('.spane').forEach(p => p.classList.toggle('on', p.id === b.dataset.p));
});

// ---------- developer logs: raw crawler view + code ----------
const FIX_TABS = [
  { id: 'jsonld', label: 'Structured data', where: 'Paste inside <head> on your homepage.' },
  { id: 'faqHtml', label: 'FAQ', where: 'Add to your homepage as visible text.' },
  { id: 'llms', label: 'llms.txt', where: 'Save as yoursite.com/llms.txt' },
  { id: 'robots', label: 'robots.txt', where: 'Add to yoursite.com/robots.txt so AI crawlers can read you.' },
  { id: 'title', label: 'Title', where: 'Replace the <title> in <head>.' },
  { id: 'meta', label: 'Description', where: 'Paste inside <head>.' },
];
function renderFixTabs() {
  if (!S.fixes) return;
  const tabs = FIX_TABS.filter(t => S.fixes[t.id]);
  if (!tabs.length) return;
  if (!tabs.some(t => t.id === S.fixTab)) S.fixTab = tabs[0].id;
  $('#fixTabs').innerHTML = tabs.map(t => `<button data-t="${t.id}" class="${t.id === S.fixTab ? 'on' : ''}">${t.label}</button>`).join('');
  $$('#fixTabs button').forEach(b => b.onclick = () => { S.fixTab = b.dataset.t; renderFixTabs(); });
  $('#fixText').value = S.fixes[S.fixTab];
  $('#fixWhere').textContent = FIX_TABS.find(t => t.id === S.fixTab).where;
}
$('#fixText').oninput = () => { if (S.rawFixes) { S.rawFixes[S.fixTab] = $('#fixText').value; S.fixes = applyFacts(S.rawFixes); } };
$('#copyFix').onclick = () => navigator.clipboard.writeText($('#fixText').value).then(() => toast('Copied'));

// ---------- crawler view (logs) ----------
function botsHtml(site, fixed) {
  const blocked = fixed ? [] : (site.blockedBots || []);
  const read = site.checks?.find(c => c.id === 'readable');
  const names = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'ClaudeBot', 'Google-Extended'];
  return `<span class="bot big ${read?.ok ? '' : 'no'}">${read?.ok ? '✓' : '✕'} ${esc(read?.detail || '')}</span>` +
    names.map(b => `<span class="bot ${blocked.includes(b) ? 'no' : ''}">${blocked.includes(b) ? '✕' : '✓'} ${b}</span>`).join('');
}
function viewHtml(view, compareTo) {
  const old = new Set((compareTo || '').split('\n'));
  return (view || '').split('\n').map(line => {
    const m = line.match(/^([A-Z. ]+):\s?([\s\S]*)$/);
    if (!m) return esc(line);
    const val = m[2].length > 420 ? m[2].slice(0, 420) + '…' : m[2];
    const body = /^\((none|empty)/.test(val) ? `<span class="nil">${esc(val)}</span>` : esc(val);
    const changed = compareTo != null && !old.has(line);
    return `<span class="k">${esc(m[1])}:</span> ${changed ? `<mark>${body}</mark>` : body}`;
  }).join('\n');
}
function renderCrawl(side, site, compareTo) {
  $('#bots' + side).innerHTML = botsHtml(site, side === 'R');
  $('#url' + side).textContent = site.url || site.host;
  $('#view' + side).innerHTML = site.fetched === false && side === 'L'
    ? `<span class="nil">Couldn't fetch the page (${esc(site.status || site.error)}).</span>` : viewHtml(site.agentView, compareTo);
}
function renderMatrix() {
  const sites = S.sites; const you = S.you;
  if (!you.checks?.length) return;
  const short = h => h.replace(/^www\./, '').split('.')[0];
  $('#matrix').innerHTML = `<table><tr><th>What crawlers look for</th>${sites.map(s => `<th class="${s.you ? 'you' : ''}" title="${esc(s.host)}">${s.you ? 'You' : esc(short(s.host))}</th>`).join('')}</tr>` +
    you.checks.map((c, i) => {
      const gap = !c.ok && sites.some(s => !s.you && s.checks?.[i]?.ok);
      return `<tr class="${gap ? 'gap' : 'ok'}"><td>${esc(c.label)}</td>${sites.map(s => `<td class="${s.you ? 'youc' : ''}"><span class="d ${s.checks?.[i]?.ok ? 'y' : ''}"></span></td>`).join('')}</tr>`;
    }).join('') +
    `<tr class="score"><td><b>Readiness score</b></td>${sites.map(s => `<td class="${s.you ? 'youc' : ''}"><b>${s.score}</b></td>`).join('')}</tr></table>` +
    `<button class="more" onclick="this.parentNode.classList.toggle('all');this.textContent=this.parentNode.classList.contains('all')?'Show only gaps':'Show all ${you.checks.length} checks'">Show all ${you.checks.length} checks</button>`;
}
// What an agent would read if the fixes were live. Checks are re-run on that text, not assumed.
function withFixes(site, f) {
  let v = site.agentView;
  const ld = (f.jsonld || '').replace(/<\/?script[^>]*>/g, '').trim();
  const faqText = (f.faqHtml || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const metaDesc = ((f.meta || '').match(/content="([^"]*)"/) || [])[1];
  const newTitle = ((f.title || '').match(/<title>([^<]*)<\/title>/) || [])[1];
  v = v.replace(/^STRUCTURED DATA: .*$/m, 'STRUCTURED DATA: ' + ld.replace(/\s+/g, ' ').slice(0, 1800));
  v = v.replace(/^LLMS\.TXT: .*$/m, 'LLMS.TXT: ' + (f.llms || '(none)').replace(/\s+/g, ' ').slice(0, 1200));
  if (metaDesc) v = v.replace(/^DESCRIPTION: .*$/m, 'DESCRIPTION: ' + metaDesc);
  if (newTitle) v = v.replace(/^TITLE: .*$/m, 'TITLE: ' + newTitle);
  v = v.replace(/^PAGE TEXT: \(empty[^)]*\)/m, 'PAGE TEXT: ').replace(/^PAGE TEXT: /m, 'PAGE TEXT: ' + faqText + ' ');
  const pageText = (v.match(/^PAGE TEXT: ([\s\S]*)$/m) || [])[1] || '';
  const clean = pageText.replace(/\[CONFIRM[^\]]*\]/g, '');
  const ok = {
    readable: clean.trim().length >= 400, jsonld: !!ld, entity: /Organization|SoftwareApplication|Product/.test(ld), faq: !!faqText,
    llms: !!f.llms, bots: true, description: !!metaDesc, title: !!newTitle, offer: /\$\s?\d|pricing|price|free (plan|trial|forever)|per month|\/mo\b/i.test(clean),
  };
  const checks = site.checks.map(c => c.id in ok ? { ...c, ok: c.ok || ok[c.id], detail: c.id === 'readable' ? clean.trim().length.toLocaleString() + ' characters of readable text' : c.detail } : c);
  const addedWords = faqText.replace(/\[CONFIRM[^\]]*\]/g, '').split(/\s+/).filter(Boolean).length;
  return { ...site, agentView: v, checks, blockedBots: [], addedWords, score: checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0) };
}


// ---------- BEFORE vs AFTER (proof) ----------
function renderRuns() {
  $('#runs').innerHTML = S.runs.slice(-6).map((r, i) => `<div class="run" style="animation-delay:${i * 60}ms"><div class="lbl ${r.kind}">${esc(r.label)} · ${r.kind === 'preview' ? 'not live yet' : 'live site'}</div>
    <div class="big">${r.picked}<small> / ${r.total} AI shoppers picked you</small></div>
    <div class="meta2">Ready for AI: ${r.score ?? '–'}/100</div></div>`).join('');
}
$('#copyReport').onclick = () => {
  const r = S.runs, a = r[0], b = r[r.length - 1], y = S.rank?.you;
  const got = S.rank ? (S.rank.answered ?? (S.rank.done - S.rank.failed)) : 0;
  const txt = `✋ HighFive weekly report: ${S.you?.host}\nQuestion: "${S.question}"\n\nFound: ${y ? pct(y.mentionRate) : 'n/a'} of ${got} AI answers mention you` +
    (S.rank?.top5?.length ? `\nAI recommends instead: ${S.rank.top5.map(x => `${x.name} (${pct(x.mentionRate)})`).join(', ')}` : '') +
    `\nChosen by 5 AI shoppers: ${a?.picked}/5 → ${b?.picked}/5 (${b?.label})\nReady for AI: ${a?.score} → ${b?.score}/100\n\nNext check: in 7 days (same questions, after AI re-reads the site).`;
  navigator.clipboard.writeText(txt).then(() => toast('Copied. Paste it into Oasis or Slack'));
};
