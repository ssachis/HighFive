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

// ---------- brief ----------
$$('#size button').forEach(b => b.onclick = () => { $$('#size button').forEach(x => x.classList.remove('on')); b.classList.add('on'); S.n = +b.dataset.n; });
$$('.presets button').forEach(b => b.onclick = () => { $('#you').value = b.dataset.you; $('#question').value = b.dataset.q; });

$('#form').onsubmit = async e => {
  e.preventDefault();
  S.question = $('#question').value.trim();
  const youInput = $('#you').value.trim();
  S.runs = []; S.fixes = null; S.sites = [];
  resetRight(); $('#proof').hidden = true;
  $('#work').hidden = false;
  setTimeout(() => $('#work').scrollIntoView({ behavior: 'smooth' }), 80);
  $('#form .go').disabled = true;

  const youScanP = api.scan(youInput);
  const comps = await runRank(youInput);
  const youScan = await youScanP;
  S.you = { ...youScan, id: 'you', you: true };
  renderCrawl('L', S.you);
  const compScans = await Promise.all(comps.map((d, i) => api.scan(d).then(s => ({ ...s, id: 'c' + (i + 1) }))));
  S.sites = [S.you, ...compScans.filter(s => s.fetched)];
  const unreadable = compScans.filter(s => !s.fetched).map(s => s.host);
  if (unreadable.length) toast(`Couldn't read ${unreadable.join(', ')}. Skipped`);
  renderMatrix(); renderGaps();
  await runShelf('L', S.sites, { label: 'Before', kind: 'live' });
  $('#optimize').disabled = false;
  $('#form .go').disabled = false;
};

// ---------- RANK (found) ----------
async function runRank(you) {
  const card = $('#rankCard'); card.classList.remove('lockedc');
  $('#rankBig').innerHTML = `<strong>…</strong><span>asking AI with live web search</span>`;
  $('#board').innerHTML = ''; $('#rankProg').className = 'progress'; $('#rankProg i').style.width = '0';
  let job = await api.rankStart({ question: S.question, you, total: S.n }).catch(e => ({ status: 'error', error: String(e.message || e) }));
  while (job.status === 'running') {
    renderRank(job); await sleep(700);
    job = await api.rankPoll(job.id);
  }
  S.rank = job;
  if (job.status === 'error') {
    $('#rankProg').className = 'progress done';
    const fb = FALLBACK[you.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]] || [];
    $('#rankBig').innerHTML = '';
    $('#board').innerHTML = `<li class="locked" style="display:block">${esc(job.error)}<br><br>${fb.length ? 'Using example competitors for now: <b>' + esc(fb.join(', ')) + '</b>' : 'No competitors to compare yet.'}</li>`;
    $('#rankMeta').textContent = 'not measured';
    return fb;
  }
  renderRank(job);
  if (job.done && job.failed === job.done) {
    $('#board').insertAdjacentHTML('afterbegin', `<li class="locked" style="display:block;margin-bottom:8px">Every AI call failed: ${esc(job.lastError || 'unknown error')}</li>`);
    toast('Rank failed: check your API key or quota');
  } else if (job.failed) toast(`${job.failed} of ${job.done} AI answers failed: ${String(job.lastError || '').slice(0, 80)}`);
  return job.top5.length ? job.top5.map(r => r.domain) : (FALLBACK[you.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]] || []);
}

function renderRank(j) {
  $('#rankProg i').style.width = (j.total ? (j.done / j.total) * 100 : 0) + '%';
  if (j.status === 'done') $('#rankProg').className = 'progress done';
  $('#rankMeta').textContent = `${j.done}/${j.total} answers${j.failed ? ` · ${j.failed} failed` : ''}${j.mode === 'mock' ? ' · MOCK' : ''}`;
  const y = j.you || {};
  const absent = !y.mentionRate;
  const got = j.answered ?? Math.max(0, (j.done || 0) - (j.failed || 0));
  $('#rankBig').innerHTML = absent
    ? `<strong class="bad">0%</strong><span>of ${got} AI answers mention you. ${j.done ? 'AI recommends these instead:' : ''}</span>`
    : `<strong>${pct(y.mentionRate)}</strong><span>of ${got} AI answers mention you${y.rank ? ` · #${y.rank} overall` : ''}</span>`;
  const max = Math.max(0.01, ...(j.top5 || []).map(r => r.mentionRate), y.mentionRate || 0);
  const row = (r, i, you) => `<li class="${you ? 'you' : ''}"><span class="n">${you ? (r.rank ? '#' + r.rank : '–') : i + 1}</span>
    <span class="nm"><b>${esc(you ? 'You' : r.name)}</b><small>${esc(r.domain)}${r.topRate ? ` · top pick ${pct(r.topRate)}` : ''}</small></span>
    <span class="bar2"><i style="width:${(r.mentionRate / max) * 100}%"></i></span><span class="pct">${pct(r.mentionRate)}</span></li>`;
  $('#board').innerHTML = (j.top5 || []).map((r, i) => row(r, i)).join('') + '<li class="sep"></li>' + row(y, 0, true);
}

