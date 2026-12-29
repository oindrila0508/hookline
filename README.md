# Hookline

Prospect in, evidence-backed outreach draft out, reviewed by a human. Nothing is sent automatically.

Stages: input check, web research (Tavily), identity check, signal extraction (Gemini), rule-based scoring, draft, fact-check, human review.

The model reads and writes. Code decides: quotes must exist in their source, scores are formula-based, sensitive news holds outreach, unsupported numbers fail the draft.

Deploy on Vercel with `GEMINI_API_KEY`, `TAVILY_API_KEY` and an Upstash Redis database. Optional: `GEMINI_MODEL`, `ACCESS_CODE`, `DAILY_LIMIT`.

Local: `npm test`, or set the variables and run `npm start`.
