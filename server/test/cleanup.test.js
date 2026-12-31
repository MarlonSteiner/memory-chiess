// npm test: the daily cleanup against an in-memory store that remembers when each file was last written, like
// the updated_at column of the real table.
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { accounts } from '../lib/accounts.js';
import { sweep, IDLE_BATCH } from '../lib/cleanup.js';
import { allowed, cleanupRoute } from '../api/cleanup.js';

const DAY = 24 * 60 * 60 * 1000;
const PW = 'Tulpe-Wiese7';
const KEY = 'test-fingerprint-key-0123456789abcdef';

// A clock the tests can move forward. The server only reads Date.now().
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const later = (ms) => { ahead += ms; };
afterEach(() => { ahead = 0; });

function setup() {
  const files = new Map(); let n = 0; const revoked = [];
  const put = (p, data) => files.set(p, { data: structuredClone(data), etag: ++n, at: Date.now() });
  const store = {
    async read(p) { const f = files.get(p); return f ? { data: structuredClone(f.data), etag: f.etag } : null; },
    async create(p, data) { if (files.has(p)) return false; put(p, data); return true; },
    async update(p, data, etag) { if (files.get(p)?.etag !== etag) return false; put(p, data); return true; },
    async remove(p, etag) {
      if (etag !== undefined && files.get(p)?.etag !== etag) return false;
      files.delete(p);
      return true;
    },
    async removeOlder(prefix, before) {
      let gone = 0;
      for (const [p, f] of files) if (p.startsWith(prefix) && f.at < before.getTime()) { files.delete(p); gone++; }
      return gone;
    },
    async older(prefix, before, limit) {
      return [...files].filter(([p, f]) => p.startsWith(prefix) && f.at < before.getTime())
        .sort(([, a], [, b]) => a.at - b.at).slice(0, limit).map(([path, f]) => ({ path, etag: f.etag }));
    },
  };
  // A pretend Google and Apple: the ID token is taken as the account's sub.
  const identity = {
    verify: async (_, token) => (token ? { sub: token, client: 'web' } : null),
    keep: async (code) => (code ? { refresh: `r-${code}` } : null),
    revoke: async (x) => { revoked.push(x); },
  };
  const handle = accounts(store, identity, { ready: false }, { key: KEY, cost: { N: 2 ** 11, r: 8, p: 1 } });
  const call = (action, body = {}, token = '') => handle({ action, ...body }, token, '1.2.3.4');
  const run = (more = {}) => sweep(store, Date.now(), handle.expire, more.batch);
  return { files, store, revoked, handle, call, run };
}

test('an account idle for two years is removed like a deleted one: links gone, Apple ended, name free', async () => {
  const { files, revoked, call, run } = setup();
  assert.equal((await call('register', { username: 'Mia', password: PW })).status, 200);
  assert.equal((await call('enter', { provider: 'apple', idToken: 'a1', code: 'c1', username: 'Lea' })).status, 200);
  const links = () => [...files.keys()].filter((p) => p.startsWith('links/'));
  assert.equal(links().length, 1);
  later(729 * DAY);
  assert.equal((await run()).accounts, 0, 'not yet two years');
  later(2 * DAY);
  assert.equal((await run()).accounts, 2);
  assert.equal(files.has('users/mia.json'), false);
  assert.equal(files.has('users/lea.json'), false);
  assert.deepEqual(links(), [], 'no link points at a missing account');
  assert.deepEqual(revoked, [{ refresh: 'r-c1' }], 'the Apple sign-in is ended');
  assert.equal((await call('login', { username: 'mia', password: PW })).status, 401);
  assert.equal((await call('register', { username: 'mia', password: PW })).status, 200, 'the name is free again');
  assert.deepEqual((await call('enter', { provider: 'apple', idToken: 'a1' })).json, { needsName: true });
});

test('signing in, or opening the app while signed in, keeps an account', async () => {
  const { files, call, run } = setup();
  const idle = (await call('register', { username: 'old', password: PW })).json;
  assert.ok(idle.token);
  await call('register', { username: 'pwd', password: PW });
  const app = (await call('register', { username: 'app', password: PW })).json;
  const written = (id) => files.get(`users/${id}.json`).at;

  // Opening the app with a saved sign-in writes the account once that day, and not again the same day.
  later(100 * DAY);
  const before = written('app');
  assert.equal((await call('me', {}, app.token)).status, 200);
  assert.ok(written('app') > before, 'the first use of the day is written down');
  const once = files.get('users/app.json').etag;
  assert.equal((await call('me', {}, app.token)).status, 200);
  assert.equal(files.get('users/app.json').etag, once, 'a second use the same day writes nothing');

  // Signing in with the password writes the account too.
  later(300 * DAY);
  assert.equal((await call('login', { username: 'pwd', password: PW })).status, 200);
  assert.equal((await call('login', { username: 'app', password: PW })).status, 200); // the saved sign-in ran out (180 days)

  later(431 * DAY); // 831 days since the start, 431 since the last use of pwd and app
  assert.equal((await run()).accounts, 1);
  assert.equal(files.has('users/old.json'), false);
  assert.ok(files.has('users/pwd.json'));
  assert.ok(files.has('users/app.json'));
  assert.equal((await call('login', { username: 'pwd', password: PW })).status, 200);
});

