// HighFive front end. Plain JS, no build step.
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const state = { question: '', sites: [], runs: [], fixes: null, fixTab: 'jsonld', status: null };
const store = {
  load() { try { return JSON.parse(localStorage.getItem('highfive.runs') || '[]'); } catch { return []; } },
  save() { try { localStorage.setItem('highfive.runs', JSON.stringify(state.runs.slice(-12))); } catch {} },
};

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2200); }

// ---------- backend: prototype server or Base44 ----------
// <meta name="base44-app-id"> set → call the Base44 backend functions (base44/functions/*).
// Empty → call the prototype's /api routes (node server.js). Same inputs and outputs either way.
const B44_APP_ID = document.querySelector('meta[name="base44-app-id"]')?.content.trim() || '';
let b44client = null;
async function b44() {
  if (!b44client) { const { createClient } = await import('https://esm.sh/@base44/sdk'); b44client = createClient({ appId: B44_APP_ID }); }
  return b44client;
}
async function invoke(name, body) {
  const r = await (await b44()).functions.invoke(name, body);
  const out = r && r.data !== undefined ? r.data : r;
  if (out && out.error && !out.results && !out.checks && !out.jsonld) throw new Error(out.error);
  return out;
}

// ---------- status ----------
(B44_APP_ID ? Promise.resolve({ provider: 'base44', model: 'Base44 InvokeLLM' }) : fetch('/api/status').then(r => r.json())).then(s => {
  state.status = s;
  const m = $('#mode');
  if (s.provider === 'offline') { m.textContent = 'offline agents (rule-based)'; m.title = 'Add OPENAI_API_KEY or ANTHROPIC_API_KEY to .env for real LLM agents'; }
  else { m.textContent = `live agents · ${s.model}`; m.classList.add('live'); }
}).catch(() => { $('#mode').textContent = 'server not running'; });

