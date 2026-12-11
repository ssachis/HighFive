// @ts-nocheck
// weeklyRecheck: what the Oasis agent calls once a week (issue #8).
// 1. Rank (rankSite): how often AI with web search mentions you, and the top 5 it recommends instead.
// 2. Re-scans you + those top 5 (scanSite) and re-asks the 5 AI shoppers (runAgents, saved as "Weekly · live").
// 3. Compares with the previous live run for the same site and returns the same text as the
//    "Copy weekly report" button on the page (Found line first).
//
// Input:  { url, question, brand?, rankTotal? = 20, competitors? (only used if Rank fails), notify? = true }
// Output: { report, found, agents[] (each shopper's pick + why not you), picked, total, previous, score, gaps[], competitors[],
//           oasis, runId, rankId, needsApproval: true }. The Oasis message = report + why the shoppers picked someone else.
// It never writes or ships fixes: Oasis must ask a person before suggesting new fixes.
//
// Oasis (optional): set these Base44 secrets and the report is posted into an Oasis room,
// mentioning the HighFive teammate, who relays it to Slack and asks before suggesting fixes.
//   OASIS_API_KEY  (Oasis → Settings → API)   OASIS_ROOM_ID   OASIS_AGENT_ID
// Pass { notify: false } to skip posting.
import { createClientFromRequest } from 'npm:@base44/sdk';

const unwrap = r => (r && r.data !== undefined ? r.data : r);

async function postToOasis(report, host, why = []) {
  const key = Deno.env.get('OASIS_API_KEY'), room = Deno.env.get('OASIS_ROOM_ID'), agent = Deno.env.get('OASIS_AGENT_ID');
  if (!key || !room) return { posted: false, reason: 'OASIS_API_KEY / OASIS_ROOM_ID not set' };
  const whyText = why.length ? '\n\nWhy the AI shoppers picked someone else:\n' + why.map(w => `• ${w.shopper} → ${w.picked}: ${w.reason}`).join('\n') : '';
  const content = report + whyText + '\n\nBefore suggesting any new fixes, ask a person on the team to approve.';
  const r = await fetch(`https://api.joinoasis.com/api/v1/rooms/${room}/messages`, {
    method: 'POST',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, ...(agent ? { mentions: [agent] } : {}), idempotency_key: `highfive-${host}-${new Date().toISOString().slice(0, 10)}` }),
  });
  return { posted: r.ok, status: r.status, ...(r.ok ? {} : { error: (await r.text()).slice(0, 200) }) };
}

const pct = x => Math.round((x || 0) * 100) + '%';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const sr = base44.asServiceRole;
    const input = await req.json().catch(() => ({}));
    const { url, question, brand } = input;
    if (!url || !question) return Response.json({ error: 'url and question are required' }, { status: 400 });

    // 1. Rank: who AI recommends instead (20 answers by default, to keep weekly credits low)
    const rank = unwrap(await sr.functions.invoke('rankSite', { question, you: url, total: input.rankTotal || 20, brand }).catch(e => ({ status: 'error', error: String(e?.message || e) })));
    const competitors = rank?.status === 'done' && rank.top5?.length ? rank.top5.map(r => r.domain) : (input.competitors || []).filter(Boolean).slice(0, 5);

    // 2. scan you + competitors (ids you, c1…c5 like the page); skip competitors that can't be read
    const scans = await Promise.all([url, ...competitors].map(u => sr.functions.invoke('scanSite', { url: u, brand }).then(unwrap)));
    const you = scans[0];
    const sites = scans.map((s, i) => ({ id: i === 0 ? 'you' : 'c' + i, name: s.host, agentView: s.agentView, checks: s.checks, fetched: s.fetched }))
      .filter(s => s.id === 'you' || s.fetched).map(({ fetched, ...s }) => s);

    // the previous live run for this site, before this week's run is saved
    let previous = null;
    try {
      const runs = await sr.entities.Run.filter({ host: you.host, kind: 'live' }, '-created_date', 1);
      if (runs && runs[0]) previous = { picked: runs[0].picked, total: runs[0].total, score: runs[0].score, label: runs[0].label, at: runs[0].created_date };
    } catch (_) { /* no history yet */ }

    // 3. ask the AI shoppers again
    const out = unwrap(await sr.functions.invoke('runAgents', {
      question, sites, brand, label: 'Weekly · live', kind: 'live', personas: input.personas || 5,
    }));
    const picked = (out.results || []).filter(r => r.choice === 'you').length;
    const total = (out.results || []).length;

    // 4. same text as the "Copy weekly report" button (public/app.js)
    const y = rank?.status === 'done' ? rank.you : null;
    const a = previous || { picked, score: you.score };
    const report = `✋ HighFive weekly report: ${you.host}\nQuestion: "${question}"\n\nFound: ${y ? pct(y.mentionRate) : 'n/a'} of ${rank?.done || 0} AI answers mention you`
      + (rank?.top5?.length ? `\nAI recommends instead: ${rank.top5.map(x => `${x.name} (${pct(x.mentionRate)})`).join(', ')}` : '')
      + `\nChosen by 5 AI shoppers: ${a.picked}/5 → ${picked}/5 (Weekly · live)\nReadiness: ${a.score} → ${you.score}/100\n\nNext check: in 7 days (same questions, after re-crawl).`;
    const gaps = (you.checks || []).filter(c => !c.ok).map(c => c.label);
    // each shopper's pick and "why not you", so Oasis can explain why the brand is losing
    const hostOf = id => id === 'you' ? you.host : (sites.find(s => s.id === id)?.name || 'nobody');
    const agents = (out.results || []).map(r => ({ shopper: r.persona?.name, picked: hostOf(r.choice), confidence: r.confidence,
      reasons: r.reasons || [], whyNotYou: r.choice === 'you' ? null : (r.missing?.you || null), ...(r.error ? { error: true } : {}) }));
    const why = agents.filter(a => a.picked !== you.host && !a.error).map(a => ({ shopper: a.shopper, picked: a.picked, reason: a.whyNotYou || a.reasons[0] || 'no reason given' }));

    let oasis = { posted: false, reason: 'notify: false' };
    if (input.notify !== false) {
      try { oasis = await postToOasis(report, you.host, why); } catch (e) { oasis = { posted: false, error: String(e?.message || e) }; }
    }

    return Response.json({
      report, found: y ? { mentionRate: y.mentionRate, answers: rank.done, rank: y.rank } : null, agents,
      picked, total, previous, score: you.score, gaps, competitors, oasis,
      runId: out.runId || null, rankId: rank?.id || null, model: out.model, needsApproval: true,
      ...(rank?.status === 'done' ? {} : { rankError: rank?.error || 'rank failed' }),
      scanErrors: scans.filter(s => !s.fetched).map(s => ({ host: s.host, status: s.status, error: s.error })),
    });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
