import test from 'node:test';
import assert from 'node:assert/strict';
import { newRun, advance } from '../lib/pipeline.js';
import { checkDraft, scoreSignal } from '../lib/rules.js';

const input = { name: 'Asha Rao', company: 'Northwind', role: 'Head of Finance', offering: 'Invoice automation', sender: 'Oindrila' };
const text = 'Northwind raised $30 million to expand into three new markets, finance chief Asha Rao said.';
const good = { subject: 'Northwind expansion', linkedin: 'Hi Asha, saw the Northwind expansion news. Would be glad to connect.', email: 'Hi Asha, I read that Northwind raised $30 million to expand into new markets. My guess is that invoice volume grows with it. We automate invoice matching so finance teams can keep up. Would a short chat be useful?\n\nOindrila' };

function fake({ company = 'confirmed', person = 'confirmed', quote = 'Northwind raised $30 million to expand', body = text, sensitive = false, drafts = [good], searchFails = false } = {}) {
  let n = 0;
  return {
    search: async () => { if (searchFails) throw new Error('Search failed (401)'); return [{ title: 'News', url: 'https://example.com/a', content: body, published_date: new Date().toISOString() }]; },
    llm: async system => {
      if (system.startsWith('You verify')) return { companyStatus: company, personStatus: person, explanation: 'x', sources: [{ id: 'S1', sameCompany: true, mentionsPerson: true }] };
      if (system.startsWith('Extract')) return { signals: [{ sourceId: 'S1', summary: 'Funding', quote, relevance: 4, why: 'growth', aboutPerson: false, sensitive }] };
      if (system.startsWith('Write')) return drafts[Math.min(n++, drafts.length - 1)];
      return { unsupported: [] };
    }
  };
}
async function full(api, over = {}) {
  const run = newRun({ ...input, ...over }, 'id');
  for (let i = 0; i < 10 && run.status === 'RUNNING'; i++) await advance(run, api);
  return run;
}

test('happy path reaches READY', async () => {
  const run = await full(fake());
  assert.equal(run.status, 'READY');
  assert.ok(run.stages.every(s => s.state === 'done'));
});
test('missing input stops at intake', async () => assert.equal((await full(fake(), { company: '' })).status, 'NEEDS_INFO'));
test('ambiguous company asks for a domain', async () => {
  const run = await full(fake({ company: 'ambiguous' }));
  assert.equal(run.status, 'NEEDS_INFO');
  assert.equal(run.draft, undefined);
});
test('person who left is not contacted', async () => assert.equal((await full(fake({ person: 'left_company' }))).status, 'NEEDS_INFO'));
test('unverified person is flagged', async () => assert.match((await full(fake({ person: 'not_found' }))).warnings[0], /Could not verify/));
test('invented quote is rejected', async () => {
  const run = await full(fake({ quote: 'Northwind acquired a rival last week' }));
  assert.equal(run.status, 'NO_SIGNAL');
  assert.match(run.signals[0].excluded, /not found/);
});
test('layoff news puts the prospect on hold', async () => {
  const run = await full(fake({ body: 'Northwind announced layoffs across its finance team.', quote: 'Northwind announced layoffs across', sensitive: true }));
  assert.equal(run.status, 'ON_HOLD');
  assert.equal(run.draft, undefined);
});
test('invented number triggers one rewrite', async () => {
  const run = await full(fake({ drafts: [{ ...good, email: good.email + ' We cut costs 90%.' }, good] }));
  assert.equal(run.status, 'READY');
  assert.equal(run.qa.rewritten, true);
});
test('draft that keeps failing needs an edit', async () => assert.equal((await full(fake({ drafts: [{ ...good, email: 'Too short' }] }))).status, 'NEEDS_EDIT'));
test('search outage fails visibly', async () => assert.equal((await full(fake({ searchFails: true }))).status, 'FAILED'));
test('old news is stale', () => {
  const s = scoreSignal({ quote: 'raised $30 million to expand', relevance: 5, summary: '' }, { title: '', text, date: '2020-01-01' });
  assert.match(s.excluded, /Stale/);
});
test('clean draft passes checks', () => assert.deepEqual(checkDraft(good, text), []));

test('recent bad news in rep notes holds outreach even with a good signal', async () => {
  const api = fake();
  const base = api.llm;
  api.llm = async (system, payload) => {
    const r = await base(system, payload);
    if (system.startsWith('Extract')) r.signals.push({ sourceId: 'REP', summary: 'Layoffs', quote: 'we announced layoffs this week', relevance: 1, sensitive: true });
    return r;
  };
  const run = await full(api, { notes: 'Her post: we announced layoffs this week.' });
  assert.equal(run.status, 'ON_HOLD');
  assert.equal(run.draft, undefined);
});
