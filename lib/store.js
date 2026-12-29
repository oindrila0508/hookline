// Run history. Uses Upstash Redis (REST) when configured, otherwise memory (local testing only).
const url = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const mem = new Map();

export const persistent = () => Boolean(url() && token());

async function redis(cmd) {
  const res = await fetch(url(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}` },
    body: JSON.stringify(cmd)
  });
  if (!res.ok) throw new Error(`Database error ${res.status}`);
  return (await res.json()).result;
}

export async function saveRun(run, isNew = false) {
  if (!persistent()) { mem.set(run.id, structuredClone(run)); return; }
  await redis(['SET', `run:${run.id}`, JSON.stringify(run)]);
  if (isNew) await redis(['LPUSH', 'runs', run.id]);
}

export async function getRun(id) {
  if (!persistent()) return mem.has(id) ? structuredClone(mem.get(id)) : null;
  const raw = await redis(['GET', `run:${id}`]);
  return raw ? JSON.parse(raw) : null;
}

export async function listRuns(limit = 50) {
  if (!persistent()) return [...mem.values()].filter(v => typeof v === "object").reverse().slice(0, limit);
  const ids = await redis(['LRANGE', 'runs', 0, limit - 1]);
  if (!ids.length) return [];
  const rows = await redis(['MGET', ...ids.map(i => `run:${i}`)]);
  return rows.filter(Boolean).map(r => JSON.parse(r));
}

// Protects your free API quota on a public link.
export async function countToday() {
  const key = `count:${new Date().toISOString().slice(0, 10)}`;
  if (!persistent()) { const n = (mem.get(key) || 0) + 1; mem.set(key, n); return n; }
  const n = await redis(['INCR', key]);
  if (n === 1) await redis(['EXPIRE', key, 172800]);
  return n;
}
