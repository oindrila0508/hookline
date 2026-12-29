// Local testing only. On Vercel, public/ and api/ are served automatically.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import handler from './api/run.js';

http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/run')) return handler(req, res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(await readFile(new URL('./public/index.html', import.meta.url)));
}).listen(process.env.PORT || 3000, () => console.log('http://localhost:' + (process.env.PORT || 3000)));