test('an account used between the listing and the removal stays', async () => {
  const { files, store, handle, call } = setup();
  await call('register', { username: 'mia', password: PW });
  later(731 * DAY);
  const [listed] = await store.older('users/', new Date(Date.now() - 730 * DAY), 10);
  assert.equal(listed.path, 'users/mia.json');
  assert.equal((await call('login', { username: 'mia', password: PW })).status, 200);
  assert.equal(await handle.expire(listed.path, listed.etag), false);
  assert.ok(files.has('users/mia.json'));
  assert.equal(await handle.expire('users/../x.json', 1), false, 'only account files');
  assert.equal(await handle.expire('links/google/x.json', 1), false);
});

test('one run removes at most a batch of idle accounts; the next run goes on', async () => {
  const { files, run } = setup();
  const total = IDLE_BATCH + 5;
  for (let i = 0; i < total; i++) files.set(`users/u${String(i).padStart(4, '0')}.json`, { data: { name: `u${i}`, balance: 1 }, etag: `e${i}`, at: Date.now() - (800 * DAY) + i });
  const users = () => [...files.keys()].filter((p) => p.startsWith('users/')).length;
  assert.equal(IDLE_BATCH, 200);
  assert.equal((await run()).accounts, 200);
  assert.equal(users(), 5);
  assert.equal((await run({ batch: 2 })).accounts, 2);
  assert.equal((await run()).accounts, 3);
  assert.equal(users(), 0);
});

test('one account that fails to go does not stop the rest of the run', async () => {
  const { files, store, run } = setup();
  for (const id of ['aaa', 'bbb']) files.set(`users/${id}.json`, { data: { name: id }, etag: id, at: Date.now() - 800 * DAY });
  const { read } = store;
  store.read = async (p) => { if (p === 'users/aaa.json') throw new Error('store down'); return read(p); };
  const { error } = console;
  console.error = () => {};
  try {
    assert.equal((await run()).accounts, 1);
  } finally { console.error = error; }
  assert.ok(files.has('users/aaa.json'));
  assert.equal(files.has('users/bbb.json'), false);
});

test('the other folders are still cleaned, and accounts are left alone without the account rules', async () => {
  const { files, store } = setup();
  files.set('limits/x.json', { data: {}, etag: 1, at: Date.now() - 2 * DAY });
  files.set('users/x.json', { data: {}, etag: 2, at: Date.now() - 800 * DAY });
  assert.deepEqual(await sweep(store), { removed: 1, accounts: 0 });
  assert.ok(files.has('users/x.json'));
});

// A pretend Vercel request and response.
const res = () => ({ code: 0, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
const ask = async (route, authorization) => { const r = res(); await route({ headers: { authorization } }, r); return r; };

test('the cleanup route only runs for the right secret, compared in constant time', async () => {
  const { store, handle } = setup();
  const route = cleanupRoute(store, handle.expire);
  const had = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    for (const h of [undefined, '', 'Bearer ', 'Bearer undefined', 'Bearer null']) assert.equal((await ask(route, h)).code, 401, `no secret set: ${h}`);
    assert.equal(allowed('Bearer ', ''), false);
    process.env.CRON_SECRET = 'cron-secret-for-tests-only';
    for (const h of [undefined, '', 'Bearer ', 'Bearer cron-secret-for-tests', 'Bearer cron-secret-for-tests-only ', 'cron-secret-for-tests-only', ['Bearer cron-secret-for-tests-only']]) {
      assert.equal((await ask(route, h)).code, 401, String(h));
    }
    const ok = await ask(route, 'Bearer cron-secret-for-tests-only');
    assert.equal(ok.code, 200);
    assert.deepEqual(ok.body, { removed: 0, accounts: 0 });
  } finally {
    if (had === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = had;
  }
});

test('a database outage is a plain 500 that names no secret', async () => {
  const { store, handle } = setup();
  const secret = 'cron-secret-for-tests-only';
  store.older = async () => { throw Object.assign(new Error(`connect failed for postgres://mc_server:${secret}@db`), { code: 'ECONNREFUSED' }); };
  store.removeOlder = store.older;
  const route = cleanupRoute(store, handle.expire);
  const had = process.env.CRON_SECRET;
  const logged = [];
  const { error } = console;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    process.env.CRON_SECRET = secret;
    const r = await ask(route, `Bearer ${secret}`);
    assert.equal(r.code, 500);
    assert.deepEqual(r.body, { error: 'Cleanup failed.' });
  } finally {
    console.error = error;
    if (had === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = had;
  }
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes(secret) && !logged[0].includes('postgres://'), logged[0]);
  assert.match(logged[0], /ECONNREFUSED/);
});
