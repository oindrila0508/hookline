import { randomUUID } from 'node:crypto';
import { newRun, advance, requestRevision, MAX_REVISIONS } from '../lib/pipeline.js';
import * as store from '../lib/store.js';

export default async function handler(req, res) {
  const send = (code, data) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(data)); };
  try {
    if (req.method === 'GET') {
      const id = new URL(req.url, 'http://x').searchParams.get('id');
      if (id) { const run = await store.getRun(id); return run ? send(200, run) : send(404, { error: 'Run not found' }); }
      const runs = await store.listRuns();
      return send(200, {
        storage: store.persistent(),
        keys: Boolean(process.env.GEMINI_API_KEY && process.env.TAVILY_API_KEY),
        needsCode: Boolean(process.env.ACCESS_CODE),
        runs: runs.map(r => ({ id: r.id, createdAt: r.createdAt, name: r.input.name, company: r.input.company, status: r.status, review: r.review?.decision || null, score: r.hook?.score ?? r.hook?.level ?? null, outcome: r.outcome }))
      });
    }
    if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });

    let body = req.body;
    if (body === undefined) { let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) return send(413, { error: 'Input too large' }); } body = raw; }
    if (typeof body === 'string') body = JSON.parse(body || '{}');

    if (process.env.ACCESS_CODE && body.code !== process.env.ACCESS_CODE) return send(401, { error: 'Wrong or missing access code' });

    if (body.action === 'start') {
      if (await store.countToday() > Number(process.env.DAILY_LIMIT || 40)) return send(429, { error: 'Daily run limit reached' });
      const run = newRun(body.input || {}, randomUUID());
      await store.saveRun(run, true);
      return send(200, run);
    }

    const run = await store.getRun(body.id);
    if (!run) return send(404, { error: 'Run not found. If this is deployed, connect the database (see the guide).' });

    if (body.action === 'step') {
      await advance(run);
      await store.saveRun(run);
      return send(200, run);
    }

    if (body.action === 'retry') {
      if (run.status !== 'FAILED') return send(400, { error: 'Only a failed run can be retried' });
      for (const s of run.stages) if (s.state === 'failed') Object.assign(s, { state: 'waiting', summary: '' });
      Object.assign(run, { status: 'RUNNING', outcome: '' });
      await store.saveRun(run);
      return send(200, run);
    }

    if (body.action === 'review') {
      if (!['READY', 'NEEDS_EDIT'].includes(run.status)) return send(400, { error: 'This run has no draft to review' });
      if (!['approved', 'rejected'].includes(body.decision)) return send(400, { error: 'Unknown decision' });
      const d = body.draft || {};
      const final = { subject: String(d.subject || '').slice(0, 200), email: String(d.email || '').slice(0, 3000), linkedin: String(d.linkedin || '').slice(0, 600) };
      run.review = { decision: body.decision, at: new Date().toISOString(), reason: String(body.reason || '').slice(0, 300), edited: JSON.stringify(final) !== JSON.stringify(run.draft), final };
      if (body.decision === 'rejected' && run.review.reason.trim() && (run.history?.length || 0) < MAX_REVISIONS) requestRevision(run, run.review.reason.trim());
      await store.saveRun(run);
      return send(200, run);
    }
    return send(400, { error: 'Unknown action' });
  } catch (e) {
    return send(500, { error: e.message });
  }
}
