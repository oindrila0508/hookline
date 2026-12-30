import * as services from './services.js';
import { scoreSignal, checkDraft, quoteIsReal, isSensitive, ageInDays } from './rules.js';

export const MAX_REVISIONS = 3;

// A rejection with a reason sends the draft back to be rewritten and fact-checked again.
export function requestRevision(run, reason) {
  run.history = [...(run.history || []), { draft: run.review.final, reason, at: run.review.at }];
  delete run.review;
  delete run.qa;
  for (const s of run.stages) if (s.key === 'draft' || s.key === 'qa') Object.assign(s, { state: 'waiting', summary: '', ms: null });
  Object.assign(run, { status: 'RUNNING', outcome: '' });
}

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
      [`${who} hiring finance operations`, {}],
      [`"${name}" new role joined formerly ${company}`, {}]
    ];
    const settled = await Promise.allSettled(queries.map(([q, o]) => api.search(q, o)));
    if (settled.every(r => r.status === 'rejected')) throw settled[0].reason;
    const failed = settled.filter(r => r.status === 'rejected').length;
    if (failed) run.warnings.push(`${failed} of ${queries.length} searches failed, so research is partial.`);
    const seen = new Set();
    // Take results from each search in turn, so no search gets cut off by the limit.
    const lists = settled.map(r => r.value || []);
    const mixed = Array.from({ length: 6 }, (_, i) => lists.map(l => l[i])).flat().filter(Boolean);
    const found = mixed.filter(r => /^https?:\/\//.test(r.url) && !seen.has(r.url) && seen.add(r.url));
    run.sources = found.slice(0, 12).map((r, i) => ({ id: `S${i + 1}`, title: clip(r.title, 200), url: r.url, date: r.published_date || null, text: clip(r.content, 700) }));
    if (notes) run.sources.push({ id: 'REP', title: 'Notes pasted by the rep', url: null, date: null, text: notes, fromRep: true });
    return { summary: `${queries.length - failed} searches, ${run.sources.length} sources` };
  },

  // One AI call does both the identity check and the reading, which saves time and free quota.
  async identity(run, api) {
    run.found = { signals: [], profile: [] };
    if (!run.sources.length) {
      run.identity = { companyStatus: 'not_found', personStatus: 'not_found', explanation: 'No public sources were found.', candidates: [] };
      run.warnings.push('Nothing public was found. Verify this person and company yourself before approving.');
      return { summary: 'No sources found, continuing with your inputs only' };
    }
    const r = await api.llm(
      'You do two jobs for sales research. Read headlines and job dates carefully: a role marked Present is current, a role with an end date is over. For every signal set "monthsOld" to its age in whole months if the text shows a date or a stamp such as 6mo or 1yr, otherwise null. Profile facts should come from the headline, About or Experience where available. JOB 1, identity: decide which sources are about the target company (not a different company with a similar name; a matching website domain settles it) and whether the person is confirmed to work there now. Use "ambiguous" only when two or more plausible companies remain. Company websites are often out of date about who works there. Use "left_company" if any source shows an end date for the role, calls the person former or previous, or shows a newer job elsewhere. The source with id REP is the rep\'s latest information and overrides web pages. Never guess. JOB 2, reading, using only sources about the target company and the source with id REP: "signals" = up to 5 specific, datable events that could open a sales conversation (relevance 0 to 5 to the offering for this role; sensitive=true for layoffs, legal trouble, breaches, deaths, health or family matters, and always include recent sensitive news). "profile" = up to 3 stable facts, such as the person\'s experience or About section, or what the company does. Every "quote" must be copied character for character from that source\'s title or text.',
      { today: new Date().toISOString().slice(0, 10), target: run.input, sources: run.sources },
      '{"companyStatus":"confirmed|ambiguous|not_found","personStatus":"confirmed|not_found|left_company","explanation":"one or two plain sentences","candidates":["only if ambiguous"],"sources":[{"id":"S1","sameCompany":true,"mentionsPerson":false}],"signals":[{"sourceId":"S1","summary":"what happened","quote":"exact text","relevance":3,"why":"why it matters","aboutPerson":false,"sensitive":false,"monthsOld":null}],"profile":[{"sourceId":"REP","fact":"the fact","quote":"exact text","aboutPerson":true}]}'
    );
    run.identity = { companyStatus: r.companyStatus, personStatus: r.personStatus, explanation: r.explanation, candidates: r.candidates || [] };
    run.model = r._model;
    const marks = new Map((r.sources || []).map(s => [s.id, s]));
    // If the company is not settled, web pages are not trusted. Only the rep's own notes are.
    const trusted = r.companyStatus === 'confirmed';
    for (const s of run.sources) {
      s.sameCompany = s.fromRep || (trusted && marks.get(s.id)?.sameCompany === true);
      s.mentionsPerson = marks.get(s.id)?.mentionsPerson === true;
    }
    const usable = new Set(run.sources.filter(s => s.sameCompany).map(s => s.id));
    run.found = { signals: (r.signals || []).filter(x => usable.has(x.sourceId)), profile: (r.profile || []).filter(x => usable.has(x.sourceId)) };
    const summary = `Company ${r.companyStatus}, person ${r.personStatus}`;
    if (r.personStatus === 'left_company') return { summary, ...stop('NEEDS_INFO', `This person appears to have left. Check before contacting. ${r.explanation}`) };
    if (r.companyStatus === 'ambiguous' && !run.input.notes) return { summary, ...stop('NEEDS_INFO', `More than one company could match. Add the website, or paste their profile into rep notes, and run again. ${run.identity.candidates.join(' | ')}`) };
    if (!trusted) run.warnings.push('The company could not be confirmed from public sources, so only your own inputs are used.');
    const recentProof = run.sources.some(s => s.sameCompany && s.mentionsPerson && (s.fromRep || (ageInDays(s.date) ?? 999) <= 90));
    if (r.personStatus === 'confirmed' && !recentProof) {
      run.checkRole = true;
      run.warnings.push(`No recent proof that ${run.input.name} is still at ${run.input.company}. The pages found may be out of date. Check their LinkedIn before approving.`);
    }
    if (r.personStatus !== 'confirmed') run.warnings.push(`Could not verify that ${run.input.name} works at ${run.input.company}. Check this before approving.`);
    return { summary };
  },

  async signals(run) {
    run.signals = run.found.signals.slice(0, 5);
    return { summary: `${run.signals.length} news signals and ${run.found.profile.length} profile facts found` };
  },

  async scoring(run) {
    const byId = new Map(run.sources.map(s => [s.id, s]));
    run.signals = run.signals.map(s => scoreSignal(s, byId.get(s.sourceId))).sort((a, b) => Boolean(a.excluded) - Boolean(b.excluded) || b.score - a.score);
    // Recent bad news holds the whole outreach, even if a cheerful signal also exists.
    const badNews = run.signals.find(s => s.sensitiveBlock && quoteIsReal(s.quote, byId.get(s.sourceId)) && !(Number(s.monthsOld) > 3) && (byId.get(s.sourceId).fromRep || (s.age !== null && s.age <= 90)));
    if (badNews) return { summary: 'Recent sensitive news found', ...stop('ON_HOLD', `Hold this prospect: "${badNews.summary}". A sales pitch now would land badly. No draft was written. Revisit in a few weeks.`) };

    // Three levels of personalisation, so a quiet profile still gets an honest draft.
    const best = run.signals.find(s => !s.excluded);
    if (best) {
      run.hook = { ...best, level: 'strong' };
      return { summary: `Strong: picked a signal scoring ${best.score} of 100` };
    }
    const facts = run.found.profile
      .filter(f => { const s = byId.get(f.sourceId); return quoteIsReal(f.quote, s) && !isSensitive(`${f.fact} ${f.quote}`) && (!f.aboutPerson || s.fromRep || s.mentionsPerson); })
      .sort((a, b) => Boolean(byId.get(b.sourceId).fromRep) - Boolean(byId.get(a.sourceId).fromRep) || Boolean(b.aboutPerson) - Boolean(a.aboutPerson));
    if (facts.length) {
      run.hook = { level: 'light', sourceId: facts[0].sourceId, summary: facts[0].fact, quote: facts[0].quote, why: 'No strong recent news, so the draft uses a verified profile fact.' };
      return { summary: 'Light: no strong news, using a profile fact' };
    }
    run.hook = { level: 'role', sourceId: null, summary: `${run.input.role || 'Their role'} at ${run.input.company}`, quote: '', why: 'Nothing specific was verified, so the draft speaks to the role and claims nothing.' };
    run.warnings.push('Role-based draft: nothing specific was found. Pasting their About or Experience section will make it more personal.');
    return { summary: 'Role-based: nothing specific found' };
  },

  async draft(run, api, feedback) {
    const source = run.sources.find(s => s.id === run.hook.sourceId);
    const opening = {
      strong: 'Open with the recent signal in the evidence.',
      light: 'Open with the profile fact in the evidence. Do not present it as recent news.',
      role: 'You know nothing specific about them. Do not say or imply that you saw, read or noticed anything. Open with a challenge common to their role, worded as a question.'
    }[run.hook.level];
    const r = await api.llm(
      `Write a cold email and a LinkedIn connection note from the sender to the target. If reviewerRequests is not empty, revise previousDraft to follow every request, newest first in priority, without breaking the other rules. Plain, specific, human. ${opening} Connect it to one likely problem (as a guess, not a fact), say what the sender offers in one sentence, end with a low-pressure question. Email 50 to 100 words, subject under 8 words, LinkedIn note under 280 characters. Use no fact or number that is not in the evidence or offering. No placeholders, no flattery, no clichés.`,
      { target: { name: run.input.name, company: run.input.company, role: run.input.role }, sender: run.input.sender, offering: run.input.offering, evidence: { summary: run.hook.summary, quote: run.hook.quote, date: source?.date || null }, fixTheseProblems: feedback || [], previousDraft: run.history?.at(-1)?.draft || null, reviewerRequests: (run.history || []).map(h => h.reason) },
      '{"subject":"...","email":"...","linkedin":"..."}'
    );
    run.draft = { subject: String(r.subject || ''), email: String(r.email || ''), linkedin: String(r.linkedin || '') };
    return { summary: `Subject: ${run.draft.subject}` };
  },

  async qa(run, api) {
    const source = run.sources.find(s => s.id === run.hook.sourceId);
    const evidence = source ? `${source.title} ${source.text} ${run.hook.summary} ${source.date || ''}` : run.hook.summary;
    const reviewerNotes = (run.history || []).map(h => h.reason).join(' ');
    const allowed = `${reviewerNotes} ${evidence} ${run.input.offering} ${run.input.name} ${run.input.company} ${run.input.sender}`;
    const review = async () => {
      const r = await api.llm(
        'Fact-check this outreach. List every claim about the prospect or their company that the evidence does not support, and every claim about the sender\'s product that the offering does not support. A clearly worded guess or question is fine.',
        { draft: run.draft, evidence, offering: run.input.offering, factsSuppliedByReviewer: reviewerNotes },
        '{"unsupported":["claim"]}'
      );
      if (!Array.isArray(r.unsupported)) throw new Error('Fact-check returned no verdict.');
      return [...checkDraft(run.draft, allowed, run.hook.level), ...r.unsupported.map(c => `Unsupported claim: ${c}`)];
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
