// @ts-nocheck
// weeklyRecheck: what the Oasis agent calls once a week (issue #8).
// Re-scans the brand + competitors (scanSite), re-asks the AI shoppers (runAgents),
// compares with the previous live run for the same site, and returns the same text
// as the "Copy weekly report" button on the Prove step.
//
// Input:  { url, competitors: [url, …], question, brand?, personas? = 5 }
// Output: { report, picked, total, previous: {picked, total, score, label, at} | null,
//           score, gaps[], runId, needsApproval: true }
// It never writes or ships fixes: Oasis must ask a person before suggesting new fixes.
//
// Oasis (optional): set these Base44 secrets and the report is posted into an Oasis room,
// mentioning the HighFive teammate, who relays it to Slack and asks before suggesting fixes.
//   OASIS_API_KEY  (Oasis → Settings → API)   OASIS_ROOM_ID   OASIS_AGENT_ID
// Pass { notify: false } to skip posting.
import { createClientFromRequest } from 'npm:@base44/sdk';

const unwrap = r => (r && r.data !== undefined ? r.data : r);

async function postToOasis(report, host) {
  const key = Deno.env.get('OASIS_API_KEY'), room = Deno.env.get('OASIS_ROOM_ID'), agent = Deno.env.get('OASIS_AGENT_ID');
  if (!key || !room) return { posted: false, reason: 'OASIS_API_KEY / OASIS_ROOM_ID not set' };
  const content = report + '\n\nBefore suggesting any new fixes, ask a person on the team to approve.';
  const r = await fetch(`https://api.joinoasis.com/api/v1/rooms/${room}/messages`, {
    method: 'POST',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, ...(agent ? { mentions: [agent] } : {}), idempotency_key: `highfive-${host}-${new Date().toISOString().slice(0, 10)}` }),
  });
  return { posted: r.ok, status: r.status, ...(r.ok ? {} : { error: (await r.text()).slice(0, 200) }) };
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const sr = base44.asServiceRole;
    const input = await req.json().catch(() => ({}));
    const { url, question, brand } = input;
    const competitors = (input.competitors || []).filter(Boolean).slice(0, 2);
    if (!url || !question) return Response.json({ error: 'url and question are required' }, { status: 400 });

    // 1. scan (same ids as the UI: you, c1, c2)
    const urls = [url, ...competitors];
    const scans = await Promise.all(urls.map(u => sr.functions.invoke('scanSite', { url: u, brand }).then(unwrap)));
    const sites = scans.map((s, i) => ({ id: i === 0 ? 'you' : 'c' + i, name: s.host, agentView: s.agentView, checks: s.checks }));
    const you = scans[0];

    // 2. the previous live run for this site, before this week's run is saved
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
    const gaps = (you.checks || []).filter(c => !c.ok).map(c => c.label);
    const first = previous || { picked, total, score: you.score };
    const report = `✋ HighFive weekly report: ${you.host}\nQuestion: "${question}"\n\n`
      + `Picked by AI shoppers: ${first.picked}/${first.total || total} → ${picked}/${total} (Weekly · live)\n`
      + `Readiness: ${first.score} → ${you.score}/100\n\n`
      + `Still missing:\n${gaps.map(g => '• ' + g).join('\n') || '• none'}\n\n`
      + `Note: "Preview" runs are not live. ChatGPT search also needs to re-crawl the site; we re-check weekly.`;

    let oasis = { posted: false, reason: 'notify: false' };
    if (input.notify !== false) {
      try { oasis = await postToOasis(report, you.host); } catch (e) { oasis = { posted: false, error: String(e?.message || e) }; }
    }

    return Response.json({
      report, picked, total, previous, score: you.score, gaps, oasis,
      runId: out.runId || null, model: out.model, needsApproval: true,
      scanErrors: scans.filter(s => !s.fetched).map(s => ({ host: s.host, status: s.status, error: s.error })),
    });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
