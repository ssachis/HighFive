// HighFive front end. Plain JS, no build step.
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = x => Math.round((x || 0) * 100) + '%';

const FALLBACK = { // used only when Rank can't run (no API key)
  'waveforyou.co': ['vidiq.com', 'tubebuddy.com', 'socialblade.com', 'metricool.com', 'opus.pro'],
  'joinoasis.com': ['lindy.ai', 'zapier.com', 'dust.tt', 'relay.app', 'motion.so'],
  'base44.com': ['lovable.dev', 'bolt.new', 'replit.com', 'bubble.io', 'softr.io'],
};
const S = { you: null, sites: [], question: "", n: 20, rank: null, fixes: null, fixTab: "jsonld", runs: [], status: {} };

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
  const questions = [...new Set(ok.flatMap(p => p.questions || []))];
  return { questions, status: ok.length ? 'done' : 'error', error: ok.length ? null : lastError, done, total: plannedTotal, failed, lastError,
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


// ---------- record & replay: every finished run is saved, and can be replayed instantly ----------
// A replay is always labelled "Saved run · recorded <time>" so nobody mistakes it for a live run.
const live = { ...api };
S.rec = null; S.replay = null;
const recKey = h => 'highfive.run.' + host(h);
function startRecording(you, question, n) { S.rec = { v: 1, you: host(you), question, n, at: Date.now(), scans: {}, rank: null, agents: [], fixes: null }; }
api.scan = async url => { if (S.replay) { await sleep(250); return structuredClone(S.replay.scans[host(url)] || { fetched: false, host: host(url), status: 'not in saved run', checks: [] }); }
  const r = await live.scan(url); if (S.rec) S.rec.scans[host(url)] = r; return r; };
api.rankStart = async body => {
  if (S.replay) { const f = S.replay.rank; S.replayRank = { f, t0: Date.now() }; return { ...f, status: 'running', done: 0, id: 'replay', top5: [], you: { ...f.you, mentionRate: 0 } }; }
  const r = await live.rankStart(body); if (S.rec && r.status !== 'running') S.rec.rank = r; return r; };
api.rankPoll = async id => {
  if (S.replay) { const { f, t0 } = S.replayRank, k = Math.min(1, (Date.now() - t0) / 2600);
    if (k >= 1) return structuredClone(f);
    const scale = r => ({ ...r, mentionRate: r.mentionRate * k, topRate: r.topRate * k });
    return { ...f, status: 'running', done: Math.round(f.total * k), top5: f.top5.map(scale), you: scale(f.you) }; }
  const r = await live.rankPoll(id); if (S.rec && r.status !== 'running') S.rec.rank = r; return r; };
api.agents = async body => {
  if (S.replay) { await sleep(700); const hit = S.replay.agents.find(a => a.label === body.label) || S.replay.agents.find(a => a.kind === body.kind) || { out: { results: [] } }; return structuredClone(hit.out); }
  const r = await live.agents(body); if (S.rec) S.rec.agents.push({ label: body.label, kind: body.kind, facts: { ...S.facts }, out: r }); return r; };
api.fixes = async body => { if (S.replay) { await sleep(600); return structuredClone(S.replay.fixes); }
  const r = await live.fixes(body); if (S.rec) S.rec.fixes = r; return r; };
function saveRecording() {
  if (!S.rec || !S.rec.rank) return;
  try { localStorage.setItem(recKey(S.rec.you), JSON.stringify(S.rec)); } catch (_) {}
  refreshSaved();
}
async function loadSaved(h) {
  try { const r = localStorage.getItem(recKey(h)); if (r) return JSON.parse(r); } catch (_) {}
  try { const r = await fetch('demos/' + host(h) + '.json', { cache: 'no-store' }); if (r.ok) return await r.json(); } catch (_) {}
  return null;
}
async function refreshSaved() {
  const runs = (await Promise.all($$('.presetData button').map(b => loadSaved(b.dataset.you)))).filter(Boolean);
  S.demoRuns = runs.sort((a, b) => b.at - a.at);
  const btn = $('#demoBtn'); if (!btn) return;
  btn.disabled = !runs.length;
  btn.title = runs.length ? 'Replays a saved run instantly: ' + runs.map(r => r.you).join(', ') : 'No saved run yet: finish one live run first';
}
$('#demoBtn').onclick = () => {
  const runs = S.demoRuns || []; if (!runs.length) return toast('No saved run yet: finish one live run first');
  // cycle through saved demos on each click: newest first
  S.demoIdx = ((S.demoIdx ?? -1) + 1) % runs.length;
  replay(runs[S.demoIdx]);
};
function replay(run) {
  S.replay = run; S.facts = {};
  $('#you').value = run.you; $('#question').value = run.question;
  $$('#size button').forEach(x => x.classList.toggle('on', +x.dataset.n === run.n)); S.n = run.n;
  $('#form').requestSubmit();
}
function downloadRecording() {
  const run = S.replay || (() => { try { return JSON.parse(localStorage.getItem(recKey(S.you?.host)) || 'null'); } catch (_) { return null; } })();
  if (!run) return toast('Nothing saved yet: finish a live run first');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(run)], { type: 'application/json' }));
  a.download = run.you + '.json'; a.click(); toast(`Downloaded ${run.you}.json. Add it to public/demos/ so it works everywhere`);
}
setTimeout(refreshSaved, 50);