// ---------- CRAWL ----------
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
function renderGaps() {
  const you = S.you; const comps = S.sites.filter(s => !s.you);
  const items = (you.checks || []).filter(c => !c.ok).sort((a, b) => b.weight - a.weight).map(c => {
    const n = comps.filter(s => s.checks?.find(x => x.id === c.id)?.ok).length;
    return `<li><div>${esc(c.label)}<small>${esc(c.why)}${n ? ` ${n} of your ${comps.length} competitors have this.` : ''}</small></div></li>`;
  });
 const more = items.length > 6 ? `<li><div><small>+ ${items.length - 6} smaller fixes</small></div></li>` : '';
  $('#gapList').innerHTML = items.slice(0, 6).join('') + more || '<li><div>No gaps found. Your page is in great shape</div></li>';
}

// ---------- CHOSEN (5 shoppers) ----------
async function runShelf(side, sites, run) {
  const hands = $('#hands' + side), list = $('#agents' + side);
  setHands(hands, 0, false);
  list.innerHTML = Array.from({ length: 5 }, () => '<div class="agent wait">.</div>').join('');
  const out = await api.agents({ question: S.question, label: run.label, kind: run.kind, sites: sites.map(s => ({ id: s.id, name: s.host, agentView: s.agentView, checks: s.checks })) }).catch(e => ({ results: [], error: String(e) }));
  const res = out.results || []; let mine = 0;
  for (let i = 0; i < res.length; i++) {
    await sleep(380); const r = res[i];
    if (r.choice === 'you') mine++;
    setHands(hands, mine, false);
    const name = r.choice === 'none' ? 'nobody' : r.choice === 'you' ? 'you' : (sites.find(s => s.id === r.choice)?.host || r.choice);
    const miss = r.choice !== 'you' && r.missing?.you;
    list.children[i].outerHTML = `<div class="agent"><span class="e">${r.persona.emoji}</span><div class="t"><b>${esc(r.persona.name)}</b>
      <div class="p ${r.choice === 'you' ? 'me' : ''}">picked ${esc(name)}${r.confidence ? ' · ' + r.confidence + '%' : ''}</div>
      <div class="why">${esc((r.reasons || [])[0] || '')}</div>${miss ? `<div class="miss">Why not you: ${esc(r.missing.you)}</div>` : ''}</div></div>`;
  }
  setHands(hands, mine, true, res.length);
  S.runs.push({ ...run, picked: mine, total: res.length, score: sites.find(s => s.you)?.score, mode: out.mode, model: out.model, at: Date.now() });
  renderRuns();
  return mine;
}
function setHands(el, n, final, total = 5) {
  el.classList.toggle('five', final && n === 5);
  el.innerHTML = Array.from({ length: 5 }, (_, i) => `<div class="slot ${i < n ? 'hit' : ''}">✋</div>`).join('') +
    `<div class="lbl"><strong>${n} / ${total}</strong><span>${final ? (n === 0 ? 'picked you' : n === 5 ? 'picked you' : 'picked you') : 'deciding…'}</span></div>`;
}

