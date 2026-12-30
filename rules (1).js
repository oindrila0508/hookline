// Deterministic business rules. The model reads and writes; these rules decide.
export const THRESHOLD = 50;
export const MAX_AGE_DAYS = 90;

export const norm = s => String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

export function quoteIsReal(quote, source) {
  const q = norm(quote).replace(/^["'.\s]+|["'.\s]+$/g, '');
  return q.length >= 15 && norm(`${source.title} ${source.text}`).includes(q);
}

export function ageInDays(date, now = Date.now()) {
  const t = Date.parse(date || '');
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 86400000));
}

const SENSITIVE = /\b(lay[\s-]?offs?|laid off|job cuts|cutting (jobs|staff)|bankruptcy|insolvency|lawsuit|sued|indicted|fraud|scandal|data breach|hacked|harassment|passed away|died|death of|divorce|illness|cancer)\b/i;

export const isSensitive = text => SENSITIVE.test(text);

export function scoreSignal(s, source, now = Date.now()) {
  const age = source.fromRep ? null : ageInDays(source.date, now);
  const relevance = Math.min(5, Math.max(0, Number(s.relevance) || 0));
  const parts = {
    relevance: relevance * 10,
    recency: source.fromRep ? 20 : age === null ? 5 : age <= 30 ? 30 : age <= MAX_AGE_DAYS ? 20 : 0,
    person: s.aboutPerson && (source.mentionsPerson || source.fromRep) ? 20 : 5
  };
  const score = parts.relevance + parts.recency + parts.person;
  let excluded = null;
  if (!quoteIsReal(s.quote, source)) excluded = 'Quote not found in the source (possible invention)';
  else if (s.sensitive || SENSITIVE.test(`${s.summary} ${s.quote}`)) excluded = 'Sensitive news: never used as a sales hook';
  else if ((age !== null && age > MAX_AGE_DAYS) || Number(s.monthsOld) > 3) excluded = 'Stale: older than 3 months';
  else if (age === null && !source.fromRep && !(s.monthsOld != null)) excluded = 'Undated: cannot show it is recent';
  else if (relevance < 2) excluded = 'Not relevant to what we sell';
  else if (score < THRESHOLD) excluded = `Too weak: ${score} is below ${THRESHOLD}`;
  return { ...s, age, score, parts, excluded, sensitiveBlock: excluded?.startsWith('Sensitive') || false };
}

const BANNED = ['i hope this email finds you well', 'i hope you are doing well', 'i came across your profile', 'synergy', 'game-changer', 'game changer', 'revolutionize', 'cutting-edge', 'touch base', 'quick question'];

const numbers = s => (String(s).match(/\d[\d,.]*/g) || []).map(n => n.replace(/[,.]+$/, '').replace(/,/g, ''));

export function checkDraft(draft, allowedText, level) {
  const problems = [];
  const body = String(draft.email || '');
  const words = body.split(/\s+/).filter(Boolean).length;
  if (words < 30) problems.push(`Email is too short (${words} words)`);
  if (words > 120) problems.push(`Email is too long (${words} words, limit 120)`);
  if (!draft.subject || draft.subject.split(/\s+/).length > 8) problems.push('Subject must be 1 to 8 words');
  if (!draft.linkedin || draft.linkedin.length > 300) problems.push('LinkedIn note must be 1 to 300 characters');
  const all = `${draft.subject} ${body} ${draft.linkedin}`;
  for (const p of BANNED) if (norm(all).includes(p)) problems.push(`Cliché: "${p}"`);
  if (level === 'role' && /\b(i (saw|read|noticed|came across)|congrat)/i.test(all)) problems.push('Claims to have seen something, but nothing specific was verified');
  if (/\[[^\]]*\]|\{\{|\}\}/.test(all)) problems.push('Unfilled placeholder');
  const allowed = new Set([...numbers(allowedText), '15', '20']);
  for (const n of new Set(numbers(all))) if (!allowed.has(n)) problems.push(`Number "${n}" is not in the evidence`);
  return problems;
}