// ---------- step nav ----------
const ORDER = ['ask', 'shelf', 'compare', 'fix', 'prove'];
function unlock(step) {
  const sec = $('#' + step); sec.hidden = false;
  $$('#steps a').forEach(a => {
    const i = ORDER.indexOf(a.dataset.step);
    a.classList.toggle('locked', $('#' + a.dataset.step).hidden);
    a.classList.toggle('on', a.dataset.step === step);
    a.classList.toggle('done', i < ORDER.indexOf(step));
  });
  setTimeout(() => sec.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
}
$$('#steps a').forEach(a => a.onclick = () => { const s = $('#' + a.dataset.step); if (!s.hidden) unlock(a.dataset.step); });
$$('[data-goto]').forEach(b => b.onclick = () => unlock(b.dataset.goto));
$$('#steps a').forEach(a => { if (a.dataset.step !== 'ask') a.classList.add('locked'); });

// ---------- api ----------
const api = B44_APP_ID ? {
  scan: url => invoke('scanSite', { url }),
  agents: body => invoke('runAgents', body),
  fixes: body => invoke('makeFixes', body),
} : {
  scan: url => fetch('/api/scan?url=' + encodeURIComponent(url)).then(r => r.json()),
  agents: body => fetch('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()),
  fixes: body => fetch('/api/fixes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()),
};
const agentPayload = sites => ({ question: state.question, sites: sites.map(s => ({ id: s.id, name: s.host, agentView: s.agentView, checks: s.checks })) });

// ---------- 1. ask ----------
$('#form').onsubmit = async e => {
  e.preventDefault();
  const btn = $('#form .go'); btn.disabled = true;
  state.question = $('#question').value.trim();
  const urls = [$('#you').value, ...$$('.comp').map(i => i.value)].map(s => s.trim()).filter(Boolean);
  const box = $('#scanning'); box.hidden = false;
  box.innerHTML = urls.map((u, i) => `<div class="chip" id="chip${i}"><span class="dot"></span>reading ${esc(u)}</div>`).join('');
  const scans = await Promise.all(urls.map(async (u, i) => {
    const s = await api.scan(u).catch(err => ({ error: String(err), host: u, checks: [], score: 0, agentView: '' }));
    const chip = $('#chip' + i);
    chip.classList.add(s.fetched ? 'done' : 'err');
    chip.lastChild.textContent = s.fetched ? `${s.host} · ${s.score}/100 · ${s.ms}ms` : `${u} · couldn't read (${s.status || s.error || 'error'})`;
    return { ...s, id: i === 0 ? 'you' : 'c' + i, you: i === 0 };
  }));
  state.sites = scans;
  state.fixes = null;
  await runShelf(scans, { label: 'Before', kind: 'live' });
  btn.disabled = false;
};

// ---------- 2. shelf ----------
async function runShelf(sites, run) {
  unlock('shelf');
  $('#shelfKicker').textContent = run.kind === 'preview' ? 'The shelf · preview with your fixes (not live yet)' : 'The shelf · live sites';
  $('#shelfTitle').textContent = run.kind === 'preview' ? 'Would the AI pick you now?' : 'Who the AI picked';
  renderMeter(0, false);
  $('#shelfRow').innerHTML = sites.map(s => `
    <div class="site ${s.you ? 'you' : ''}" id="site-${s.id}">
      ${s.you ? '<span class="tag">YOU</span>' : ''}
      <span class="count">0</span>
      <h3>${esc(s.host)}</h3><div class="t">${esc(s.title || s.error || '')}</div>
      <div class="tokens"></div>
    </div>`).join('') + `<div class="site none" id="site-none"><span class="count">0</span><h3>None</h3><div class="t">Not enough info to recommend anyone</div><div class="tokens"></div></div>`;
  $('#agents').innerHTML = Array.from({ length: 5 }, () => '<div class="agent thinking">.</div>').join('');

  // label/kind are stored on the Base44 Run entity (the prototype server ignores them)
  const out = await api.agents({ ...agentPayload(sites), label: run.label, kind: run.kind }).catch(err => ({ results: [], error: String(err) }));
  const results = out.results || [];
  let mine = 0;
  const counts = {};
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    await sleep(420);
    counts[r.choice] = (counts[r.choice] || 0) + 1;
    const slot = $('#site-' + (sites.some(s => s.id === r.choice) ? r.choice : 'none'));
    slot.querySelector('.tokens').insertAdjacentHTML('beforeend', `<span class="token" title="${esc(r.persona.name)}">${r.persona.emoji}</span>`);
    slot.querySelector('.count').textContent = counts[r.choice];
    if (r.choice === 'you') { mine++; renderMeter(mine, false); }
    $$('#agents .agent')[i].outerHTML = agentCard(r, sites);
  }
  const lead = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (lead) $('#site-' + (sites.some(s => s.id === lead[0]) ? lead[0] : 'none')).classList.add('lead');
  renderMeter(mine, true);

  state.runs.push({ ...run, picked: mine, total: results.length, score: sites.find(s => s.you)?.score ?? 0,
    mode: out.mode, model: out.model || null, at: new Date().toISOString(), host: sites.find(s => s.you)?.host,
    hits: results.map(r => r.choice === 'you') });
  store.save();
  renderCompare(); renderTimeline();
  $('#compare').hidden = false;
  if (run.kind !== 'live' || state.runs.length > 1) { $('#prove').hidden = false; }
  unlock('shelf');
}

function renderMeter(n, final) {
  $('#hands').innerHTML = Array.from({ length: 5 }, (_, i) => `<div class="slot ${i < n ? 'hit' : ''}">✋</div>`).join('');
  $('#picked').textContent = `${n} / 5`;
  $('#meterSub').textContent = final ? (n === 5 ? 'Every AI shopper picked you.' : n === 0 ? 'No AI shopper picked you. Here\'s why ↓' : 'AI shoppers picked you') : 'AI shoppers picked you';
  $('.meter').classList.toggle('five', final && n === 5);
}

function agentCard(r, sites) {
  const pickName = r.choice === 'none' ? 'nobody' : (sites.find(s => s.id === r.choice)?.host || r.choice);
  const missYou = r.choice !== 'you' && r.missing && r.missing.you;
  return `<div class="agent">
    <div class="who"><span class="e">${r.persona.emoji}</span>${esc(r.persona.name)}</div>
    <div class="pick ${r.choice === 'you' ? 'me' : ''}">picked <b>${esc(pickName)}</b>${r.confidence ? ` · ${r.confidence}%` : ''}</div>
    <ul>${(r.reasons || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
    ${missYou ? `<div class="miss">Why not you: ${esc(r.missing.you)}</div>` : ''}
  </div>`;
}

// ---------- 3. compare ----------
function renderCompare() {
  const sites = state.sites;
  $('#scores').innerHTML = sites.map(s => {
    const c = s.score >= 70 ? 'var(--win)' : s.score >= 40 ? '#c98a12' : 'var(--gap)';
    return `<div class="score ${s.you ? 'you' : ''}"><div class="ring" style="--p:${s.score};--c:${c}"><b>${s.score}</b></div>
      <div><div class="h">${esc(s.host)}${s.you ? ' · you' : ''}</div><div class="s">Agent-readiness score /100</div></div></div>`;
  }).join('');
  const you = sites.find(s => s.you);
  if (!you || !you.checks?.length) { $('#grid').innerHTML = '<tr><td>Couldn\'t read your site.</td></tr>'; return; }
  const head = `<tr><th>What agents look for</th>${sites.map(s => `<th class="c ${s.you ? 'you' : ''}">${esc(s.host)}</th>`).join('')}</tr>`;
  const rows = you.checks.map((ck, i) => {
    const gap = !ck.ok && sites.some(s => !s.you && s.checks?.[i]?.ok);
    return `<tr class="${gap ? 'gap' : ''}"><td><b>${esc(ck.label)}</b>${gap ? '<span class="flag">GAP</span>' : ''}<span class="why">${esc(ck.why)}</span></td>
      ${sites.map(s => { const c = s.checks?.[i]; return `<td class="c">${c ? `<span class="${c.ok ? 'yes' : 'no'}">${c.ok ? '✓' : '✕'}</span><small title="${esc(c.detail)}">${esc(c.detail)}</small>` : '–'}</td>`; }).join('')}</tr>`;
  }).join('');
  $('#grid').innerHTML = head + rows;
}

// ---------- 4. fix ----------
const FIX_TABS = [
  { id: 'jsonld', label: 'Structured data', where: 'Paste inside <head> on your homepage. Replace every [CONFIRM: …] first.' },
  { id: 'faqHtml', label: 'FAQ section', where: 'Add to your homepage as visible text. Agents (and people) read it.' },
  { id: 'llms', label: 'llms.txt', where: 'Save as a plain-text file at yoursite.com/llms.txt' },
  { id: 'robots', label: 'robots.txt', where: 'Add these lines to yoursite.com/robots.txt so ChatGPT and others can read you.' },
  { id: 'title', label: 'Page title', where: 'Replace the <title> in your <head>.' },
  { id: 'meta', label: 'Meta description', where: 'Paste inside <head>.' },
];
$('#makeFixes').onclick = async () => {
  const b = $('#makeFixes'); b.disabled = true; b.textContent = 'Writing fixes…';
  const you = state.sites.find(s => s.you);
  const gaps = $$('#grid tr.gap td:first-child b').map(x => x.textContent).join('; ');
  state.fixes = await api.fixes({ scan: you, question: state.question, competitorGaps: gaps });
  b.disabled = false; b.textContent = 'Write my fixes →';
  renderFixTabs(); unlock('fix');
};
function renderFixTabs() {
  const tabs = FIX_TABS.filter(t => state.fixes[t.id]);
  if (!tabs.some(t => t.id === state.fixTab)) state.fixTab = tabs[0].id;
  $('#fixTabs').innerHTML = tabs.map(t => `<button data-t="${t.id}" class="${t.id === state.fixTab ? 'on' : ''}">${t.label}</button>`).join('');
  $$('#fixTabs button').forEach(b => b.onclick = () => { saveFixEdit(); state.fixTab = b.dataset.t; renderFixTabs(); });
  $('#fixText').value = state.fixes[state.fixTab];
  $('#fixWhere').textContent = FIX_TABS.find(t => t.id === state.fixTab).where;
}
function saveFixEdit() { if (state.fixes) state.fixes[state.fixTab] = $('#fixText').value; }
$('#fixText').oninput = saveFixEdit;
$('#copyFix').onclick = () => { navigator.clipboard.writeText($('#fixText').value).then(() => toast('Copied')); };

// Build what an agent would see if these fixes were live (preview only, clearly labelled).
function withFixes(site, f) {
  let v = site.agentView;
  const ld = (f.jsonld || '').replace(/<\/?script[^>]*>/g, '').trim();
  const faqText = (f.faqHtml || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const metaDesc = ((f.meta || '').match(/content="([^"]*)"/) || [])[1];
  v = v.replace(/^STRUCTURED DATA: .*$/m, 'STRUCTURED DATA: ' + ld.replace(/\s+/g, ' ').slice(0, 1800));
  v = v.replace(/^LLMS\.TXT: .*$/m, 'LLMS.TXT: ' + (f.llms || '(none)').replace(/\s+/g, ' ').slice(0, 1200));
  if (metaDesc) v = v.replace(/^DESCRIPTION: .*$/m, 'DESCRIPTION: ' + metaDesc);
  const newTitle = ((f.title || '').match(/<title>([^<]*)<\/title>/) || [])[1];
  if (newTitle) v = v.replace(/^TITLE: .*$/m, 'TITLE: ' + newTitle);
  v = v.replace(/^PAGE TEXT: \(empty[^)]*\)/m, 'PAGE TEXT: ').replace(/^PAGE TEXT: /m, 'PAGE TEXT: ' + faqText + ' ');
  // Re-check from what the agent would now read, instead of assuming every fix worked.
  const pageText = (v.match(/^PAGE TEXT: ([\s\S]*)$/m) || [])[1] || '';
  const offerRe = /\$\s?\d|pricing|price|free (plan|trial|forever)|per month|\/mo\b/i;
  const fixed = {
    readable: pageText.trim().length >= 400, jsonld: !!ld, entity: /Organization|SoftwareApplication|Product/.test(ld),
    faq: !!faqText, llms: !!f.llms, bots: true, description: !!metaDesc || site.checks.find(c => c.id === 'description').ok,
    title: !!newTitle || site.checks.find(c => c.id === 'title').ok,
    offer: offerRe.test(pageText.replace(/\[CONFIRM[^\]]*\]/g, '')),
  };
  const checks = site.checks.map(c => c.id in fixed ? { ...c, ok: c.ok || fixed[c.id] } : c);
  return { ...site, agentView: v, checks, score: checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0) };
}

