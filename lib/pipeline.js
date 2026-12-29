import * as services from './services.js';
import { scoreSignal, checkDraft, quoteIsReal, THRESHOLD } from './rules.js';

export const STAGES = [
  ['intake', 'Check the input'],
  ['research', 'Search the web'],
  ['identity', 'Confirm it is the right person and company'],
  ['signals', 'Extract signals with evidence'],
  ['scoring', 'Score and pick the hook'],
  ['draft', 'Write the draft'],
  ['qa', 'Fact-check the draft']
];

const clip = (v, n) => String(v || '').trim().slice(0, n);

export function newRun(input, id) {
  return {
    id, createdAt: new Date().toISOString(), status: 'RUNNING', outcome: '', warnings: [],
    input: {
      name: clip(input.name, 100), company: clip(input.company, 100), role: clip(input.role, 100),
      domain: clip(input.domain, 100), offering: clip(input.offering, 600), sender: clip(input.sender, 80),
      notes: clip(input.notes, 3000)
    },
    stages: STAGES.map(([key, label]) => ({ key, label, state: 'waiting', summary: '' }))
  };
}

// A stop is a deliberate business decision, not an error.
const stop = (status, outcome) => ({ stop: { status, outcome } });

const steps = {
  async intake(run) {
    const { name, company, offering, sender } = run.input;
    const missing = Object.entries({ name, company, 'what you sell': offering, 'your name': sender }).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) return { summary: `Missing: ${missing.join(', ')}`, ...stop('NEEDS_INFO', `Add ${missing.join(', ')} and run again.`) };
    if (!name.includes(' ')) run.warnings.push('Only a first name was given, so the identity match is less reliable.');
    return { summary: `${name} at ${company}` };
  },

  async research(run, api) {
    const { name, company, domain, role, notes } = run.input;
    const who = `"${company}" ${domain}`.trim();
    const queries = [
      [`"${name}" ${who} ${role}`.trim(), {}],
      [`${who} company overview`, {}],
      [`${who} announcement funding launch expansion`, { news: true }],
      [`${who} hiring finance operations`, {}]
    ];
    const settled = await Promise.allSettled(queries.map(([q, o]) => api.search(q, o)));
    if (settled.every(r => r.status === 'rejected')) throw settled[0].reason;
    const failed = settled.filter(r => r.status === 'rejected').length;
    if (failed) run.warnings.push(`${failed} of ${queries.length} searches failed, so research is partial.`);
    const seen = new Set();
    const found = settled.flatMap(r => r.value || []).filter(r => /^https?:\/\//.test(r.url) && !seen.has(r.url) && seen.add(r.url));
    run.sources = found.slice(0, 16).map((r, i) => ({ id: `S${i + 1}`, title: clip(r.title, 200), url: r.url, date: r.published_date || null, text: clip(r.content, 1200) }));
    if (notes) run.sources.push({ id: 'REP', title: 'Notes pasted by the rep', url: null, date: null, text: notes, fromRep: true });
    return { summary: `${queries.length - failed} searches, ${run.sources.length} sources` };
  },

  async identity(run, api) {
    if (!run.sources.length) return { summary: 'No sources found', ...stop('NO_SIGNAL', 'Nothing public was found. No draft was written, because it would have to be invented.') };
    const r = await api.llm(
      'You verify identity for sales research. Decide which sources are about the target company (not a different company with a similar name) and whether the person is confirmed to work there now. Use "ambiguous" when the sources describe two or more plausible companies and the domain or role does not settle it. Use "left_company" only if a source shows the person has moved on. Never guess.',
      { target: run.input, sources: run.sources },
      '{"companyStatus":"confirmed|ambiguous|not_found","personStatus":"confirmed|not_found|left_company","explanation":"one or two plain sentences","candidates":["short description of each possible company, only if ambiguous"],"sources":[{"id":"S1","sameCompany":true,"mentionsPerson":false}]}'
    );
    run.identity = { companyStatus: r.companyStatus, personStatus: r.personStatus, explanation: r.explanation, candidates: r.candidates || [] };
    run.model = r._model;
    const marks = new Map((r.sources || []).map(s => [s.id, s]));
    for (const s of run.sources) {
      s.sameCompany = s.fromRep || marks.get(s.id)?.sameCompany === true;
      s.mentionsPerson = marks.get(s.id)?.mentionsPerson === true;
    }
    const summary = `Company ${r.companyStatus}, person ${r.personStatus}`;
    if (r.companyStatus === 'ambiguous') return { summary, ...stop('NEEDS_INFO', `More than one company could match. Add the website domain and run again. ${run.identity.candidates.join(' | ')}`) };
    if (r.personStatus === 'left_company') return { summary, ...stop('NEEDS_INFO', `This person appears to have left. Check before contacting. ${r.explanation}`) };
    if (r.companyStatus !== 'confirmed') return { summary, ...stop('NO_SIGNAL', `The company could not be confirmed from public sources. ${r.explanation}`) };
    if (r.personStatus !== 'confirmed') run.warnings.push(`Could not verify that ${run.input.name} works at ${run.input.company}. Check this before approving.`);
    return { summary };
  },

  async signals(run, api) {
    const usable = run.sources.filter(s => s.sameCompany);
    const r = await api.llm(
      'Extract up to 6 specific, datable business signals that could open a sales conversation. "quote" must be copied character for character from that source\'s title or text. relevance is 0 to 5: how strongly the signal suggests a need for the offering, for someone in this role. Mark sensitive=true for layoffs, legal trouble, breaches, deaths, health or family matters. Generic company descriptions are not signals. Always include recent sensitive news if present, marked sensitive=true.',
      { target: run.input, sources: usable },
      '{"signals":[{"sourceId":"S1","summary":"what happened","quote":"exact text from source","relevance":3,"why":"why it matters to this person","aboutPerson":false,"sensitive":false}]}'
    );
    run.signals = (r.signals || []).filter(s => usable.some(u => u.id === s.sourceId)).slice(0, 6);
    return { summary: `${run.signals.length} candidate signals from ${usable.length} matching sources` };
  },

  async scoring(run) {
    const byId = new Map(run.sources.map(s => [s.id, s]));
    run.signals = run.signals.map(s => scoreSignal(s, byId.get(s.sourceId))).sort((a, b) => Boolean(a.excluded) - Boolean(b.excluded) || b.score - a.score);
    // Recent bad news holds the whole outreach, even if a cheerful signal also exists.
    const badNews = run.signals.find(s => s.sensitiveBlock && quoteIsReal(s.quote, byId.get(s.sourceId)) && (byId.get(s.sourceId).fromRep || (s.age !== null && s.age <= 90)));
    if (badNews) return { summary: 'Recent sensitive news found', ...stop('ON_HOLD', `Hold this prospect: "${badNews.summary}". A sales pitch now would land badly. No draft was written. Revisit in a few weeks.`) };
    const best = run.signals.find(s => !s.excluded);
    if (!best) {
      if (run.signals.some(s => s.sensitiveBlock)) return { summary: 'Only sensitive news is usable', ...stop('ON_HOLD', 'The notable news here is sensitive. No pitch was written. Revisit in a few weeks.') };
      return { summary: `No signal reached ${THRESHOLD}`, ...stop('NO_SIGNAL', 'No strong, recent, relevant hook. No draft is better than a fake-personal one. Paste a LinkedIn post or note into the rep notes and run again.') };
    }
    run.hook = best;
    return { summary: `Picked a signal scoring ${best.score} of 100` };
  },

  async draft(run, api, feedback) {
    const source = run.sources.find(s => s.id === run.hook.sourceId);
    const r = await api.llm(
      'Write a cold email and a LinkedIn connection note from the sender to the target. Plain, specific, human. Open with the signal, connect it to one likely problem (phrase it as a guess, not a fact), say what the sender offers in one sentence, end with a low-pressure question. Email 50 to 100 words, subject under 8 words, LinkedIn note under 280 characters. Use no fact or number that is not in the evidence or offering. No placeholders, no flattery, no clichés.',
      { target: { name: run.input.name, company: run.input.company, role: run.input.role }, sender: run.input.sender, offering: run.input.offering, evidence: { summary: run.hook.summary, quote: run.hook.quote, date: source.date, why: run.hook.why }, fixTheseProblems: feedback || [] },
      '{"subject":"...","email":"...","linkedin":"..."}'
    );
    run.draft = { subject: String(r.subject || ''), email: String(r.email || ''), linkedin: String(r.linkedin || '') };
    return { summary: `Subject: ${run.draft.subject}` };
  },

  async qa(run, api) {
    const source = run.sources.find(s => s.id === run.hook.sourceId);
    const evidence = `${source.title} ${source.text} ${run.hook.summary} ${source.date || ''}`;
    const allowed = `${evidence} ${run.input.offering} ${run.input.name} ${run.input.company} ${run.input.sender}`;
    const review = async () => {
      const r = await api.llm(
        'Fact-check this outreach. List every claim about the prospect or their company that the evidence does not support, and every claim about the sender\'s product that the offering does not support. A clearly worded guess or question is fine.',
        { draft: run.draft, evidence, offering: run.input.offering },
        '{"unsupported":["claim"]}'
      );
      if (!Array.isArray(r.unsupported)) throw new Error('Fact-check returned no verdict.');
      return [...checkDraft(run.draft, allowed), ...r.unsupported.map(c => `Unsupported claim: ${c}`)];
    };
    let problems = await review();
    const firstProblems = problems;
    if (problems.length) {
      await steps.draft(run, api, problems);
      problems = await review();
    }
    run.qa = { rewritten: firstProblems.length > 0, firstProblems, problems };
    const summary = problems.length ? `${problems.length} problem(s) remain after one rewrite` : firstProblems.length ? 'Passed after one rewrite' : 'Passed first time';
    return { summary, ...stop(problems.length ? 'NEEDS_EDIT' : 'READY', problems.length ? 'A draft exists but failed checks. Fix it before approving.' : 'Draft is ready for human review. Nothing has been sent.') };
  }
};

// Runs exactly one stage, so the screen can show each one as it happens.
export async function advance(run, api = services) {
  if (run.status !== 'RUNNING') return run;
  const stage = run.stages.find(s => s.state === 'waiting' || s.state === 'failed');
  const started = Date.now();
  try {
    const result = await steps[stage.key](run, api);
    Object.assign(stage, { state: result.stop && !['READY', 'NEEDS_EDIT'].includes(result.stop.status) ? 'stopped' : 'done', summary: result.summary, ms: Date.now() - started });
    if (result.stop) {
      Object.assign(run, result.stop);
      for (const s of run.stages) if (s.state === 'waiting') s.state = 'skipped';
    }
  } catch (e) {
    Object.assign(stage, { state: 'failed', summary: e.message, ms: Date.now() - started });
    Object.assign(run, { status: 'FAILED', outcome: e.message });
  }
  return run;
}