// ---------- status ----------
api.status().then(s => {
  S.status = s; const m = $('#mode');
  if (s.mock) { m.textContent = 'mock data · dev only'; m.classList.add('warn'); }
  else if (s.provider === 'offline') { m.textContent = 'offline · add an API key for live AI'; m.classList.add('warn'); }
  else { m.textContent = s.provider === 'base44' ? 'live AI · Base44' : `live AI · ${s.model}`; m.classList.add('live'); }
}).catch(() => { $('#mode').textContent = 'server not running'; });

S.n = 20; S.mode = 'before'; S.B = {}; S.A = null;
const host = u => String(u || '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
const words = site => {
  if (site?.addedWords != null) return (words(S.you) || 0) + site.addedWords;
  const chars = +String(site?.checks?.find(c => c.id === 'readable')?.detail || '').replace(/[^0-9]/g, '') || 0;
  return Math.round(chars / 6);
};
function countTo(el, to, fmt = v => Math.round(v), ms = 800) {
  const from = +el.dataset.v || 0; el.dataset.v = to;
  const t0 = performance.now();
  (function step(t) {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  })(t0);
}

// No question typed? Write one from the site's own description (no AI call; Rank then writes variants of it).
function seedQuestion(site) {
  const brand = host(site.host).split('.')[0].toLowerCase();
  const clean = s => s.replace(/\s+/g, ' ').trim();
  const isBrand = p => { const n = p.toLowerCase().replace(/[^a-z0-9]/g, ''); return n && (brand.includes(n) || n.includes(brand)); };
  // Titles usually read "Brand — what it is: more". Take the first part that isn't the brand.
  let parts = clean(site.title || '').split(/\s[—–|-]\s|:\s/).map(clean).filter(Boolean);
  if (parts.length > 1 && parts[0].split(' ').length <= 2) parts = parts.slice(1);
  let what = parts.find(p => !isBrand(p) && p.split(' ').length <= 9);
  if (!what) {
    const d = clean(site.description || '').split(/[.!?]/)[0];
    what = d.replace(/^\S+\s+(is|helps)\s+/i, '').split(/,|\s(that|which|for|to)\s/)[0];
  }
  if (!what || isBrand(what)) return `What's the best alternative to ${host(site.host)}?`;
  what = what.replace(/^(the|a|an)\s+/i, '').replace(/^free\s+/i, '');
  const lc = s => /^[A-Z][a-z]/.test(s) && !/^[A-Z][a-z]+[A-Z]/.test(s.split(' ')[0]) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
  if (/^(build|create|make|get|find|see|know|grow|track|turn|run|launch|design|ship|automate|manage)\b/i.test(what)) return `What's the best tool to ${lc(what)}?`;
  return `What's the best ${lc(what)}?`;
}

// ---------- landing ----------
$$('#size button').forEach(b => b.onclick = () => { $$('#size button').forEach(x => x.classList.remove('on')); b.classList.add('on'); S.n = +b.dataset.n; });
$$('.presetData button').forEach(b => b.onclick = () => { $('#you').value = b.dataset.you; $('#question').value = b.dataset.q; });
$('#newSearch').onclick = $('#home').onclick = () => {
  if (S.busy) return;
  S.replay = null; refreshSaved();
  $('#stage').hidden = true; $('#stage').className = 'stage'; $('#sheet').classList.remove('open');
  $('#brief').hidden = false; $('#brief').classList.remove('leave'); $('#query').hidden = true; $('#newSearch').hidden = true;
  document.body.classList.remove('staged');
};

$('#form').onsubmit = async e => {
  e.preventDefault();
  if (e.submitter) S.replay = null;
  if (S.busy) return; S.busy = true;
  S.question = $('#question').value.trim();
  const youInput = $('#you').value.trim();
  Object.assign(S, { runs: [], fixes: null, rawFixes: null, facts: S.replay ? S.facts : {}, sites: [], optimizing: false, fixed: null, B: {}, A: null, mode: 'before' });
  if (S.replay) { S.rec = null; $('#mode').textContent = 'Saved run · recorded ' + new Date(S.replay.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); $('#mode').className = 'mode warn'; }
  else { startRecording(youInput, S.question, S.n); api.status().then(s => { const m = $('#mode'); m.className = 'mode live'; m.textContent = s.mock ? 'mock data · dev only' : s.provider === 'base44' ? 'live AI · Base44' : `live AI · ${s.model}`; }).catch(() => {}); }
  const r = $('#form .go').getBoundingClientRect(), stage = $('#stage');
  stage.style.setProperty('--cx', (r.left + r.width / 2) + 'px');
  stage.style.setProperty('--cy', (r.top + r.height / 2 - 64) + 'px');
  resetDash(youInput);
  $('#brief').classList.add('leave');
  stage.hidden = false; void stage.offsetWidth; stage.classList.add('expand');
  document.body.classList.add('staged');
  requestAnimationFrame(() => setMode('before', true));
  setTimeout(() => { $('#brief').hidden = true; setMode(S.mode, true); }, 450);
  $('#newSearch').hidden = false;
  try {
    $('#rankMeta').textContent = 'Reading your site…';
    const youScan = await api.scan(youInput);
    if (!youScan.fetched) {
      $('#board').innerHTML = `<li class="locked" style="display:block">We couldn't reach <b>${esc(host(youInput))}</b>. Check the address and try again.</li>`;
      $('#rankMeta').textContent = ''; $('#rankProg').className = 'progressTop done'; S.busy = false; return;
    }
    S.you = { ...youScan, id: 'you', you: true };
    if (!S.question) { S.question = seedQuestion(S.you); S.autoQ = true; $('#dQ').textContent = '“' + S.question + '” · written from your site'; } else S.autoQ = false;
    $('#avatar').innerHTML = iconImg(S.you.host, 'av'); $('#avatar').classList.add('img');
    S.B.score = S.you.score; S.B.words = words(S.you); render();
    renderCrawl('L', S.you);
    const comps = await runRank(youInput);
    const compScans = await Promise.all(comps.map((d, i) => api.scan(d).then(s => ({ ...s, id: 'c' + (i + 1) })).catch(() => ({ fetched: false, host: d }))));
    S.sites = [S.you, ...compScans.filter(s => s.fetched)];
    const unreadable = compScans.filter(s => !s.fetched).map(s => s.host);
    if (unreadable.length) toast(`${unreadable.join(', ')} block scanners, so they're skipped`);
    renderMatrix(); renderWhy();
    if (S.chartData) renderChart(S.chartData.top, S.chartData.y, false);
    S.B.shop = await runShelf('L', S.sites, { label: 'Before', kind: 'live' });
    render();
    $('#optimizeBtn').disabled = false;
    saveRecording();
  } catch (err) { toast('Something went wrong: ' + String(err.message || err).slice(0, 90)); }
  S.busy = false;
};

function resetDash(you) {
  const h = host(you);
  $('#dSite').textContent = h; $('#avatar').textContent = (h[0] || '?').toUpperCase(); $('#avatar').classList.remove('img');
  $('#dQ').textContent = '“' + S.question + '”';
  ['k1', 'k2', 'k3', 'k4'].forEach(k => { $('#' + k).textContent = '–'; $('#' + k).className = ''; delete $('#' + k).dataset.v; $('#' + k + 'd').textContent = ''; $('#' + k + 'd').className = ''; });
  $('#board').innerHTML = ''; $('#chart').innerHTML = ''; $('#qList').innerHTML = ''; $('#whyList').innerHTML = ''; $('#fixBody').hidden = true; $('#optimizeBtn').hidden = false; $('#optimizeBtn').disabled = true;
  $('#optimizeBtn').innerHTML = 'Fix my site <b>→</b>'; $('#fixTitle').textContent = 'Why AI skips you'; $('#fixMeta').textContent = '';
  $('#shoppers').innerHTML = Array.from({ length: 5 }, () => '<div class="shop wait"></div>').join(''); $('#shopMeta').textContent = '';
  $('#viewR').innerHTML = '<span class="nil">Run "Fix my site" first.</span>'; $('#botsR').innerHTML = '';
  setMode('before', true);
}

// ---------- Before / After toggle ----------
function setMode(m, silent) {
  S.mode = m;
  const t = $('#toggle'); t.classList.toggle('isAfter', m === 'after');
  $$('#toggle button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  if (!silent) { render(true); $('#stage').scrollTo({ top: 0, behavior: 'smooth' }); }
}
$$('#toggle button').forEach(b => b.onclick = async () => {
  if (b.dataset.m === 'after' && !S.A) { if (S.busy) return toast('One moment, still reading the sites…'); await optimize(); return; }
  setMode(b.dataset.m);
});
window.addEventListener('resize', () => setMode(S.mode, true));
document.addEventListener('keydown', e => {
  if ($('#stage').hidden || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (e.key === 'ArrowRight' && S.A) setMode('after');
  if (e.key === 'ArrowLeft') setMode('before');
  if (e.key === 'Escape') $('#sheet').classList.remove('open');
});

// Everything on the page reads from S.B (today) or S.A (with fixes)
function render(flash) {
  const B = S.B, A = S.A, after = S.mode === 'after' && A;
  const cur = after ? A : B;
  const set = (id, val, fmt, cls) => { const el = $('#' + id); if (val == null) return; countTo(el, val, fmt); el.className = cls || ''; if (flash) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); } };
  const delta = (id, a, b, unit = '') => { const el = $('#' + id); if (!after || a == null || b == null) { el.textContent = id === 'k1d' && B.foundN ? `of ${B.foundN} AI answers` : ''; el.className = ''; return; } const d = b - a; el.textContent = d > 0 ? `${d}${unit} from ${a}${unit}` : d === 0 ? 'no change' : `${d}${unit}`; el.className = d > 0 ? 'up' : ''; };
  if (B.found != null) {
    set('k1', Math.round(B.found * 100), v => Math.round(v) + '%', B.found ? '' : 'bad');
    $('#k1d').textContent = after ? 'updates weekly, after AI re-reads your site' : `of ${B.foundN} AI answers`; $('#k1d').className = '';
  }
  if (cur.shop) { set('k2', cur.shop.mine, v => Math.round(v) + ' / 5', after ? (cur.shop.mine > 0 && cur.shop.mine >= B.shop?.mine ? 'good' : (cur.shop.mine === 0 ? 'bad' : '')) : (cur.shop.mine === 0 ? 'bad' : '')); delta('k2d', B.shop?.mine, A?.shop?.mine); }
  if (cur.score != null) { set('k3', cur.score, v => Math.round(v) + ' / 100', after ? 'good' : (cur.score < 70 ? 'bad' : '')); delta('k3d', B.score, A?.score); }
  if (cur.words != null) { set('k4', cur.words, v => '≈' + Math.round(v), after ? 'good' : ''); delta('k4d', B.words, A?.words); }
  // right card
  if (S.you?.checks) renderWhy();
  $('#fixTitle').textContent = after ? 'What HighFive fixed' : 'Why AI skips you';
  $('#fixBody').hidden = !after; $('#optimizeBtn').hidden = !!A && after;
  if (A && !after) $('#optimizeBtn').innerHTML = 'See it with the fixes <b>→</b>';
  // shoppers
  if (cur.shop) renderShoppers(cur.shop, after ? A.sites : S.sites);
  $('#shopMeta').textContent = after ? 'reading your page with the fixes' : 'reading the live pages';
  renderCompare();
}
$('#optimizeBtn').onclick = async () => { if (S.A) return setMode('after'); await optimize(); };

// ---------- FOUND ----------
async function runRank(you) {
  $('#rankProg').className = 'progressTop'; $('#rankProg i').style.width = '0';
  let job = await api.rankStart({ question: S.question, you, total: S.n }).catch(e => ({ status: 'error', error: String(e.message || e) }));
  while (job.status === 'running') { renderRank(job); await sleep(700); job = await api.rankPoll(job.id); }
  S.rank = job;
  const fb = FALLBACK[host(you)] || [];
  if (job.status === 'error') {
    $('#rankProg').className = 'progressTop done';
    $('#board').innerHTML = `<li class="locked" style="display:block">We couldn't ask AI right now (${esc(String(job.error).slice(0, 100))}).${fb.length ? '<br>Comparing with example competitors instead: <b>' + esc(fb.join(', ')) + '</b>' : ''}</li>`;
    $('#rankMeta').textContent = 'not measured';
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
  $('#rankMeta').textContent = j.status === 'running' ? `asking AI… ${j.done}/${j.total}` : `${got} AI answers · live web search${j.mode === 'mock' ? ' · MOCK' : ''}`;
  S.B.found = y.mentionRate || 0; S.B.foundN = got; render();
  const top = j.top5 || [];
  const max = Math.max(0.01, ...top.map(r => r.mentionRate), y.mentionRate || 0);
  const row = (r, i, you) => `<li class="${you ? 'you' : ''}" style="animation-delay:${i * 50}ms"><span class="n">${you ? (r.rank ? '#' + r.rank : '–') : i + 1}</span>
    <span class="nm"><b>${esc(you ? host(r.domain) : r.name)}</b><small>${esc(r.domain)}${r.topRate ? ` · first pick ${pct(r.topRate)}` : ''}</small></span>
    <span class="bar2"><i style="width:${(r.mentionRate / max) * 100}%"></i></span><span class="pct">${pct(r.mentionRate)}</span></li>`;
  $('#board').innerHTML = top.map((r, i) => row(r, i)).join('') + '<li class="sep"></li>' + row(y, 6, true);
  renderChart(top, y, j.status === 'running');
  const qs = j.questions || [];
  $('#qList').innerHTML = qs.length ? `<summary>Questions AI was asked (${qs.length})</summary><ol>${qs.map(q => `<li>${esc(q)}</li>`).join('')}</ol>` : '';
}
const fav = d => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=64`;
// Best icon for a domain: the icon the site declares, then common paths, then Google's favicon service.
function iconsFor(d) {
  const site = S.sites?.find(s => host(s.host) === host(d)) || (S.you && host(S.you.host) === host(d) ? S.you : null);
  const h = host(d);
  return [site?.icon, `https://${h}/apple-touch-icon.png`, `https://${h}/favicon.svg`, `https://${h}/favicon.ico`, fav(h)].filter(Boolean);
}
function iconImg(d, cls = '') {
  const list = iconsFor(d);
  return `<img class="${cls}" src="${esc(list[0])}" data-alt="${esc(list.slice(1).join('|'))}" alt="" loading="lazy" onerror="iconNext(this)">`;
}
window.iconNext = img => { const rest = (img.dataset.alt || '').split('|').filter(Boolean); if (!rest.length) { const av = img.closest('#avatar'); if (av) { av.classList.remove('img'); av.textContent = (S.you?.host || '?').replace(/^www\./, '')[0].toUpperCase(); return; } img.style.visibility = 'hidden'; return; } img.dataset.alt = rest.slice(1).join('|'); img.src = rest[0]; };
// AI ranking as columns: hover for details, click a competitor to compare, switch Mentions / First pick
S.metric = 'mentionRate'; S.sel = null;
function renderChart(top, y, running) {
  S.chartData = { top, y, running };
  const m = S.metric;
  const cols = [...top.slice(0, 5).map((r, i) => ({ ...r, you: false, i })), { ...y, name: host(y.domain), you: true, i: 5 }];
  const max = Math.max(0.2, ...cols.map(c => c[m] || 0));
  const el = $('#chart'); const first = !el.querySelector('.col');
  el.innerHTML = `<div class="ctabs"><button data-m="mentionRate" class="${m === 'mentionRate' ? 'on' : ''}">Mentioned</button><button data-m="topRate" class="${m === 'topRate' ? 'on' : ''}">Picked first</button></div>` +
    cols.map(c => {
      const v = c[m] || 0, h = Math.max(v ? 6 : 0, v / max * 100);
      const site = S.sites?.find(s => host(s.host) === host(c.domain));
      const tip = c.you && !c.mentionRate ? `Not in any of the ${S.B.foundN || ''} AI answers` :
        `In ${pct(c.mentionRate)} of AI answers · first pick in ${pct(c.topRate)}${c.avgPos ? ` · avg position ${c.avgPos}` : ''}${site ? ` · ready for AI ${site.score}/100` : ''}`;
      return `<div class="col c${c.i} ${c.you ? 'you' : ''} ${S.sel === c.domain ? 'sel' : ''}" data-d="${esc(c.domain)}" tabindex="0">
        <div class="tip">${esc(tip)}${!c.you && site ? '<br><b>Click to compare</b>' : ''}</div>
        <div class="val">${c.you && !v ? (running ? '…' : (m === 'mentionRate' ? 'Not mentioned' : '0%')) : pct(v)}</div>
        <div class="cbar"><i style="--h:${h}%;animation-delay:${first ? c.i * 90 : 0}ms"></i>${c.you && !v && !running ? '<span class="zero"></span>' : ''}</div>
        ${iconImg(c.domain)}
        <div class="nm">${esc(c.you ? 'You' : c.name)}</div>
        <div class="rk">${c.you ? (c.rank ? '#' + c.rank : 'not ranked') : '#' + (c.i + 1)}</div></div>`;
    }).join('') + `<div class="compare" id="compare"></div>`;
  $$('#chart .ctabs button').forEach(b => b.onclick = () => { S.metric = b.dataset.m; const d = S.chartData; renderChart(d.top, d.y, d.running); });
  $$('#chart .col').forEach(c => c.onclick = () => { if (c.classList.contains('you')) return; S.sel = S.sel === c.dataset.d ? null : c.dataset.d; const d = S.chartData; renderChart(d.top, d.y, d.running); });
  renderCompare();
}
function renderCompare() {
  const box = $('#compare'); if (!box) return;
  const them = S.sel && S.sites?.find(s => host(s.host) === host(S.sel));
  if (!S.sel) { box.innerHTML = S.sites?.length > 1 ? '<span class="hintc">Tap a competitor to see what they have that you don\'t.</span>' : ''; return; }
  if (!them) { box.innerHTML = `<span class="hintc">We couldn't read ${esc(S.sel)}, so there's nothing to compare.</span>`; return; }
  const youSite = S.mode === 'after' && S.fixed ? S.fixed : S.you;
  const mine = Object.fromEntries(youSite.checks.map(c => [c.id, c.ok]));
  const has = them.checks.filter(c => c.ok && !mine[c.id]).map(c => (PLAIN[c.id]?.good || c.label));
  box.innerHTML = `<div class="cmp">${iconImg(them.host, 'ci')}<div><b>${esc(host(them.host))}</b> is ready for AI: ${them.score}/100 · you: ${youSite.score}/100</div></div>` +
    (has.length ? `<div class="cmpl"><span>They have it, you don't:</span>${has.map(t => `<em>${esc(t)}</em>`).join('')}</div>` : `<div class="cmpl"><span>You match them on every check.</span></div>`);
}

// ---------- CHOSEN ----------
async function runShelf(side, sites, run) {
  const hands = $('#hands' + side), list = $('#agents' + side);
  if ((side === 'L') === (S.mode === 'before') || side === 'R') $('#shoppers').innerHTML = Array.from({ length: 5 }, () => '<div class="shop wait"></div>').join('');
  setHands(hands, 0, false); list.innerHTML = '';
  const out = await api.agents({ question: S.question, label: run.label, kind: run.kind, sites: sites.map(s => ({ id: s.id, name: s.host, agentView: s.agentView, checks: s.checks })) }).catch(e => ({ results: [], error: String(e) }));
  const res = out.results || []; const mine = res.filter(r => r.choice === 'you').length;
  if (!res.length) toast('The AI shoppers did not answer: ' + String(out.error || '').slice(0, 80));
  setHands(hands, mine, true, res.length);
  list.innerHTML = res.map(r => `<div class="agent"><span class="e">${r.persona.emoji}</span><div class="t"><b>${esc(r.persona.name)}</b><div class="p ${r.choice === 'you' ? 'me' : ''}">picked ${esc(pickName(r, sites))}</div><div class="why">${esc((r.reasons || []).join(' · '))}</div></div></div>`).join('');
  S.runs.push({ ...run, picked: mine, total: res.length, score: sites.find(s => s.you)?.score, mode: out.mode, model: out.model, at: Date.now() });
  renderRuns();
  return { res, mine };
}
const pickName = (r, sites) => r.choice === 'none' ? 'nobody' : r.choice === 'you' ? 'you' : (sites.find(s => s.id === r.choice)?.host || r.choice);
function setHands(el, n, final, total = 5) {
  el.innerHTML = Array.from({ length: 5 }, (_, i) => `<div class="slot ${i < n ? 'hit' : ''}">✋</div>`).join('') + `<div class="lbl"><strong>${n} / ${total}</strong><span>${final ? 'picked you' : 'deciding…'}</span></div>`;
}
function renderShoppers(shop, sites) {
  $('#shoppers').innerHTML = shop.res.map((r, i) => {
    const miss = r.choice !== 'you' && r.missing?.you;
    return `<div class="shop ${r.choice === 'you' ? 'me' : ''}" style="animation:pop .4s ${i * 70}ms both"><span class="e">${r.persona.emoji}</span><b>${esc(r.persona.name)}</b>
      <div class="p">${r.choice !== 'none' ? iconImg(r.choice === 'you' ? S.you.host : (sites.find(s => s.id === r.choice)?.host || '')) : ''}picked ${esc(pickName(r, sites))}</div><q>${esc((r.reasons || [])[0] || '')}</q>${miss ? `<div class="miss">Why not you: ${esc(r.missing.you)}</div>` : ''}</div>`;
  }).join('');
}

// ---------- WHY (plain language) ----------
const PLAIN = {
  readable: { bad: w => w ? `AI can only read about ${w} words of your homepage` : "AI can't read any words on your homepage", good: 'AI can read your homepage', why: 'Most AI tools read the raw page and skip anything that loads with code later.' },
  title: { bad: () => "Your page title doesn't say what you do", good: 'Your page title says what you do', why: 'The title is the first thing AI uses to decide what you are.' },
  description: { bad: () => 'No short summary of your business', good: 'Has a short summary AI can quote', why: 'A one-line summary is what AI quotes when it recommends you.' },
  h1: { bad: () => 'No clear main headline', good: 'Clear main headline', why: 'Tells AI your main promise in one line.' },
  jsonld: { bad: () => 'No fact sheet for AI', good: 'Has a fact sheet for AI', why: 'Name, category and price in a format AI reads instantly.' },
  entity: { bad: () => "AI can't tell what kind of business you are", good: 'Says what kind of business you are', why: 'So AI can match you to "find me a tool that…" questions.' },
  faq: { bad: () => "Doesn't answer your customers' questions", good: "Answers your customers' questions", why: 'AI picks pages that answer the exact question it was asked.' },
  offer: { bad: () => 'No price or offer on the page', good: 'Shows a price or offer', why: 'AI shoppers compare cost. No price means "not enough info".' },
  bots: { bad: () => 'Some AI tools are blocked from your site', good: 'AI tools are allowed in', why: "If ChatGPT's crawler is blocked, it can't read you at all." },
  llms: { bad: () => 'No intro written for AI', good: 'Has an intro written for AI', why: 'A short plain-text file (llms.txt) that tells AI what you do.' },
  sitemap: { bad: () => 'No map of your pages', good: 'Has a map of your pages', why: 'Helps AI find every page.' },
};
function renderWhy() {
  const after = S.mode === 'after' && S.A;
  const site = after ? S.fixed : S.you; if (!site?.checks) return;
  const before = Object.fromEntries(S.you.checks.map(c => [c.id, c.ok]));
  const comps = S.sites.filter(s => !s.you), w = words(S.you);
  const failed = site.checks.filter(c => !c.ok).sort((a, b) => b.weight - a.weight);
  const fixedNow = after ? site.checks.filter(c => c.ok && !before[c.id]) : [];
  const li = (c, i) => {
    const p = PLAIN[c.id] || { bad: () => c.label, good: c.label, why: c.why };
    if (c.ok) return `<li class="ok fixed" style="animation-delay:${i * 40}ms"><span class="ic">✓</span><div><b>${esc(p.good)}</b></div></li>`;
    const n = comps.filter(s => s.checks?.find(x => x.id === c.id)?.ok).length;
    return `<li style="animation-delay:${i * 40}ms"><span class="ic">!</span><div><b>${esc(p.bad(w))}</b><p>${esc(p.why)}${comps.length ? ` ${n} of your ${comps.length} competitors get this right.` : ''}</p></div></li>`;
  };
  $('#whyList').innerHTML = after ? fixedNow.map(li).join('') + failed.map((c, i) => li(c, i + fixedNow.length)).join('') : failed.slice(0, 5).map(li).join('') || '<li class="ok"><span class="ic">✓</span><div><b>Your page is in great shape for AI</b></div></li>';
  $('#fixMeta').textContent = after ? `${fixedNow.length} fixed${failed.length ? ` · ${failed.length} left` : ''}` : `${failed.length} issues`;
}

// ---------- OPTIMIZE ----------
async function optimize() {
  if (S.optimizing || !S.you) return; S.optimizing = true;
  const b = $('#optimizeBtn'); b.disabled = true; b.innerHTML = 'Writing your fixes…';
  const gaps = (S.you.checks || []).filter(c => !c.ok).map(c => c.label).join('; ');
  try { S.rawFixes = await api.fixes({ scan: S.you, question: S.question, competitorGaps: gaps }); }
  catch (e) { toast('Could not write fixes: ' + String(e.message || e).slice(0, 80)); S.optimizing = false; b.disabled = false; b.innerHTML = 'Fix my site <b>→</b>'; return; }
  buildFacts(); renderFixCards(); renderFixTabs();
  b.innerHTML = 'Testing with 5 AI shoppers…';
  await retest('With fixes');
  S.optimizing = false; b.disabled = false;
}
async function retest(label = 'With fixes') {
  if (S.replay && label === 'With fixes') { const lastAfter = [...S.replay.agents].reverse().find(a => a.kind === 'preview'); if (lastAfter) { S.facts = { ...lastAfter.facts }; label = lastAfter.label; } }
  S.fixes = applyFacts(S.rawFixes || {});
  const fixed = withFixes(S.you, S.fixes); S.fixed = fixed;
  renderCrawl('R', fixed, S.you.agentView);
  $('#scoreDelta').textContent = `readiness ${S.you.score} → ${fixed.score}`;
  const sites = S.sites.map(s => s.you ? fixed : s);
  S.A = { score: fixed.score, words: words(fixed), sites, shop: S.A?.shop };
  setMode('after');
  const shop = await runShelf('R', sites, { label, kind: 'preview' });
  S.A.shop = shop; render(true);
  const left = (Object.values(S.fixes).filter(v => typeof v === 'string').join(' ').match(/\[CONFIRM/g) || []).length;
  $('#confirmLeft').textContent = left ? `${left} facts still to fill in` : 'all facts filled in';
  saveRecording();
  if (shop.mine === 5) celebrate();
}
$('#rerun').onclick = () => { toast('Re-testing with your answers…'); retest('With your answers'); };
$('#rescan').onclick = async () => {
  toast('Reading ' + S.you.host + ' again…');
  const live = { ...(await api.scan(S.you.url)), id: 'you', you: true };
  renderCrawl('R', live, S.you.agentView);
  const sites = S.sites.map(s => s.you ? live : s);
  S.fixed = live; S.A = { score: live.score, words: words(live), sites, shop: S.A?.shop };
  setMode('after');
  S.A.shop = await runShelf('R', sites, { label: 'After · live', kind: 'live' }); render(true);
};

function applyFacts(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string' ? v.replace(/\[CONFIRM:\s*([^\]]*)\]/g, (m, q) => (S.facts[q.trim()] || '').trim() || m) : v;
  return out;
}
function friendly(q) {
  if (/Application/.test(q)) return 'What kind of app is it? (e.g. Business, Education, Multimedia)';
  if (/^\$?0$/.test(q)) return 'Price in US dollars (type 0 if it is free)';
  return q.charAt(0).toUpperCase() + q.slice(1);
}
function buildFacts() {
  const qs = [...new Set(Object.values(S.rawFixes).filter(v => typeof v === 'string').flatMap(v => [...v.matchAll(/\[CONFIRM:\s*([^\]]*)\]/g)].map(m => m[1].trim())))];
  $('#facts').innerHTML = qs.length ? `<h4>A few facts only you know</h4><p>We never guess facts about your business. Fill these in, then re-test.</p>` +
    qs.map(q => `<label class="fact"><span>${esc(friendly(q))}</span><input data-q="${esc(q)}" value="${esc(S.facts[q] || '')}" placeholder="Type the answer"></label>`).join('') : '';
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
  $('#fixCards').innerHTML = cards.map((c, i) => `<li style="animation-delay:${i * 60}ms"><span class="ic">${i + 1}</span><div><b>${esc(c.t)}</b><p>${esc(c.p)}</p></div><button data-tab="${c.tab}">Copy for my developer</button></li>`).join('');
  $$('#fixCards button').forEach(b => b.onclick = () => {
    const c = FIXCARD.find(x => x.tab === b.dataset.tab);
    navigator.clipboard.writeText(`${c.t}\n${c.where}\n\n${S.fixes[c.tab]}`).then(() => { toast('Copied. Send it to whoever runs your website'); b.textContent = 'Copied ✓'; });
  });
}

function celebrate() {
  const t = $('#k2').getBoundingClientRect(), st = $('#stage').getBoundingClientRect();
  for (let i = 0; i < 12; i++) {
    const b = document.createElement('div'); b.className = 'burst'; b.textContent = i % 3 ? '✋' : '✦';
    b.style.left = (t.left - st.left + 30) + 'px'; b.style.top = (t.top - st.top + $('#stage').scrollTop) + 'px';
    b.style.setProperty('--dx', (Math.cos(i / 12 * 6.28) * (90 + Math.random() * 60)) + 'px');
    b.style.setProperty('--dy', (Math.sin(i / 12 * 6.28) * (70 + Math.random() * 50)) + 'px');
    b.style.setProperty('--r', (Math.random() * 60 - 30) + 'deg'); b.style.animationDelay = (i * 25) + 'ms';
    $('#stage').appendChild(b); setTimeout(() => b.remove(), 1500);
  }
  toast('High five! All 5 AI shoppers pick you');
}

// ---------- logs drawer ----------
$('#logsBtn').onclick = () => $('#sheet').classList.add('open');
$('#sheetClose').onclick = () => $('#sheet').classList.remove('open');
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
  const tabs = FIX_TABS.filter(t => S.fixes[t.id]); if (!tabs.length) return;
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
$('#saveBtn').onclick = downloadRecording;

// ---------- Download fixes as a .zip for whoever runs the website (built in the browser, no AI call) ----------
function crc32(b) { let c, t = crc32.t || (crc32.t = Array.from({ length: 256 }, (_, n) => { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; })); let x = 0xFFFFFFFF; for (const v of b) x = t[(x ^ v) & 255] ^ (x >>> 8); return (x ^ 0xFFFFFFFF) >>> 0; }
function makeZip(files) {
  const enc = new TextEncoder(), parts = [], dir = []; let off = 0;
  const u16 = n => [n & 255, n >> 8 & 255], u32 = n => [n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24 & 255];
  for (const [name, text] of files) {
    const nb = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const head = [...u32(0x04034b50), ...u16(20), 0, 0, 0, 0, 0, 0, 0, 0, ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nb.length), 0, 0];
    parts.push(new Uint8Array(head), nb, data);
    dir.push(new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), 0, 0, 0, 0, 0, 0, 0, 0, ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nb.length), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u32(off)]), nb);
    off += head.length + nb.length + data.length;
  }
  const size = dir.reduce((s, p) => s + p.length, 0);
  return new Blob([...parts, ...dir, new Uint8Array([...u32(0x06054b50), 0, 0, 0, 0, ...u16(files.length), ...u16(files.length), ...u32(size), ...u32(off), 0, 0])], { type: 'application/zip' });
}
function downloadFixes() {
  if (!S.fixes) return toast('Click "Fix my site" first');
  const f = S.fixes, h = host(S.you.host);
  const head = [f.title, f.meta, f.jsonld].filter(Boolean).join('\n\n');
  const files = [
    ['README.txt', `HighFive fixes for ${h}\nQuestion: "${S.question}"\n\n1. head-snippet.html  → paste inside <head> on your homepage\n2. faq-section.html   → add to your homepage as visible text (in the HTML itself, not loaded by JavaScript)\n3. llms.txt           → upload to ${h}/llms.txt\n${f.robots ? '4. robots-additions.txt → add these lines to ' + h + '/robots.txt\n' : ''}\nReplace anything still marked [CONFIRM: …] with a real fact before you publish.\nThen open HighFive and click "I updated my site → check again".\n`],
    head && ['head-snippet.html', head], f.faqHtml && ['faq-section.html', f.faqHtml], f.llms && ['llms.txt', f.llms], f.robots && ['robots-additions.txt', f.robots],
  ].filter(Boolean);
  const a = document.createElement('a'); a.href = URL.createObjectURL(makeZip(files)); a.download = `highfive-fixes-${h}.zip`; a.click();
  toast('Downloaded. Send the zip to whoever runs your website');
}
$('#zipBtn').onclick = downloadFixes;
