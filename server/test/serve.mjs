// npm run local: the whole game on this computer, with its own accounts, nothing saved and pretend Google and Apple
// sign-ins. An ID token here is an unsigned one whose "sub" is taken as is. Never deployed as an API route.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accounts } from '../lib/accounts.js';
import { pgStore } from '../lib/pg-store.js';

const files = new Map();
let n = 0;
// With DATABASE_URL set, accounts go to the real database's test table instead (memory_chiess_test), to try the
// Postgres store end to end. The test page then can't list players.
const db = process.env.DATABASE_URL && pgStore(process.env.DATABASE_URL, 'memory_chiess_test', { max: 10 });
const store = db || {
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
// Emails stay here too: the codes show on the test page instead.
const inbox = [];
const mail = { ready: true, send: async (to, code) => { inbox.unshift({ to, code, at: new Date().toLocaleTimeString() }); console.log(`Code for ${to}: ${code}`); } };
// A fixed key for this computer only, so links and codes can be filed the way the server files them.
const handle = accounts(store, identity, mail, { key: process.env.FINGERPRINT_KEY || 'local-only-fingerprint-key-not-secret' });

const PORT = +process.env.PORT || 4192;
const HOST = process.env.HOST || '127.0.0.1'; // HOST=0.0.0.0 lets a phone on the same Wi-Fi in
const GAME = fileURLToPath(new URL('../../', import.meta.url));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const safe = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, body) => `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{font:17px system-ui;background:#ffd6e3;color:#5a3140;max-width:420px;margin:8vh auto;padding:0 16px;text-align:center}
a,button{display:block;width:100%;box-sizing:border-box;margin:10px 0;padding:14px;border:0;border-radius:16px;background:#fff8f2;color:#c93a6d;font:600 17px system-ui;text-decoration:none;cursor:pointer}</style><h1>${title}</h1>${body}`;

// The same files as the website, except that accounts and sign-ins stay on this computer.
async function gameFile(path) {
  const file = normalize(join(GAME, path.endsWith('/') ? `${path}index.html` : path));
  if (!file.startsWith(GAME) || !TYPES[extname(file)]) return null;
  let data = await readFile(file).catch(() => null);
  if (data && path === '/config.js') {
    data = String(data).replace(/api: '[^']*'/, "api: '/api/account'").replace("googleWeb: ''", "googleWeb: 'local'").replace("appleWeb: ''", "appleWeb: 'local'").replace('email: false', 'email: true');
  }
  if (data && path === '/signin.js') {
    data = String(data).replace('https://accounts.google.com/o/oauth2/v2/auth', '/pretend/google').replace('https://appleid.apple.com/auth/authorize', '/pretend/apple');
  }
  return data && { data, type: TYPES[extname(file)] };
}

// Stands in for Google's or Apple's own page.
function pretend(provider, q) {
  const back = (fields) => safe(`/#${new URLSearchParams({ state: q.get('state'), ...fields })}`);
  const as = (sub) => back({ id_token: `${b64({ alg: 'none' })}.${b64({ sub, nonce: q.get('nonce') })}.x` });
  return page(`Pretend ${provider}`, `<p>Who is signing in?</p><a href="${as('mia')}">Mia</a><a href="${as('lea')}">Lea</a>
<a href="${as(`new-${Date.now()}`)}">Someone new</a><a href="${back({ error: 'access_denied' })}">Cancel</a>`);
}

const players = () => [...files].filter(([p]) => p.startsWith('users/')).map(([p, f]) => ({ id: p.slice(6, -5), ...f.data }));
const testPage = () => page('Test players', `${players().map((u) => `<form method="post" action="/test/${encodeURIComponent(u.id)}"><button>Empty the purse of ${safe(u.name)} (${u.balance})</button></form>`).join('') || '<p>Nobody has signed in yet.</p>'}<h2>Emails</h2>${inbox.slice(0, 8).map((m) => `<p><b>${safe(m.code)}</b> for ${safe(m.to)}, ${safe(m.at)}</p>`).join('') || '<p>No codes sent yet.</p>'}<a href="/">Back to the game</a>`);
async function emptyPurse(id) {
  for (let i = 0; i < 6; i++) {
    const found = await store.read(`users/${id}.json`);
    if (!found || await store.update(`users/${id}.json`, { ...found.data, balance: 0, adAt: 0 }, found.etag)) return;
  }
}

http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const send = (status, type, data) => res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(data);
  if (pathname === '/api/account') {
    const head = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Content-Type': 'application/json' };
    if (req.method === 'OPTIONS') return res.writeHead(204, head).end();
    let raw = '';
    for await (const part of req) raw += part;
    const { status, json } = await handle(JSON.parse(raw || '{}'), (req.headers.authorization || '').replace(/^Bearer /, ''), req.socket.remoteAddress);
    return res.writeHead(status, head).end(JSON.stringify(json));
  }
  if (pathname.startsWith('/pretend/')) return send(200, 'text/html', pretend(pathname === '/pretend/apple' ? 'Apple' : 'Google', searchParams));
  if (pathname === '/test/inbox') return send(200, 'application/json', JSON.stringify(inbox));
  if (pathname.startsWith('/test')) {
    if (req.method === 'POST') {
      await emptyPurse(decodeURIComponent(pathname.slice(6)));
      return res.writeHead(303, { Location: '/test' }).end();
    }
    return send(200, 'text/html', testPage());
  }
  const file = await gameFile(decodeURIComponent(pathname));
  return file ? send(200, file.type, file.data) : send(404, 'text/plain', 'Not found');
}).listen(PORT, HOST, () => console.log(`Game on http://localhost:${PORT}, test players on http://localhost:${PORT}/test`));