// ---------- OPTIMIZE ----------
function resetRight() {
  $('#emptyR').hidden = false; $('#afterR').hidden = true; $('#optimize').disabled = true;
  $('#rightPill').textContent = 'After · preview'; $('#rightPill').className = 'pill blue';
  $('#gapList').innerHTML = '<li><div>Reading your site…</div></li>';
}
$('#optimize').onclick = async () => {
  const b = $('#optimize'); b.disabled = true; b.innerHTML = 'Writing your fixes…';
  const gaps = $$('.matrix tr.gap td:first-child').map(x => x.textContent).join('; ');
  S.fixes = await api.fixes({ scan: S.you, question: S.question, competitorGaps: gaps });
  b.innerHTML = 'Optimize my site <b>→</b>';
  $('#emptyR').hidden = true; $('#afterR').hidden = false;
  renderFixTabs();
  await retest();
};
async function retest() {
  saveFix();
  const fixed = withFixes(S.you, S.fixes);
  renderCrawl('R', fixed, S.you.agentView);
  const d = fixed.score - S.you.score;
  $('#scoreDelta').innerHTML = `readiness ${S.you.score} → <span class="delta">${fixed.score}</span>${d > 0 ? ` (+${d})` : ''}`;
  const left = (Object.values(S.fixes).filter(v => typeof v === 'string').join(' ').match(/\[CONFIRM/g) || []).length;
  $('#confirmLeft').textContent = left ? `${left} [CONFIRM] to fill in` : 'all facts confirmed';
  await runShelf('R', S.sites.map(s => s.you ? fixed : s), { label: 'Preview', kind: 'preview' });
}
$('#rerun').onclick = retest;
$('#rescan').onclick = async () => {
  toast('Re-reading ' + S.you.host + ' live…');
  const fresh = await api.scan(S.you.url);
  const live = { ...fresh, id: 'you', you: true };
  $('#rightPill').textContent = 'After · live'; $('#rightPill').className = 'pill green';
  renderCrawl('R', live, S.you.agentView);
  $('#scoreDelta').innerHTML = `readiness ${S.you.score} → <span class="delta">${live.score}</span> (live)`;
  await runShelf('R', S.sites.map(s => s.you ? live : s), { label: 'After', kind: 'live' });
};

const FIX_TABS = [
  { id: 'jsonld', label: 'Structured data', where: 'Paste inside <head> on your homepage.' },
  { id: 'faqHtml', label: 'FAQ', where: 'Add to your homepage as visible text.' },
  { id: 'llms', label: 'llms.txt', where: 'Save as yoursite.com/llms.txt' },
  { id: 'robots', label: 'robots.txt', where: 'Add to yoursite.com/robots.txt so AI crawlers can read you.' },
  { id: 'title', label: 'Title', where: 'Replace the <title> in <head>.' },
  { id: 'meta', label: 'Description', where: 'Paste inside <head>.' },
];
function renderFixTabs() {
  const tabs = FIX_TABS.filter(t => S.fixes[t.id]);
  if (!tabs.some(t => t.id === S.fixTab)) S.fixTab = tabs[0].id;
  $('#fixTabs').innerHTML = tabs.map(t => `<button data-t="${t.id}" class="${t.id === S.fixTab ? 'on' : ''}">${t.label}</button>`).join('');
  $$('#fixTabs button').forEach(b => b.onclick = () => { saveFix(); S.fixTab = b.dataset.t; renderFixTabs(); });
  $('#fixText').value = S.fixes[S.fixTab];
  $('#fixWhere').textContent = FIX_TABS.find(t => t.id === S.fixTab).where + ' Replace every [CONFIRM: …] with a real fact first.';
}
function saveFix() { if (S.fixes && $('#fixText').value) S.fixes[S.fixTab] = $('#fixText').value; }
$('#fixText').oninput = saveFix;
$('#copyFix').onclick = () => navigator.clipboard.writeText($('#fixText').value).then(() => toast('Copied'));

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
  return { ...site, agentView: v, checks, blockedBots: [], score: checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0) };
}

// ---------- PROOF ----------
function renderRuns() {
  $('#proof').hidden = S.runs.length < 2;
  $('#runs').innerHTML = S.runs.slice(-6).map(r => `<div class="run"><div class="lbl ${r.kind}">${esc(r.label)} · ${r.kind === 'preview' ? 'not live' : 'live'}</div>
    <div class="big">${r.picked}<small> / ${r.total} picked you</small></div>
    <div class="meta2">Readiness ${r.score ?? '–'}/100 · ${r.mode === 'llm' ? esc(r.model) : 'offline agents'}</div></div>`).join('');
}
$('#copyReport').onclick = () => {
  const r = S.runs, a = r[0], b = r[r.length - 1], y = S.rank?.you;
  const txt = `✋ HighFive weekly report: ${S.you?.host}\nQuestion: "${S.question}"\n\nFound: ${y ? pct(y.mentionRate) : 'n/a'} of ${S.rank?.done || 0} AI answers mention you` +
    (S.rank?.top5?.length ? `\nAI recommends instead: ${S.rank.top5.map(x => `${x.name} (${pct(x.mentionRate)})`).join(', ')}` : '') +
    `\nChosen by 5 AI shoppers: ${a?.picked}/5 → ${b?.picked}/5 (${b?.label})\nReadiness: ${a?.score} → ${b?.score}/100\n\nNext check: in 7 days (same questions, after re-crawl).`;
  navigator.clipboard.writeText(txt).then(() => toast('Copied. Paste into Oasis or Slack'));
};

// ---------- drag to compare ----------
(() => {
  const split = $('#split'), h = $('#handle'); let drag = false;
  h.addEventListener('pointerdown', e => { drag = true; h.setPointerCapture(e.pointerId); });
  h.addEventListener('pointermove', e => {
    if (!drag) return; const r = split.getBoundingClientRect();
    const p = Math.min(72, Math.max(28, ((e.clientX - r.left) / r.width) * 100));
    split.style.setProperty('--l', p + '%');
  });
  h.addEventListener('pointerup', () => drag = false);
  h.addEventListener('dblclick', () => split.style.setProperty('--l', '50%'));
})();
