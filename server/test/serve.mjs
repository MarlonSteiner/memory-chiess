// npm run local: the accounts server on this computer, with nothing saved and pretend Google and Apple sign-ins.
// An ID token here is an unsigned one whose "sub" is taken as is. Never deployed as an API route.
import http from 'node:http';
import { accounts } from '../lib/accounts.js';

const files = new Map();
let n = 0;
const store = {
  async read(p) { const f = files.get(p); return f ? { data: structuredClone(f.data), etag: f.etag } : null; },
  async create(p, data) { if (files.has(p)) return false; files.set(p, { data, etag: ++n }); return true; },
  async update(p, data, etag) { if (files.get(p)?.etag !== etag) return false; files.set(p, { data, etag: ++n }); return true; },
  async remove(p) { files.delete(p); },
};
const identity = {
  verify: async (_, token) => { try { return { sub: JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub, client: 'local' }; } catch { return null; } },
  keep: async () => null,
  revoke: async () => {},
};
const handle = accounts(store, identity);

http.createServer(async (req, res) => {
  const head = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return res.writeHead(204, head).end();
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || '{}');
  if (body.action === 'test-balance') { // only here: empties a purse so the refill can be tried
    const user = files.get(`users/${body.id}.json`).data;
    Object.assign(user, { balance: body.balance, adAt: 0 });
    return res.writeHead(200, head).end('{}');
  }
  const { status, json } = await handle(body, (req.headers.authorization || '').replace(/^Bearer /, ''));
  res.writeHead(status, head).end(JSON.stringify(json));
}).listen(4191, '127.0.0.1', () => console.log('Accounts on http://localhost:4191'));