$('#preview').onclick = async () => {
  saveFixEdit();
  const unconfirmed = Object.values(state.fixes).filter(x => typeof x === 'string').join(' ').match(/\[CONFIRM/g);
  if (unconfirmed) toast(`Tip: ${unconfirmed.length} [CONFIRM] spots left. Fill them for a fair test`);
  const sites = state.sites.map(s => s.you ? withFixes(s, state.fixes) : s);
  await runShelf(sites, { label: 'Preview', kind: 'preview' });
};

$('#rescan').onclick = async () => {
  const you = state.sites.find(s => s.you);
  toast('Re-reading ' + you.host + '…');
  const fresh = await api.scan(you.url);
  state.sites = state.sites.map(s => s.you ? { ...fresh, id: 'you', you: true } : s);
  await runShelf(state.sites, { label: 'After · live', kind: 'live' });
  unlock('prove');
};

// ---------- 5. prove ----------
function renderTimeline() {
  const runs = state.runs.slice(-6);
  $('#timeline').innerHTML = runs.map(r => `<div class="run">
    <div class="lbl ${r.kind}">${esc(r.label)} · ${r.kind === 'preview' ? 'not live' : 'live site'}</div>
    <div class="big">${r.picked}<small> / ${r.total} picked you</small></div>
    <div class="mini">${(r.hits || []).map(h => `<i class="${h ? 'hit' : ''}">${h ? '✋' : ''}</i>`).join('')}</div>
    <div class="meta">Readiness ${r.score}/100 · ${new Date(r.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${r.mode === 'llm' ? esc(r.model) : 'offline agents'}</div>
  </div>`).join('');
}
$('#copyReport').onclick = () => {
  const r = state.runs; const first = r[0], last = r[r.length - 1];
  const you = state.sites.find(s => s.you);
  const gaps = (you?.checks || []).filter(c => !c.ok).map(c => '• ' + c.label).join('\n') || '• none';
  const txt = `✋ HighFive weekly report: ${you?.host}\nQuestion: "${state.question}"\n\nPicked by AI shoppers: ${first?.picked}/5 → ${last?.picked}/5 (${last?.label})\nReadiness: ${first?.score} → ${last?.score}/100\n\nStill missing:\n${gaps}\n\nNote: "Preview" runs are not live. ChatGPT search also needs to re-crawl the site; we re-check weekly.`;
  navigator.clipboard.writeText(txt).then(() => toast('Report copied. Paste it into Oasis or Slack'));
};
