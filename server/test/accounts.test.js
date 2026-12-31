// npm test: the account rules against an in-memory store, with real signed tokens.
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, scryptSync } from 'node:crypto';
import test, { afterEach } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import { accounts } from '../lib/accounts.js';
import { identity } from '../lib/identity.js';
import { canGetMail, mail as realMail } from '../lib/mail.js';

const pair = await generateKeyPair('RS256');
const stranger = await generateKeyPair('RS256');
const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'k', alg: 'RS256' }] });
const PROVIDERS = {
  google: { keys, issuer: ['https://accounts.google.com'], audience: ['web', 'ios'] },
  apple: { keys, issuer: ['https://appleid.apple.com'], audience: ['app'] },
};
const jwt = (provider, sub, { aud, key = pair.privateKey, exp = '1h' } = {}) => new SignJWT({})
  .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setSubject(sub).setIssuer(PROVIDERS[provider].issuer[0])
  .setAudience(aud ?? PROVIDERS[provider].audience[0]).setIssuedAt().setExpirationTime(exp).sign(key);

const PW = 'Tulpe-Wiese7'; // good enough for a new account
const PW2 = 'Kiesel-Bach9';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const KEY = 'test-fingerprint-key-0123456789abcdef'; // the server's FINGERPRINT_KEY in these tests
const tag = (s) => createHmac('sha256', KEY).update(s).digest('hex');
// A pretend DNS, so no test asks the real one. Each kind of record is a list, an error code, or 'hang'.
const DOMAINS = {
  'nowhere.example': { mx: 'ENOTFOUND', a: 'ENOTFOUND', aaaa: 'ENOTFOUND' },
  'nomail.example': { mx: 'ENODATA', a: 'ENODATA', aaaa: 'ENODATA' },
  'half.example': { mx: 'ENODATA', a: 'ENOTFOUND', aaaa: 'ENODATA' },
  'webonly.example': { mx: 'ENODATA', a: ['192.0.2.1'], aaaa: 'ENODATA' },
  'broken.example': { mx: 'ESERVFAIL', a: 'ENODATA', aaaa: 'ENODATA' },
  'mixed.example': { mx: 'ENOTFOUND', a: 'ETIMEOUT', aaaa: 'ENOTFOUND' },
  'slow.example': { mx: 'hang', a: 'hang', aaaa: 'hang' },
  'nullmx.example': { mx: [{ exchange: '', priority: 0 }], a: ['192.0.2.1'], aaaa: 'ENODATA' },
};
const dnsOf = (table) => {
  const ask = (kind) => async (domain) => {
    const r = (table[domain] ?? { mx: [{ exchange: `mx.${domain}`, priority: 10 }], a: 'ENODATA', aaaa: 'ENODATA' })[kind];
    if (r === 'hang') return new Promise(() => {});
    if (typeof r === 'string') throw Object.assign(new Error(r), { code: r });
    return r;
  };
  return { resolveMx: ask('mx'), resolve4: ask('a'), resolve6: ask('aaaa') };
};
// A phone's room signing key, as the game sends it: the raw P-256 public key in base64url (87 characters).
const newKey = () => {
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url');
};

// A clock the tests can move forward. The server only reads Date.now().
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const later = (ms) => { ahead += ms; };
afterEach(() => { ahead = 0; });

const CHEAP = { N: 2 ** 11, r: 8, p: 1 }; // a cheap scrypt cost, so the tests stay fast
function setup({ key = KEY, cost = CHEAP } = {}) {
  const files = new Map(); let n = 0; const revoked = []; const codes = new Set(); const reads = [];
  let broken = () => false; // makes the store fail on chosen writes
  const store = {
    async read(p) { reads.push(p); const f = files.get(p); return f ? { data: structuredClone(f.data), etag: f.etag } : null; },
    async create(p, data) { if (await broken('create', p)) throw new Error('store down'); if (files.has(p)) return false; files.set(p, { data: structuredClone(data), etag: ++n }); return true; },
    async update(p, data, etag) { if (broken('update', p)) throw new Error('store down'); if (files.get(p)?.etag !== etag) return false; files.set(p, { data: structuredClone(data), etag: ++n }); return true; },
    async remove(p) { if (broken('remove', p)) throw new Error('store down'); files.delete(p); },
  };
  const who = {
    verify: (p, t) => identity.verify(p, t, PROVIDERS),
    keep: async (code, client) => { // like Apple, takes each code once
      if (!code || codes.has(code)) return null;
      codes.add(code);
      return { refresh: `r-${code}`, client };
    },
    revoke: async (x) => { revoked.push(x); },
  };
  const inbox = [];
  const dns = dnsOf(DOMAINS);
  const mail = {
    ready: true, down: false,
    async send(to, code) { if (this.down) throw new Error('mail down'); inbox.unshift({ to, code }); },
    reachable: (address) => canGetMail(address.split('@').pop(), dns, 200),
  };
  const handle = accounts(store, who, mail, { key, ...(cost && { cost }) });
  // Each signed-in phone sends its own signing key with every room request, unless a test gives another.
  const keys = new Map();
  const keyOf = (token) => { if (!keys.has(token)) keys.set(token, newKey()); return keys.get(token); };
  const call = (action, body = {}, token = '', ip) => handle({ action, ...(action === 'room' && { key: keyOf(token) }), ...body }, token, ip);
  return { files, reads, revoked, inbox, mail, keyOf, fail: (when = () => false) => { broken = when; }, call, user: (id) => files.get(`users/${id}.json`).data };
}

const quiet = async (run) => { // the server logs what went wrong; expected here
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  try { return await run(); } finally { console.error = error; console.log = log; }
};

// Players at one table: they sign up, open a room, start a game in it, and (unless told not to) bet.
async function table(names = ['ann', 'bob'], { game = 'abcdefgh1', bet = 50000, stake = true, players = names.map((x) => x.toLowerCase()) } = {}) {
  const all = setup();
  const seats = {};
  for (const username of names) seats[username] = (await all.call('register', { username, password: PW })).json;
  const host = seats[names[0]].token;
  const { code } = (await all.call('room', { op: 'open' }, host)).json;
  for (const n of names.slice(1)) assert.equal((await all.call('room', { op: 'join', code }, seats[n].token)).status, 200);
  const start = (more = {}) => all.call('room', { op: 'start', code, game, bet, players, ...more }, host);
  assert.equal((await start()).status, 200);
  if (stake) for (const n of names.filter((x) => players.includes(x.toLowerCase()))) assert.equal((await all.call('stake', { game, bet }, seats[n].token)).status, 200);
  const settle = (n, more = {}) => all.call('settle', { game, winners: ['ann'], ...more }, seats[n].token);
  return { ...all, seats, settle, start, code, game, bet };
}

test('password accounts still work, and old ones without the new fields too', async () => {
  const { call, user, files } = setup();
  const a = await call('register', { username: 'Mia', password: PW });
  assert.equal(a.json.balance, 100000);
  assert.deepEqual(a.json.links, []);
  delete user('mia').ads;
  assert.equal((await call('login', { username: 'mia', password: PW })).status, 200);
  assert.equal((await call('login', { username: 'mia', password: 'wrong12' })).status, 401);
  assert.equal((await call('register', { username: 'MIA', password: PW })).status, 409);
  // An account from before the new password rules, with a six-character password and old bare sessions.
  const salt = 'oldsalt';
  files.set('users/old.json', { data: { name: 'Old', balance: 7000, salt, hash: scryptSync('secret', salt, 32).toString('hex'), sessions: ['x'], fails: 0, lockedUntil: 0 }, etag: 'o' });
  const back = await call('login', { username: 'old', password: 'secret' });
  assert.equal(back.status, 200);
  assert.equal(back.json.balance, 7000);
  assert.equal((await call('me', {}, back.json.token)).status, 200);
});

test('new passwords: 8 or more, not common, not the name, not one repeated character', async () => {
  const { call, files } = setup();
  for (const password of ['secret1', 'short', 'password', 'Password1', '12345678', 'QWERTYUIOP', 'aaaaaaaa', '99999999999', 'xxMiaxx12', 'mia12345', 7, undefined, 'a'.repeat(73)]) {
    assert.equal((await call('register', { username: 'Mia', password })).status, 400, String(password));
  }
  assert.ok(![...files.keys()].some((p) => p.startsWith('users/')));
  assert.equal((await call('register', { username: 'Mia', password: PW })).status, 200);
});

test('Google: asks for a name, makes the account, then signs straight in', async () => {
  const { call } = setup();
  const idToken = await jwt('google', 'g1');
  assert.deepEqual((await call('enter', { provider: 'google', idToken })).json, { needsName: true });
  assert.equal((await call('enter', { provider: 'google', idToken, username: 'x' })).status, 400);
  const made = await call('enter', { provider: 'google', idToken, username: 'Lea' });
  assert.equal(made.json.name, 'Lea');
  assert.equal(made.json.password, false);
  const again = await call('enter', { provider: 'google', idToken: await jwt('google', 'g1', { aud: 'ios' }) });
  assert.equal(again.json.name, 'Lea');
  assert.equal((await call('me', {}, again.json.token)).status, 200);
  assert.equal((await call('login', { username: 'lea', password: 'anything' })).status, 401);
  assert.equal((await call('enter', { provider: 'google', idToken: await jwt('google', 'g2'), username: 'lea' })).status, 409);
});

test('bad tokens are refused', async () => {
  const { call } = setup();
  const bad = {
    'signed by someone else': await jwt('google', 'g1', { key: stranger.privateKey }),
    'for another app': await jwt('google', 'g1', { aud: 'other' }),
    expired: await jwt('google', 'g1', { exp: Math.floor(Date.now() / 1000) - 3600 }),
    'from Apple, sent as Google': await jwt('apple', 'a1'),
    nonsense: 'a.b.c',
  };
  for (const [why, idToken] of Object.entries(bad)) assert.equal((await call('enter', { provider: 'google', idToken })).status, 403, why);
  assert.equal((await call('enter', { provider: 'constructor', idToken: bad.expired })).status, 403);
});

test('unsigned and HS256 tokens are a 403, not a crash; only a key timeout is the server\'s problem', async () => {
  const { call } = setup();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: 'g1', iss: 'https://accounts.google.com', aud: 'web', iat: now, exp: now + 3600 };
  const forged = {
    'alg none': `${b64({ alg: 'none' })}.${b64(claims)}.`,
    'alg none, kid set': `${b64({ alg: 'none', kid: 'k' })}.${b64(claims)}.`,
    HS256: await new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: 'k' }).sign(new TextEncoder().encode('guessed')),
    'header not JSON': `${Buffer.from('{').toString('base64url')}.${b64(claims)}.x`,
    'unknown key': await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'other' }).sign(pair.privateKey),
    'not a string': 42,
    'far too long': 'a'.repeat(5000),
  };
  for (const [why, idToken] of Object.entries(forged)) {
    const got = await quiet(() => call('enter', { provider: 'google', idToken }));
    assert.equal(got.status, 403, why);
  }
  const timeout = Object.assign(new Error('timed out'), { code: 'ERR_JWKS_TIMEOUT' });
  const slow = { google: { keys: async () => { throw timeout; }, issuer: ['https://accounts.google.com'], audience: ['web'] } };
  await assert.rejects(identity.verify('google', await jwt('google', 'g1'), slow), (e) => e.code === 'ERR_JWKS_TIMEOUT');
});

test('action names from Object.prototype are unknown requests', async () => {
  const { call } = setup();
  for (const action of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'isPrototypeOf', undefined, 7]) {
    const got = await call(action);
    assert.equal(got.status, 400, String(action));
    assert.deepEqual(got.json, { error: 'Unknown request.' });
  }
});

test('connecting to an existing account keeps its money', async () => {
  const { call, user } = setup();
  const mia = (await call('register', { username: 'mia', password: PW })).json;
  user('mia').balance = 42000;
  const idToken = await jwt('apple', 'a1');
  const joined = await call('enter', { provider: 'apple', idToken, code: 'c' }, mia.token);
  assert.deepEqual(joined.json.links, ['apple']);
  const back = await call('enter', { provider: 'apple', idToken });
  assert.equal(back.json.balance, 42000);
  const bob = (await call('register', { username: 'bob', password: PW })).json;
  assert.equal((await call('enter', { provider: 'apple', idToken }, bob.token)).status, 409);
});

test('deleting removes the links, ends the Apple sign-in and frees the name', async () => {
  const { call, files, revoked } = setup();
  const idToken = await jwt('apple', 'a1');
  const a = (await call('enter', { provider: 'apple', idToken, code: 'c1', username: 'Ana' })).json;
  assert.equal((await call('delete', { name: 'nope' }, a.token)).status, 403);
  assert.equal((await call('delete', {}, a.token)).status, 403);
  assert.equal((await call('delete', { name: ' ana ' }, a.token)).status, 200);
  assert.deepEqual([...files.keys()], []);
  assert.deepEqual(revoked, [{ refresh: 'r-c1', client: 'app' }]);
  assert.deepEqual((await call('enter', { provider: 'apple', idToken })).json, { needsName: true });
});

test('three ads refill an empty purse, and only an empty one', async () => {
  const { call, user } = setup();
  const a = (await call('register', { username: 'mia', password: PW })).json;
  assert.equal((await call('ad', {}, a.token)).status, 409);
  user('mia').balance = 500;
  assert.equal((await call('ad', {}, a.token)).json.ads, 1);
  assert.equal((await call('ad', {}, a.token)).status, 429);
  user('mia').adAt = 0;
  assert.equal((await call('ad', {}, a.token)).json.ads, 2);
  user('mia').adAt = 0;
  const full = (await call('ad', {}, a.token)).json;
  assert.deepEqual([full.ads, full.balance], [0, 100000]);
  user('mia').adAt = 0;
  assert.equal((await call('ad', {}, a.token)).status, 409);
  assert.equal((await call('ad')).status, 401);
});

test('bets still pay out', async () => {
  const { settle, user } = await table(['ann', 'bob'], { bet: 1500 });
  assert.deepEqual((await settle('ann')).json, { pending: true });
  assert.equal((await settle('bob')).json.delta, -1500);
  assert.equal((await settle('ann')).json.delta, 1500);
  assert.deepEqual([user('ann').balance, user('bob').balance], [101500, 98500]);
  assert.deepEqual([user('ann').pledges, user('bob').pledges], [{}, {}], 'the coins are free again');
});

test('a link left over from a deleted account never opens a new account with that name', async () => {
  const { call, fail } = setup();
  const old = await jwt('google', 'g1');
  const mia = (await call('enter', { provider: 'google', idToken: old, username: 'mia' })).json;
  fail((what, p) => what === 'remove' && p.startsWith('links/'));
  await quiet(() => call('delete', { name: 'mia' }, mia.token));
  fail();
  assert.equal((await call('enter', { provider: 'google', idToken: await jwt('google', 'g3'), username: 'mia' })).status, 200);
  assert.deepEqual((await call('enter', { provider: 'google', idToken: old })).json, { needsName: true });
});

test('two sign-ins connected at once leave one link, and deleting leaves none', async () => {
  const { call, files } = setup();
  const mia = (await call('register', { username: 'mia', password: PW })).json;
  const both = await Promise.all(['g1', 'g2'].map(async (g) => call('enter', { provider: 'google', idToken: await jwt('google', g) }, mia.token)));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  assert.equal([...files.keys()].filter((p) => p.startsWith('links/')).length, 1);
  assert.equal((await call('delete', { password: PW }, mia.token)).status, 200);
  assert.deepEqual([...files.keys()], []);
});

test('a sign-up that breaks halfway can simply be tried again', async () => {
  const { call, fail } = setup();
  const body = { provider: 'google', idToken: await jwt('google', 'g1'), username: 'mia' };
  fail((what, p) => what === 'create' && p.startsWith('links/'));
  assert.equal((await quiet(() => call('enter', body))).status, 500);
  fail((what, p) => (what === 'create' && p.startsWith('links/')) || what === 'remove'); // not even cleaned up
  assert.equal((await quiet(() => call('enter', body))).status, 500);
  fail();
  assert.equal((await call('enter', body)).json.name, 'mia');
  assert.equal((await call('enter', { ...body, username: undefined })).json.name, 'mia');
});

test('a taken name does not use up the Apple code', async () => {
  const { call, revoked } = setup();
  await call('register', { username: 'mia', password: PW });
  const body = { provider: 'apple', idToken: await jwt('apple', 'a1'), code: 'once' };
  assert.equal((await call('enter', { ...body, username: 'mia' })).status, 409);
  const made = (await call('enter', { ...body, username: 'mia2' })).json;
  await call('delete', { name: 'mia2' }, made.token);
  assert.equal(revoked.length, 1);
});

test('a burst of guesses runs into the lockout', async () => {
  const { call } = setup();
  await call('register', { username: 'mia', password: PW });
  const ip = '6.6.6.6';
  const tries = await quiet(() => Promise.all(Array.from({ length: 30 }, (_, i) => call('login', { username: 'mia', password: i === 29 ? PW : `wrong${i}xx` }, '', ip))));
  assert.ok(tries.filter((t) => t.status === 401).length <= 8);
  assert.notEqual(tries[29].status, 200);
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong12' }, '', ip);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', ip)).status, 429);
});

test('wrong passwords lock only the place guessing; the owner still signs in from elsewhere', async () => {
  const { call, files } = setup();
  await call('register', { username: 'mia', password: PW });
  const wrong = (ip, username = 'mia') => call('login', { username, password: 'wrong-pass' }, '', ip);
  for (let i = 0; i < 8; i++) assert.equal((await wrong('6.6.6.6')).status, 401);
  assert.equal((await wrong('6.6.6.6')).status, 429);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '6.6.6.6')).status, 429, 'even the right password, from there');
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '::ffff:6.6.6.6')).status, 429, 'the same place written as IPv6');
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '7.7.7.7')).status, 200, 'the owner, elsewhere');
  // A home's IPv6 block (a /48) is one place, whatever address or /64 in it is used.
  for (let i = 0; i < 8; i++) assert.equal((await wrong(`2001:db8:1:${i + 1}::1`)).status, 401);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '2001:0db8:0001:0002:abcd::9')).status, 429);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '2001:db8:1:ffff::1')).status, 429, 'another /64 of the same /48');
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '2001:db8:2::1')).status, 200);
  // Ten minutes later the place may try again.
  later(11 * MIN);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '6.6.6.6')).status, 200);
  // Right passwords take their try back, so signing in often from one place never locks it.
  for (let i = 0; i < 10; i++) assert.equal((await call('login', { username: 'mia', password: PW }, '', '5.5.5.5')).status, 200);
  assert.ok(!JSON.stringify([...files]).includes('6.6.6.6'), 'the internet address is not stored');
});

test('one place guessing at many accounts stops after 60 an hour', async () => {
  const { call } = setup();
  const names = ['amy', 'ben', 'cal', 'dan', 'eli', 'fay', 'gus', 'hal', 'eve'];
  for (const username of names) await call('register', { username, password: PW });
  const ip = '5.5.5.5';
  for (const [username, times] of [['amy', 8], ['ben', 8], ['cal', 8], ['dan', 8], ['eli', 8], ['fay', 8], ['gus', 8], ['hal', 4]]) {
    for (let i = 0; i < times; i++) assert.equal((await quiet(() => call('login', { username, password: 'wrong-pass' }, '', ip))).status, 401);
  }
  assert.equal((await call('login', { username: 'eve', password: 'wrong-pass' }, '', ip)).status, 429);
  assert.equal((await call('login', { username: 'eve', password: PW }, '', ip)).status, 429);
  assert.equal((await call('login', { username: 'eve', password: PW }, '', '4.4.4.4')).status, 200);
  later(61 * MIN);
  assert.equal((await call('login', { username: 'eve', password: PW }, '', ip)).status, 200);
});

test('40 wrong passwords from many places within an hour lock the account itself for a while', async () => {
  const { call, user } = setup();
  await call('register', { username: 'mia', password: PW });
  await quiet(async () => {
    for (let place = 1; place <= 5; place++) {
      for (let i = 0; i < 8; i++) assert.equal((await call('login', { username: 'mia', password: 'wrong-pass' }, '', `10.0.0.${place}`)).status, 401);
    }
  });
  assert.ok(user('mia').lockedUntil > Date.now());
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '7.7.7.7')).status, 429, 'locked everywhere');
  later(11 * MIN);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '7.7.7.7')).status, 200);
  assert.equal(user('mia').fails, 0);
});

test('fewer than 40 wrong passwords spread over more than an hour never lock the account', async () => {
  const { call, user } = setup();
  await call('register', { username: 'mia', password: PW });
  for (let place = 1; place <= 4; place++) for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong-pass' }, '', `10.0.0.${place}`);
  later(61 * MIN);
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong-pass' }, '', '10.0.1.1');
  assert.equal(user('mia').lockedUntil, 0);
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '7.7.7.7')).status, 200);
});

test('each lock of the whole account within a day is longer, and the count of wrong passwords stays', async () => {
  const { call, user } = setup();
  await call('register', { username: 'mia', password: PW });
  let n = 0; // every wrong password comes from a new place, so only the account-wide count can stop them
  const wrong = () => call('login', { username: 'mia', password: 'wrong-pass' }, '', `10.1.${Math.floor(n / 200)}.${n++ % 200}`);
  const owner = () => call('login', { username: 'mia', password: PW }, '', '7.7.7.7');
  const lockLeft = () => user('mia').lockedUntil - Date.now();
  await quiet(async () => {
    for (let i = 0; i < 40; i++) assert.equal((await wrong()).status, 401);
    assert.ok(lockLeft() > 9 * MIN && lockLeft() <= 10 * MIN, 'first lock: 10 minutes');
    assert.equal(user('mia').fails, 40, 'the count is not wiped when the lock starts');
    assert.equal((await wrong()).status, 429);
    later(11 * MIN);
    assert.equal((await wrong()).status, 401, 'one more wrong password after the lock...');
    assert.ok(lockLeft() > 59 * MIN && lockLeft() <= HOUR, '...starts the second lock: an hour');
    assert.equal((await owner()).status, 429);
    later(61 * MIN);
    // More than an hour since the last wrong password, so the count starts again; the locks of the day stay.
    for (let i = 0; i < 39; i++) assert.equal((await wrong()).status, 401);
    assert.equal(user('mia').lockedUntil < Date.now(), true);
    assert.equal((await wrong()).status, 401);
    assert.ok(lockLeft() > 23 * HOUR && lockLeft() <= DAY, 'third lock: a day');
    assert.equal(n, 82, 'only 81 passwords were looked at (one try was refused) in over an hour, then a day of rest');
    later(DAY + MIN);
    assert.equal((await owner()).status, 200);
    assert.equal(user('mia').fails, 0);
    // A day without locks: the next lock is short again.
    for (let i = 0; i < 40; i++) await wrong();
    assert.ok(lockLeft() > 9 * MIN && lockLeft() <= 10 * MIN);
  });
});

test('guesses that arrive together when a lock starts do not make it longer', async () => {
  const { call, user } = setup();
  await call('register', { username: 'mia', password: PW });
  await quiet(() => Promise.all(Array.from({ length: 48 }, (_, i) => call('login', { username: 'mia', password: 'wrong-pass' }, '', `10.2.0.${i + 1}`))));
  assert.equal(user('mia').locks.length, 1);
  assert.ok(user('mia').lockedUntil - Date.now() <= 10 * MIN);
});

test('passwords: the cost is kept with each scramble, and old scrambles are redone at the next sign-in', async () => {
  const { call, user, files } = setup();
  await call('register', { username: 'Mia', password: PW });
  const mia = user('mia');
  assert.deepEqual(mia.kdf, { alg: 'scrypt', ...CHEAP });
  assert.equal(mia.hash, scryptSync(PW, mia.salt, 32, CHEAP).toString('hex'));
  // An account from before costs were kept: Node's default cost, no kdf.
  const salt = 'oldsalt';
  const old = scryptSync('secret', salt, 32).toString('hex');
  files.set('users/old.json', { data: { name: 'Old', balance: 7000, salt, hash: old, sessions: [], fails: 0, lockedUntil: 0 }, etag: 'o' });
  assert.equal((await call('login', { username: 'old', password: 'nope-nope' })).status, 401);
  assert.equal(user('old').hash, old, 'a wrong password changes nothing');
  assert.equal((await call('login', { username: 'old', password: 'secret' })).status, 200);
  const now = user('old');
  assert.deepEqual(now.kdf, { alg: 'scrypt', ...CHEAP });
  assert.notEqual(now.salt, salt);
  assert.equal(now.hash, scryptSync('secret', now.salt, 32, CHEAP).toString('hex'));
  assert.equal((await call('login', { username: 'old', password: 'secret' })).status, 200, 'and it still signs in');
  assert.equal(user('old').hash, now.hash, 'a scramble at today\'s cost is left alone');
  // An old scramble at another cost that was saved with it.
  const strong = { N: 2 ** 12, r: 8, p: 1 };
  files.set('users/eve.json', { data: { name: 'Eve', balance: 1, salt, hash: scryptSync(PW2, salt, 32, strong).toString('hex'), kdf: { alg: 'scrypt', ...strong }, sessions: [] }, etag: 'e' });
  assert.equal((await call('login', { username: 'eve', password: PW2 })).status, 200);
  assert.deepEqual(user('eve').kdf, { alg: 'scrypt', ...CHEAP });
});

test('passwords: the real cost is scrypt N=2^17, and unknown names pay it too', async () => {
  const { call, user } = setup({ cost: null });
  await call('register', { username: 'Mia', password: PW });
  assert.deepEqual(user('mia').kdf, { alg: 'scrypt', N: 2 ** 17, r: 8, p: 1 });
  await call('enter', { provider: 'google', idToken: await jwt('google', 'g1'), username: 'lea' });
  // Node's default cost takes about 50 ms; today's about 8 times as long.
  for (const username of ['nobody', 'lea', 'mia']) {
    const t0 = realNow();
    assert.equal((await call('login', { username, password: 'whatever1' }, '', '3.3.3.3')).status, 401);
    assert.ok(realNow() - t0 >= 150, `${username} paid today's cost`);
  }
});

test('signing out everywhere else keeps only this phone', async () => {
  const { call, user } = setup();
  const first = (await call('register', { username: 'mia', password: PW })).json.token;
  const second = (await call('login', { username: 'mia', password: PW })).json.token;
  const third = (await call('login', { username: 'mia', password: PW })).json.token;
  assert.deepEqual((await call('signOutOthers', {}, second)).json, { ok: true });
  assert.equal((await call('me', {}, first)).status, 401);
  assert.equal((await call('me', {}, third)).status, 401);
  assert.equal((await call('me', {}, second)).status, 200, 'the phone asking stays signed in');
  assert.equal(user('mia').sessions.length, 1);
  assert.equal((await call('signOutOthers', {}, first)).status, 401);
  assert.equal((await call('signOutOthers', {})).status, 401);
});

test('changing the password needs the old one, ends the other sign-ins and keeps this one', async () => {
  const { call, user } = setup();
  const mine = (await call('register', { username: 'mia', password: PW })).json.token;
  const other = (await call('login', { username: 'mia', password: PW })).json.token;
  const change = (password, newPassword, token = mine) => call('changePassword', { password, newPassword }, token);
  assert.equal((await change(PW, 'password')).status, 400, 'the rules for new passwords hold');
  assert.equal((await change(PW, 'mia-secret')).status, 400, 'not the name');
  assert.equal((await change(PW, undefined)).status, 400);
  const wrong = await change('wrong-pass', PW2);
  assert.deepEqual([wrong.status, wrong.json.error], [403, 'Wrong password.'], 'a 403, never a 401');
  assert.equal((await change('x'.repeat(100000), PW2)).status, 403, 'a password longer than any is wrong at once');
  assert.equal(user('mia').passwordFails, 1, 'and costs no try');
  assert.equal((await call('me', {}, mine)).status, 200, 'still signed in');
  assert.deepEqual((await change(PW, PW2)).json, { ok: true });
  assert.equal((await call('me', {}, mine)).status, 200, 'this phone stays signed in');
  assert.equal((await call('me', {}, other)).status, 401, 'the other phone is signed out');
  assert.deepEqual(user('mia').kdf, { alg: 'scrypt', ...CHEAP });
  assert.equal(user('mia').hash, scryptSync(PW2, user('mia').salt, 32, CHEAP).toString('hex'));
  assert.equal((await call('login', { username: 'mia', password: PW })).status, 401, 'the old password stops working');
  assert.equal((await call('login', { username: 'mia', password: PW2 })).status, 200);
  assert.equal((await change(PW, PW2, other)).status, 401);
  assert.equal((await change(PW, PW2, '')).status, 401);
  // Accounts without a password have none to change.
  const lea = await call('enter', { provider: 'google', idToken: await jwt('google', 'g1'), username: 'lea' });
  assert.equal((await change('whatever1', PW2, lea.json.token)).status, 400);
});

test('changing the password: wrong old passwords run out after 8 tries, and a stranger\'s login lock does not block it', async () => {
  const { call } = setup();
  const mine = (await call('register', { username: 'mia', password: PW })).json.token;
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong-pass' }, '', '6.6.6.6');
  for (let i = 0; i < 8; i++) assert.equal((await call('changePassword', { password: 'wrong-pass', newPassword: PW2 }, mine)).status, 403);
  assert.equal((await call('changePassword', { password: PW, newPassword: PW2 }, mine)).status, 429, 'even the right one, for a while');
  assert.equal((await call('me', {}, mine)).status, 200, 'still signed in');
  later(11 * MIN);
  assert.deepEqual((await call('changePassword', { password: PW, newPassword: PW2 }, mine)).json, { ok: true });
});

test('names: offensive ones are refused for new accounts, ordinary ones that hold such letters are not', async () => {
  const { call, files } = setup();
  for (const username of ['fuck', 'FUCK', 'xXfuckXx', 'N1gg3r', 'n1gga', 'Wh0re99', 'pu55y_69', 'Cunt69', 'big-c0ck', 'Cunt', 'c-u-n-t', 'Sex', '5lut', 'R4pist', 'hitler88', 'Faggot']) {
    const got = await call('register', { username, password: PW });
    assert.deepEqual([got.status, got.json.error], [400, 'Please choose another name.'], username);
  }
  for (const username of ['Scunthorpe', 'Cassie', 'Class', 'Peacock', 'Hancock', 'Cocktail', 'Grape', 'Therapist', 'Analyst',
    'Ashita', 'Dickens', 'Titan', 'Raccoon', 'Spice', 'Sussex', 'Sextant', 'Nazir', 'Shiitake', 'Basement', 'Penistone',
    'Fukuoka', 'Torpedo', 'Homer', 'Leo1', 'R2D2', 'mia_77',
    // People's names that are also rude words somewhere, and names whose number at the end looks like a letter.
    'Dick', 'Kike', 'Semen', 'Hooker', 'Ana1', 'Ana_1', 'Ana-15']) {
    assert.equal((await call('register', { username, password: PW })).status, 200, username);
  }
  // The same for a new account made with Google or email.
  assert.equal((await call('enter', { provider: 'google', idToken: await jwt('google', 'g5'), username: 'fuck' })).json.error, 'Please choose another name.');
  assert.equal((await call('enter', { provider: 'email', email: 'mia@example.com', pin: '123456', username: 'fuck' })).json.error, 'Please choose another name.');
  // An account that already has such a name still signs in.
  const salt = 'oldsalt';
  files.set('users/sex.json', { data: { name: 'Sex', balance: 1, salt, hash: scryptSync(PW, salt, 32).toString('hex'), sessions: [] }, etag: 's' });
  const back = await call('login', { username: 'Sex', password: PW });
  assert.equal(back.status, 200);
  assert.equal((await call('me', {}, back.json.token)).status, 200);
  // Also one whose Google link never got saved: the sign-in finishes it instead of refusing the name.
  const path = `links/google/${tag('g9')}.json`;
  files.set('users/slut.json', { data: { name: 'Slut', balance: 1, sessions: [], links: { google: { path } } }, etag: 'u' });
  const google = await call('enter', { provider: 'google', idToken: await jwt('google', 'g9'), username: 'Slut' });
  assert.equal(google.status, 200);
  assert.deepEqual(files.get(path).data, { id: 'slut' });
});

test('unknown names and accounts without a password take the same path and answer 401', async () => {
  const { call, files } = setup();
  await call('enter', { provider: 'google', idToken: await jwt('google', 'g1'), username: 'lea' });
  const before = JSON.stringify(files.get('users/lea.json'));
  for (const username of ['nobody', 'lea']) {
    const t0 = realNow();
    const got = await call('login', { username, password: 'whatever1' }, '', '3.3.3.3');
    assert.deepEqual([got.status, got.json.error], [401, 'Wrong name or password.'], username);
    assert.ok(realNow() - t0 >= 1, 'a password hash ran');
  }
  assert.ok(!files.has('users/nobody.json'), 'no account is made');
  assert.equal(JSON.stringify(files.get('users/lea.json')), before, 'nor is a passwordless one touched');
  // Guessing at names that don't exist still counts against the place.
  for (let i = 0; i < 7; i++) await call('login', { username: 'nobody', password: 'whatever1' }, '', '3.3.3.3');
  assert.equal((await call('login', { username: 'nobody', password: 'whatever1' }, '', '3.3.3.3')).status, 429);
});

test('a sign-in lasts 180 days, and signing out ends it on the server', async () => {
  const { call, user } = setup();
  const first = (await call('register', { username: 'mia', password: PW })).json.token;
  const second = (await call('login', { username: 'mia', password: PW })).json.token;
  assert.equal(user('mia').sessions.length, 2);
  assert.ok(user('mia').sessions.every((s) => typeof s.h === 'string' && typeof s.at === 'number'));
  assert.ok(!JSON.stringify(user('mia').sessions).includes(first.split('.')[1]), 'only a scramble of the secret is kept');

  assert.deepEqual((await call('signout', {}, first)).json, { signedOut: true });
  assert.equal((await call('me', {}, first)).status, 401, 'a copied token stops working');
  assert.equal((await call('signout', {}, first)).status, 401);
  assert.equal((await call('me', {}, second)).status, 200, 'the other phone stays signed in');
  assert.equal((await call('signout', {}, 'mia.nonsense')).status, 401);

  later(179 * DAY);
  assert.equal((await call('me', {}, second)).status, 200);
  later(2 * DAY);
  assert.equal((await call('me', {}, second)).status, 401, 'too old');
  const third = (await call('login', { username: 'mia', password: PW }, '', '1.1.1.1')).json.token;
  assert.equal((await call('me', {}, third)).status, 200);
  assert.equal(user('mia').sessions.length, 1, 'old sign-ins are dropped');

  // A sign-in saved by the older server (a bare scramble) still works.
  user('mia').sessions = [sha('oldsecret')];
  assert.equal((await call('me', {}, 'mia.oldsecret')).status, 200);
});

test('the same watched ad counts once', async () => {
  const { call, user } = setup();
  const a = (await call('register', { username: 'mia', password: PW })).json;
  user('mia').balance = 0;
  assert.equal((await call('ad', { id: 'one' }, a.token)).json.ads, 1);
  user('mia').adAt = 0;
  assert.equal((await call('ad', { id: 'one' }, a.token)).json.ads, 1);
  assert.equal((await call('ad', { id: 'two' }, a.token)).json.ads, 2);
});

test('rooms: open, join by code, and the limits on rooms and members', async () => {
  const { call, files } = setup();
  const seat = {};
  for (let i = 0; i < 14; i++) seat[`p${i}x`] = (await call('register', { username: `p${i}x`, password: PW })).json.token;
  const opened = await call('room', { op: 'open' }, seat.p0x);
  assert.equal(opened.status, 200);
  const { code, secret } = opened.json;
  assert.match(code, /^[A-HJKMNP-Z2-9]{5}$/);
  assert.ok(secret.length >= 40);
  assert.equal((await call('room', { op: 'open' })).status, 401, 'signed-in players only');
  assert.equal((await call('room', { op: 'join', code: code.toLowerCase() }, seat.p1x)).json.secret, secret);
  assert.equal((await call('room', { op: 'join', code }, seat.p1x)).json.secret, secret, 'joining again is fine');
  for (const bad of ['', 'ABCD', 'ABCDEF', 'ABCD0', 'ABCDI', 7]) assert.equal((await call('room', { op: 'join', code: bad }, seat.p1x)).status, 400);
  assert.equal((await call('room', { op: 'nope', code }, seat.p1x)).status, 400);
  for (let i = 2; i < 12; i++) assert.equal((await call('room', { op: 'join', code }, seat[`p${i}x`])).status, 200);
  assert.equal(files.get(`rooms/${code}.json`).data.members.length, 12);
  assert.equal((await call('room', { op: 'join', code }, seat.p12x)).status, 409, 'twelve players at most');
  assert.equal((await call('room', { op: 'join', code }, seat.p5x)).status, 200, 'a member still gets back in');
  // Each account can open 30 rooms an hour.
  for (let i = 1; i < 30; i++) assert.equal((await call('room', { op: 'open' }, seat.p0x)).status, 200);
  assert.equal((await call('room', { op: 'open' }, seat.p0x)).status, 429);
  assert.equal((await call('room', { op: 'open' }, seat.p13x)).status, 200);
  // A room code stops working after a day.
  later(25 * HOUR);
  assert.equal((await call('room', { op: 'join', code }, seat.p13x)).status, 404);
  assert.equal((await call('room', { op: 'join', code }, seat.p1x)).status, 404, 'for members too');
});

test('rooms: wrong codes run out per account and per place, even in a burst', async () => {
  const { call, files, reads } = setup();
  const seat = {};
  for (const n of ['own', 'ann', 'bob', 'cat', 'dan', 'eve']) seat[n] = (await call('register', { username: n, password: PW })).json.token;
  const { code } = (await call('room', { op: 'open' }, seat.own)).json;
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const wrong = Array.from({ length: 60 }, (_, i) => `${letters[i % 31]}${letters[Math.floor(i / 31)]}ZZZ`).filter((c) => c !== code && !files.has(`rooms/${c}.json`));
  const join = (n, c, ip) => call('room', { op: 'join', code: c }, seat[n], ip);
  for (let i = 0; i < 20; i++) assert.equal((await join('ann', wrong[i], '3.3.3.3')).status, 404);
  assert.equal((await join('ann', wrong[20], '2.2.2.2')).status, 429, 'per account, from anywhere');
  assert.equal((await join('ann', code, '2.2.2.2')).status, 429, 'even the right code');
  for (let i = 0; i < 20; i++) await join('bob', wrong[i], '3.3.3.3');
  for (let i = 0; i < 20; i++) await join('cat', wrong[i], '3.3.3.3');
  assert.equal((await join('dan', code, '3.3.3.3')).status, 429, 'sixty an hour from one place');
  assert.equal((await join('dan', code, '2.2.2.2')).status, 200);
  // Right codes take their look back, so joining rooms never runs out.
  for (let i = 0; i < 25; i++) assert.equal((await join('dan', code, '2.2.2.2')).status, 200);
  // A burst at once looks up at most 20 rooms.
  const before = reads.filter((p) => p.startsWith('rooms/')).length;
  const burst = await quiet(() => Promise.all(wrong.slice(0, 40).map((c) => join('eve', c, '1.1.1.1'))));
  assert.ok(burst.every((r) => [404, 429, 503].includes(r.status)));
  assert.ok(reads.filter((p) => p.startsWith('rooms/')).length - before <= 20);
  later(61 * MIN);
  assert.equal((await join('ann', code, '3.3.3.3')).status, 200, 'an hour later');
});

test('rooms: only members start a game, with 2 to 4 different members including themselves', async () => {
  const { call, files } = setup();
  const seat = {};
  for (const n of ['ann', 'bob', 'cat', 'dan', 'eve', 'out']) seat[n] = (await call('register', { username: n, password: PW })).json.token;
  const { code } = (await call('room', { op: 'open' }, seat.ann)).json;
  for (const n of ['bob', 'cat', 'dan', 'eve']) await call('room', { op: 'join', code }, seat[n]);
  const start = (n, more) => call('room', { op: 'start', code, game: 'game0001', bet: 2000, players: ['ann', 'bob'], ...more }, seat[n]);
  assert.equal((await start('out', { players: ['out', 'ann'] })).status, 404, 'not a member: as if there were no room');
  assert.equal((await start('out')).status, 404);
  assert.equal((await start('ann', { players: ['ann', 'out'] })).status, 400, 'with a stranger');
  assert.equal((await start('ann', { players: ['ann'] })).status, 400, 'alone');
  assert.equal((await start('ann', { players: ['ann', 'bob', 'cat', 'dan', 'eve'] })).status, 400, 'five');
  assert.equal((await start('ann', { players: ['ann', 'bob', 'bob'] })).status, 400, 'twice');
  assert.equal((await start('cat')).status, 400, 'without themselves');
  assert.equal((await start('ann', { players: 'ann,bob' })).status, 400);
  assert.equal((await start('ann', { bet: 999 })).status, 400);
  assert.equal((await start('ann', { game: 'NOPE' })).status, 400);
  assert.equal((await start('ann', { code: 'ZZZZZ' })).status, 404);
  assert.ok(![...files.keys()].some((p) => p.startsWith('games/')), 'no game written');
  assert.equal((await start('ann', { players: ['ann', 'bob', 'cat', 'dan'] })).status, 200);
  assert.deepEqual(files.get('games/game0001.json').data, { room: code, bet: 2000, players: ['ann', 'bob', 'cat', 'dan'], at: files.get('games/game0001.json').data.at, reports: {} });
  assert.equal((await start('bob', { players: ['ann', 'bob', 'cat', 'dan'] })).status, 200, 'the same start again is fine');
  assert.equal((await start('ann', { players: ['ann', 'bob'] })).status, 409, 'but not a different one');
  assert.equal((await start('ann', { players: ['ann', 'bob', 'cat', 'dan'], bet: 5000 })).status, 409);
  later(25 * HOUR);
  assert.equal((await start('ann', { game: 'game0002' })).status, 404, 'the room is closed after a day');
});

test('rooms: one account starts at most 60 games an hour', async () => {
  const { call, seats, code, start } = await table(['ann', 'bob'], { stake: false });
  for (let i = 1; i < 60; i++) assert.equal((await start({ game: `game${i}abcd` })).status, 200, String(i));
  const over = await start({ game: 'game60abcd' });
  assert.deepEqual([over.status, over.json.error], [429, 'Too many games. Try again later.']);
  assert.ok(!(await call('stake', { game: 'game60abcd', bet: 50000 }, seats.ann.token)).json.balance, 'no game was made');
  const bob = await call('room', { op: 'start', code, game: 'game61abcd', bet: 50000, players: ['ann', 'bob'] }, seats.bob.token);
  assert.equal(bob.status, 200, 'another player at the table still can');
  later(61 * MIN);
  assert.equal((await start({ game: 'game62abcd' })).status, 200);
});

test('stakes: only the players of the plan, only its bet, only with coins not bet elsewhere', async () => {
  const { call, seats, user, code, settle } = await table(['ann', 'bob', 'cat'], { stake: false, bet: 60000, players: ['ann', 'bob'] });
  const stake = (n, game, bet = 60000) => call('stake', { game, bet }, seats[n].token);
  assert.equal((await stake('cat', 'abcdefgh1')).status, 409, 'cat is in the room but not in this game');
  assert.equal((await stake('ann', 'abcdefgh1', 1000)).status, 409, 'not the agreed bet');
  assert.equal((await stake('ann', 'nogame001')).status, 409, 'no such game');
  assert.equal((await stake('ann', 'abcdefgh1', 999)).status, 400);
  assert.equal((await stake('ann', 'abcdefgh1')).status, 200);
  assert.equal((await stake('ann', 'abcdefgh1')).status, 200, 'the same bet again is fine');
  assert.deepEqual(Object.keys(user('ann').pledges), ['abcdefgh1']);
  // A second game at the same time can't use the same coins.
  const second = (who) => call('room', { op: 'start', code, game: 'abcdefgh2', bet: 60000, players: ['ann', 'bob'] }, seats[who].token);
  assert.equal((await second('ann')).status, 200);
  assert.equal((await stake('ann', 'abcdefgh2')).status, 409, '60000 + 60000 is more than 100000');
  assert.equal(user('ann').balance, 100000);
  // Once the first game is paid, the coins are free again.
  assert.equal((await stake('bob', 'abcdefgh1')).status, 200);
  await settle('ann');
  assert.equal((await settle('bob')).json.delta, -60000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [160000, 40000]);
  assert.equal((await stake('ann', 'abcdefgh2')).status, 200);
  assert.equal((await stake('bob', 'abcdefgh2')).status, 409, 'bob has 40000 left');
  // Coins bet on a game that never ends are free again after an hour.
  user('bob').balance = 100000;
  await call('room', { op: 'start', code, game: 'abcdefgh3', bet: 60000, players: ['bob', 'cat'] }, seats.bob.token);
  assert.equal((await stake('bob', 'abcdefgh3')).status, 200);
  assert.equal((await stake('bob', 'abcdefgh2')).status, 409);
  later(61 * MIN);
  await call('room', { op: 'start', code, game: 'abcdefgh4', bet: 60000, players: ['bob', 'cat'] }, seats.bob.token);
  assert.equal((await stake('bob', 'abcdefgh4')).status, 200);
});

test('bets are placed when the game starts, not once someone knows how it goes', async () => {
  const { call, seats, settle, user, code } = await table(['ann', 'bob'], { stake: false });
  const stake = (n, game) => call('stake', { game, bet: 50000 }, seats[n].token);
  assert.equal((await stake('ann', 'abcdefgh1')).status, 200);
  later(2 * MIN + 1000);
  assert.equal((await stake('bob', 'abcdefgh1')).status, 409, 'too late');
  // Nor once a result is in.
  await call('room', { op: 'start', code, game: 'abcdefgh2', bet: 50000, players: ['ann', 'bob'] }, seats.ann.token);
  assert.equal((await stake('ann', 'abcdefgh2')).status, 200);
  await settle('ann', { game: 'abcdefgh2', winners: ['bob'] });
  assert.equal((await stake('bob', 'abcdefgh2')).status, 409, 'a result is already in');
  assert.equal(user('bob').pledges?.abcdefgh2, undefined);
});

test('a game named like a built-in property gets no free coins', async () => {
  const { call, seats, settle, user, code } = await table(['ann', 'bob'], { stake: false });
  for (const n of ['ann', 'bob']) user(n).pledges = {};
  await call('room', { op: 'start', code, game: 'constructor', bet: 100000, players: ['ann', 'bob'] }, seats.ann.token);
  for (const n of ['ann', 'bob']) user(n).balance = n === 'ann' ? 100000 : 0;
  assert.equal((await call('stake', { game: 'constructor', bet: 100000 }, seats.bob.token)).status, 409, 'bob has no coins');
  assert.equal((await call('stake', { game: 'constructor', bet: 100000 }, seats.ann.token)).status, 200);
  assert.equal((await settle('ann', { game: 'constructor', winners: ['ann'] })).json.delta, 0, 'only one bet, called off');
  assert.deepEqual([user('ann').balance, user('bob').balance], [100000, 0]);
  assert.equal((await call('stake', { game: 'abcdefgh1', bet: 2e9 }, seats.ann.token)).status, 400, 'no giant bets');
});

test('a game still open 40 minutes after it started is called off', async () => {
  const { settle, user } = await table();
  later(41 * MIN);
  assert.equal((await settle('ann')).json.delta, 0);
  assert.equal((await settle('bob', { winners: ['bob'] })).json.delta, 0);
  assert.deepEqual([user('ann').balance, user('bob').balance], [100000, 100000]);
});

test('a decided game never pays an account twice, even after its settled list rolled over', async () => {
  const { settle, user } = await table();
  await settle('ann');
  await settle('bob');
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
  for (const n of ['ann', 'bob']) user(n).settled = [];
  assert.equal((await settle('ann')).json.delta, 50000, 'the answer stays the same');
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000], 'but nobody is paid again');
});

test('settle: winners must be players of the plan, and only players of the plan report', async () => {
  const { call, seats, settle, user, files, code } = await table(['ann', 'bob', 'cat'], { players: ['ann', 'bob'] });
  await call('room', { op: 'start', code, game: 'other0001', bet: 1000, players: ['ann', 'cat'] }, seats.ann.token);
  for (const winners of [['cat'], ['zed'], ['ann', 'cat'], ['ann', 'ann'], [], 'ann', undefined, [['ann']]]) {
    assert.equal((await settle('ann', { winners })).status, 400, JSON.stringify(winners));
  }
  assert.equal((await settle('cat')).status, 409, 'cat is not in this game');
  const out = (await call('register', { username: 'out', password: PW })).json;
  assert.equal((await call('settle', { game: 'abcdefgh1', winners: ['out'] }, out.token)).status, 409);
  assert.equal((await call('settle', { game: 'abcdefgh1', winners: ['ann'] })).status, 401);
  assert.deepEqual(files.get('games/abcdefgh1.json').data.reports, {}, 'nothing was recorded');
  // A player of the plan who never bet can't report either.
  assert.equal((await settle('ann', { game: 'other0001' })).status, 403);
  assert.deepEqual([user('ann').balance, user('bob').balance, user('cat').balance], [100000, 100000, 100000]);
});

test('settle: when every player reports the same winners, the game pays at once, and only once', async () => {
  const { settle, user, files } = await table(['ann', 'bob', 'cat']);
  assert.deepEqual((await settle('ann')).json, { pending: true });
  assert.deepEqual((await settle('ann')).json, { pending: true }, 'the same phone twice is still one report');
  assert.deepEqual((await settle('bob')).json, { pending: true }, 'two of three agreeing is not enough while cat is quiet');
  assert.deepEqual((await settle('ann', { winners: ['bob'] })).json, { pending: true }, 'a first report stands; changing it does nothing');
  assert.equal((await settle('cat')).json.delta, -50000, 'the last report decides, with no waiting');
  await Promise.all(['ann', 'bob', 'cat', 'ann', 'bob'].map((n) => settle(n)));
  assert.equal((await settle('cat', { winners: ['cat'] })).json.delta, -50000, 'a late report changes nothing');
  assert.equal((await settle('bob', { forfeit: true })).json.delta, -50000, 'nor does a late forfeit');
  assert.deepEqual([user('ann').balance, user('bob').balance, user('cat').balance], [200000, 50000, 50000]);
  assert.equal(files.get('games/abcdefgh1.json').data.open, false);
  for (const n of ['ann', 'bob', 'cat']) assert.deepEqual(user(n).settled, ['abcdefgh1']);
  for (const n of ['ann', 'bob', 'cat']) assert.deepEqual(user(n).pledges, {});
});

test('settle: phones that disagree call the game off, and it stays off', async () => {
  const { settle, user } = await table();
  assert.deepEqual((await settle('ann')).json, { pending: true });
  const off = await quiet(() => settle('bob', { winners: ['bob'] }));
  assert.equal(off.json.delta, 0);
  assert.equal((await settle('ann')).json.delta, 0);
  assert.equal((await settle('bob', { winners: ['ann'] })).json.delta, 0, 'changing your mind later does nothing');
  assert.deepEqual([user('ann').balance, user('bob').balance], [100000, 100000]);
  assert.deepEqual([user('ann').pledges, user('bob').pledges], [{}, {}], 'the bets are free again');
});

test('settle: an early lone claim never pays the claimant; after a minute it pays only if the quiet ones won', async () => {
  // Bob claims the win the moment the game starts, then asks again after a minute while ann is still playing.
  const { settle, user } = await table();
  assert.deepEqual((await settle('bob', { winners: ['bob'] })).json, { pending: true });
  later(30 * 1000);
  assert.deepEqual((await settle('bob', { winners: ['bob'] })).json, { pending: true });
  later(31 * 1000);
  assert.equal((await settle('bob', { winners: ['bob'] })).json.delta, 0, 'called off: ann never said bob won');
  later(4 * MIN);
  assert.equal((await settle('ann')).json.delta, 0, "ann's later report changes nothing");
  assert.deepEqual([user('ann').balance, user('bob').balance], [100000, 100000]);
  assert.deepEqual([user('ann').pledges, user('bob').pledges], [{}, {}]);
  // A lone report that names the quiet player as the winner counts after a minute: staying quiet costs nobody else.
  const lost = await table();
  assert.deepEqual((await lost.settle('bob', { winners: ['ann'] })).json, { pending: true });
  later(61 * 1000);
  assert.equal((await lost.settle('bob', { winners: ['ann'] })).json.delta, -50000);
  assert.equal((await lost.settle('ann')).json.delta, 50000);
  assert.deepEqual([lost.user('ann').balance, lost.user('bob').balance], [150000, 50000]);
  // Three players, two reports: paid after a minute only if the quiet one is among the winners.
  for (const [winners, paid] of [[['cat'], [50000, 50000, 200000]], [['ann', 'cat'], [125000, 50000, 125000]], [['ann'], [100000, 100000, 100000]]]) {
    const t = await table(['ann', 'bob', 'cat']);
    await t.settle('ann', { winners });
    assert.deepEqual((await t.settle('bob', { winners })).json, { pending: true }, 'not before the minute is up');
    later(61 * 1000);
    await t.settle('bob', { winners });
    assert.deepEqual(['ann', 'bob', 'cat'].map((n) => t.user(n).balance), paid, JSON.stringify(winners));
  }
  // When only one player bet, nobody else is at stake: the game is called off.
  const solo = await table(['ann', 'bob'], { stake: false });
  await solo.call('stake', { game: solo.game, bet: solo.bet }, solo.seats.ann.token);
  assert.equal((await solo.settle('ann')).json.delta, 0);
  assert.equal(solo.user('ann').balance, 100000);
});

test('an interrupted payout is finished by the next report, and never paid twice', async () => {
  for (const down of ['ann', 'bob']) {
    const { settle, fail, user } = await table();
    await settle('ann');
    fail((what, p) => what === 'update' && p === `users/${down}.json`);
    assert.equal((await quiet(() => settle('bob'))).status, 500);
    fail();
    assert.equal((await settle('bob')).json.delta, -50000);
    await Promise.all(['ann', 'bob', 'ann'].map((n) => settle(n)));
    assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
  }
});

test('naming a player twice wins nothing extra', async () => {
  const { settle, start, user } = await table();
  assert.equal((await start({ game: 'abcdefgh9', players: ['ann', 'bob', 'bob', 'bob'] })).status, 400);
  assert.equal((await settle('ann', { winners: ['ann', 'ann'] })).status, 400);
  await settle('ann');
  await settle('bob');
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
});

test('settle: two friends agreeing early against an honest third report call the game off', async () => {
  const { settle, user } = await table(['vic', 'lou', 'xan']);
  assert.deepEqual((await settle('lou', { winners: ['xan'] })).json, { pending: true });
  assert.deepEqual((await settle('xan', { winners: ['xan'] })).json, { pending: true });
  later(5 * MIN);
  assert.equal((await quiet(() => settle('vic', { winners: ['vic'] }))).json.delta, 0);
  for (const n of ['lou', 'xan']) assert.equal((await settle(n, { winners: ['xan'] })).json.delta, 0);
  assert.deepEqual(['vic', 'lou', 'xan'].map((n) => user(n).balance), [100000, 100000, 100000]);
  // Asking again after the minute, before vic reports, calls it off too: vic is quiet and not a winner.
  const early = await table(['vic', 'lou', 'xan']);
  await early.settle('lou', { winners: ['xan'] });
  await early.settle('xan', { winners: ['xan'] });
  later(61 * 1000);
  assert.equal((await early.settle('xan', { winners: ['xan'] })).json.delta, 0);
  assert.deepEqual(['vic', 'lou', 'xan'].map((n) => early.user(n).balance), [100000, 100000, 100000]);
});

test('settle: a leaver forfeits; the others agreeing pays them at once, and naming the leaver as winner calls it off', async () => {
  const { settle, user } = await table(['ann', 'bob', 'cat']);
  assert.deepEqual((await settle('cat', { forfeit: true })).json, { pending: true });
  assert.deepEqual((await settle('ann')).json, { pending: true });
  assert.equal((await settle('bob')).json.delta, -50000, 'no waiting once everyone has reported');
  assert.equal((await settle('cat', { forfeit: true })).json.delta, -50000);
  assert.deepEqual(['ann', 'bob', 'cat'].map((n) => user(n).balance), [200000, 50000, 50000]);
  // A forfeiting player among the winners calls it off, whoever reports first.
  for (const order of [['cat', 'ann'], ['ann', 'cat']]) {
    const t = await table(['ann', 'bob', 'cat']);
    for (const n of order) await quiet(() => t.settle(n, n === 'cat' ? { forfeit: true } : { winners: ['cat'] }));
    assert.equal((await t.settle('bob', { winners: ['cat'] })).json.delta, 0, order.join());
    assert.deepEqual(['ann', 'bob', 'cat'].map((n) => t.user(n).balance), [100000, 100000, 100000]);
  }
  // A forfeiting player can't name a winner afterwards; the first report stands.
  const t = await table(['ann', 'bob', 'cat']);
  await t.settle('cat', { forfeit: true });
  await t.settle('cat', { winners: ['cat'] });
  await t.settle('ann');
  assert.equal((await t.settle('bob')).json.delta, -50000);
  assert.equal(t.user('cat').balance, 50000);
});

test('settle: two players, one forfeits and the other stays quiet: the other wins after a minute', async () => {
  const { settle, user } = await table();
  assert.deepEqual((await settle('bob', { forfeit: true })).json, { pending: true });
  later(30 * 1000);
  assert.deepEqual((await settle('bob', { forfeit: true })).json, { pending: true });
  later(31 * 1000);
  assert.equal((await settle('bob', { forfeit: true })).json.delta, -50000);
  assert.equal((await settle('ann')).json.delta, 50000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
  // Three players: one forfeit and two quiet ones keep waiting; everyone forfeiting calls it off.
  const three = await table(['ann', 'bob', 'cat']);
  await three.settle('cat', { forfeit: true });
  later(5 * MIN);
  assert.deepEqual((await three.settle('cat', { forfeit: true })).json, { pending: true });
  assert.equal((await three.settle('bob', { forfeit: true })).json.delta, -50000, 'one quiet player left after the minute: ann wins');
  assert.equal((await three.settle('cat', { forfeit: true })).json.delta, -50000);
  assert.deepEqual(['ann', 'bob', 'cat'].map((n) => three.user(n).balance), [200000, 50000, 50000]);
  const all = await table();
  await all.settle('ann', { forfeit: true });
  assert.equal((await all.settle('bob', { forfeit: true })).json.delta, 0, 'nobody left to win');
  assert.deepEqual([all.user('ann').balance, all.user('bob').balance], [100000, 100000]);
});

test('stake: refused once the game is decided, and on a game id this account was already settled for', async () => {
  const { call, seats, settle, user, files, game, bet, code } = await table(['ann', 'bob', 'cat'], { stake: false });
  for (const n of ['ann', 'bob']) await call('stake', { game, bet }, seats[n].token);
  await settle('ann');
  assert.equal((await settle('bob')).json.delta, -50000, 'decided between the two who bet');
  const catFile = `stakes/${game}/${sha(`${game}:cat`).slice(0, 32)}.json`;
  assert.equal((await call('stake', { game, bet }, seats.cat.token)).status, 409, 'too late');
  assert.ok(!files.has(catFile), 'no bet filed');
  assert.deepEqual(user('cat').pledges ?? {}, {}, 'no coins held');
  assert.deepEqual((await settle('cat')).json, { delta: 0 });
  // Days later the sweep removed the game and its bets; the same id is started again.
  for (const p of [...files.keys()]) if (p.startsWith('games/') || p.startsWith('stakes/')) files.delete(p);
  user('ann').balance = 0;
  assert.equal((await call('room', { op: 'start', code, game, bet, players: ['ann', 'bob'] }, seats.bob.token)).status, 200);
  const annFile = `stakes/${game}/${sha(`${game}:ann`).slice(0, 32)}.json`;
  assert.equal((await call('stake', { game, bet }, seats.ann.token)).status, 409, 'ann was settled for this id');
  assert.ok(!files.has(annFile), 'no bet filed, so ann is not in the pot');
  assert.deepEqual(user('ann').pledges, {});
  assert.equal((await call('stake', { game, bet }, seats.bob.token)).status, 409, 'nor bob');
  assert.equal((await settle('bob')).status, 403, 'nobody has a bet');
  assert.deepEqual([user('ann').balance, user('bob').balance], [0, 50000]);
});

test('rooms: a signing key is required, new ones push out the oldest, and only members can read them', async () => {
  const { call, files, keyOf } = setup();
  const seat = {};
  for (const n of ['ann', 'bob', 'out']) seat[n] = (await call('register', { username: n, password: PW })).json.token;
  const bad = [undefined, '', 'short', 'A'.repeat(79), 'A'.repeat(101), `${'A'.repeat(86)}=`, `${'A'.repeat(86)}+`, `${'A'.repeat(86)}/`, `${'A'.repeat(86)}.`, 7, ['A'.repeat(87)], { k: 1 }];
  for (const key of bad) assert.equal((await call('room', { op: 'open', key }, seat.ann)).status, 400, JSON.stringify(key));
  assert.ok(![...files.keys()].some((p) => p.startsWith('rooms/')), 'no room made');
  const { code } = (await call('room', { op: 'open' }, seat.ann)).json;
  for (const key of bad) assert.equal((await call('room', { op: 'join', code, key }, seat.bob)).status, 400, JSON.stringify(key));
  assert.deepEqual(files.get(`rooms/${code}.json`).data.members, ['ann'], 'nobody joined without a key');
  assert.equal((await call('room', { op: 'join', code, key: 'A'.repeat(87) }, seat.bob)).status, 200);
  const keys = (who) => call('room', { op: 'keys', code }, seat[who]);
  assert.deepEqual((await keys('ann')).json, { keys: { ann: [keyOf(seat.ann)], bob: ['A'.repeat(87)] } });
  // Bob's phone comes back with new keys: the last four stay valid (the room's saved state may be signed by an
  // earlier visit), older ones drop out, and bob is still one member.
  const fresh = Array.from({ length: 4 }, newKey);
  for (const key of fresh) assert.equal((await call('room', { op: 'join', code, key }, seat.bob)).status, 200);
  assert.deepEqual((await keys('bob')).json, { keys: { ann: [keyOf(seat.ann)], bob: fresh } });
  assert.equal((await call('room', { op: 'join', code, key: fresh[0] }, seat.bob)).status, 200, 'a kept key joins again');
  assert.deepEqual((await keys('bob')).json.keys.bob, fresh, 'and changes nothing');
  assert.deepEqual(files.get(`rooms/${code}.json`).data.members, ['ann', 'bob']);
  // A room saved by the version that kept one key per player still works.
  files.get(`rooms/${code}.json`).data.keys.bob = fresh[3];
  assert.equal((await call('room', { op: 'join', code, key: 'B'.repeat(87) }, seat.bob)).status, 200);
  assert.deepEqual((await keys('bob')).json.keys.bob, [fresh[3], 'B'.repeat(87)]);
  // Only members see the keys; to everyone else the room isn't there.
  const nope = await keys('out');
  assert.equal(nope.status, 404);
  assert.deepEqual(nope.json, (await call('room', { op: 'keys', code: code === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ' }, seat.out)).json);
  assert.equal((await call('room', { op: 'keys', code })).status, 401);
  assert.equal((await call('room', { op: 'keys', code: 'nope' }, seat.ann)).status, 400);
  later(25 * HOUR);
  assert.equal((await keys('ann')).status, 404, 'closed after a day');
});

test('rooms: start by a non-member answers exactly like an unknown code, so codes cannot be found with it', async () => {
  const { call, files } = setup();
  const seat = {};
  for (const n of ['ann', 'bob', 'out']) seat[n] = (await call('register', { username: n, password: PW })).json.token;
  const { code } = (await call('room', { op: 'open' }, seat.ann)).json;
  await call('room', { op: 'join', code }, seat.bob);
  const start = (c, players = ['out', 'ann']) => call('room', { op: 'start', code: c, game: 'probe0001', bet: 1000, players }, seat.out, '1.2.3.4');
  const real = await start(code);
  const none = await start(code === 'ZZZZZ' ? 'YYYYY' : 'ZZZZZ');
  assert.deepEqual([real.status, real.json], [none.status, none.json]);
  assert.equal(real.status, 404);
  for (const players of [['ann', 'bob'], ['out', 'ann', 'bob'], 'x']) assert.deepEqual((await start(code, players)).json, none.json, JSON.stringify(players));
  assert.ok(!files.has('games/probe0001.json'));
  // Once out has joined with the code, the same start works.
  assert.equal((await call('room', { op: 'join', code }, seat.out)).status, 200);
  assert.equal((await start(code)).status, 200);
});

test('every allowed name pays its bets', async () => {
  const { settle, user } = await table(['ann', '__proto__']);
  await settle('ann');
  await settle('__proto__');
  assert.deepEqual([user('ann').balance, user('__proto__').balance], [150000, 50000]);
});

test('bets keep no name, and a new account never pays for an old one', async () => {
  const { call, files, seats, settle, user } = await table();
  await call('delete', { password: PW }, seats.bob.token);
  // The plan and the room name their players; the daily sweep removes them after a few days.
  const named = [...files].filter(([p]) => !p.startsWith('games/') && !p.startsWith('rooms/'));
  assert.ok(!named.some(([p, f]) => `${p}${JSON.stringify(f.data)}`.includes('bob')));
  const bob = (await call('register', { username: 'bob', password: PW2 })).json;
  assert.deepEqual((await settle('ann')).json, { pending: true });
  // The new bob may report for the old one, but the old bet is never charged to him.
  assert.equal((await call('settle', { game: 'abcdefgh1', winners: ['ann'] }, bob.token)).json.delta, -50000);
  assert.equal((await settle('ann')).json.delta, 50000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 100000]);
  assert.equal(user('bob').settled, undefined);
});

test('games and accounts from before this version keep working', async () => {
  const { call, files, seats, settle, start, user } = await table();
  // A game decided on the old server has no plan, so nobody can claim it again.
  files.set('games/oldgame01.json', { data: { bet: 50000, deltas: { ann: 50000, bob: -50000 } }, etag: 'x' });
  assert.equal((await settle('bob', { game: 'oldgame01' })).status, 409);
  assert.equal(user('bob').balance, 100000);
  // Accounts from before the key still pay.
  for (const n of ['ann', 'bob']) delete user(n).key;
  assert.equal((await start({ game: 'newgame01', bet: 1000 })).status, 200);
  for (const n of ['ann', 'bob']) assert.equal((await call('stake', { game: 'newgame01', bet: 1000 }, seats[n].token)).status, 200);
  await settle('ann', { game: 'newgame01' });
  await settle('bob', { game: 'newgame01' });
  assert.deepEqual([user('ann').balance, user('bob').balance], [101000, 99000]);
  // A bet with no coins held for it (filed by the old server) is never paid or charged.
  assert.equal((await start({ game: 'midgame01', bet: 1000 })).status, 200);
  for (const n of ['ann', 'bob']) files.set(`stakes/midgame01/${n}.json`, { data: { bet: 1000 }, etag: n });
  await settle('ann', { game: 'midgame01' });
  await settle('bob', { game: 'midgame01' });
  assert.deepEqual([user('ann').balance, user('bob').balance], [101000, 99000]);
});

test('the same sign-in sent twice at once ends in one working account', async () => {
  for (const connecting of [false, true]) {
    const { call, fail, files } = setup();
    const token = connecting ? (await call('register', { username: 'mia', password: PW })).json.token : '';
    const body = { provider: 'google', idToken: await jwt('google', 'g1'), ...(!connecting && { username: 'mia' }) };
    let second; // runs in full right before the first one saves its link
    fail((what, p) => {
      if (what !== 'create' || !p.startsWith('links/')) return false;
      fail();
      return (second = call('enter', body, token)).then(() => false);
    });
    const first = await call('enter', body, token);
    const again = await second;
    assert.deepEqual([first.status, again.status], [200, 200]);
    for (const { json } of [first, again]) assert.equal((await call('me', {}, json.token ?? token)).status, 200);
    assert.equal((await call('enter', { ...body, username: undefined })).json.name, 'mia');
    assert.equal(files.size, 2);
  }
});

test('an old game is never paid a second time', async () => {
  const { settle, fail, user, files } = await table();
  await settle('ann');
  let writes = 0; // the decision is saved, closing the game is not
  fail((what, p) => what === 'update' && p.startsWith('games/') && ++writes === 2);
  await quiet(() => settle('bob'));
  fail();
  assert.equal(files.get('games/abcdefgh1.json').data.open, true);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
  for (const n of ['ann', 'bob']) user(n).settled = []; // 30 games later
  files.get('games/abcdefgh1.json').data.decided -= 16 * 60 * 1000;
  assert.equal((await settle('ann')).json.delta, 50000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
});

// The code file of an inbox, or the first one there is.
const codeFile = (files, email) => (email ? files.get(`codes/${tag(email)}.json`) : [...files].find(([p]) => p.startsWith('codes/'))[1]).data;
const aged = (files, ms, email) => { const f = codeFile(files, email); f.at -= ms; f.sent = f.sent.map((t) => t - ms); };
const times = (files, path) => files.get(path)?.data.times.length ?? 0;
const wrongPin = (pin, i = 0) => String((+pin + 1 + i) % 1e6).padStart(6, '0');

test('email: a code makes the account, signs in again later, and works only once', async () => {
  const { call, inbox, files } = setup();
  assert.deepEqual((await call('emailCode', { email: ' Mia@Example.com ' })).json, { sent: true });
  assert.equal(inbox[0].to, 'mia@example.com');
  assert.match(inbox[0].code, /^\d{6}$/);
  const pin = inbox[0].code;
  assert.equal((await call('enter', { provider: 'email', email: 'mia@example.com', pin: wrongPin(pin) })).status, 403);
  assert.deepEqual((await call('enter', { provider: 'email', email: 'MIA@example.com', pin })).json, { needsName: true });
  const made = await call('enter', { provider: 'email', email: 'mia@example.com', pin, username: 'Mia' });
  assert.equal(made.json.name, 'Mia');
  assert.deepEqual(made.json.links, ['email']);
  assert.equal(made.json.password, false);
  assert.equal((await call('enter', { provider: 'email', email: 'mia@example.com', pin })).status, 403, 'a used code is spent');
  assert.equal((await call('emailCode', { email: 'mia@example.com' })).status, 429, 'not again right away');
  aged(files, 31000);
  assert.equal((await call('emailCode', { email: 'mia@example.com' })).status, 200);
  const back = await call('enter', { provider: 'email', email: 'mia@example.com', pin: inbox[0].code });
  assert.equal(back.json.name, 'Mia');
  assert.ok(back.json.token);
  assert.ok(!JSON.stringify([...files]).includes('example.com'), 'the address itself is never stored');
});

test('email: old codes stop working, and the limits per inbox hold', async () => {
  const { call, inbox, files, mail } = setup();
  await call('emailCode', { email: 'lea@example.com' });
  aged(files, 11 * MIN);
  assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin: inbox[0].code })).status, 403, 'too old');
  const f = codeFile(files);
  f.sent = [1, 2, 3, 4, 5].map((k) => Date.now() - k * MIN);
  assert.equal((await call('emailCode', { email: 'lea@example.com' })).status, 429, 'five an hour');
  for (const email of ['', 'lea', 'lea@x', 'a b@example.com', `${'a'.repeat(250)}@example.com`, 7, '+tag@example.com', '.@gmail.com']) {
    assert.equal((await call('emailCode', { email })).status, 400, String(email));
  }
  assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin: '12345' })).status, 403);
  mail.ready = false;
  assert.equal((await call('emailCode', { email: 'bob@example.com' })).status, 503);
});

test('email: other spellings of one inbox are one account with one set of limits, and the mail goes where it was typed', async () => {
  const { call, inbox } = setup();
  const gmail = ['mia.name@gmail.com', 'mianame+a@gmail.com', 'M.ianame@googlemail.com', 'MiaName+b@gmail.com', 'mia.name+c@googlemail.com'];
  for (const email of gmail) {
    assert.equal((await call('emailCode', { email })).status, 200, email);
    assert.equal(inbox[0].to, email.toLowerCase(), 'sent to the address as typed');
    assert.equal((await call('emailCode', { email: 'mianame@gmail.com' })).status, 429, 'one wait between codes for the whole inbox');
    later(31 * 1000);
  }
  assert.equal((await call('emailCode', { email: 'm.i.a.n.a.m.e@gmail.com' })).status, 429, 'five an hour per inbox');
  assert.equal((await call('emailCode', { email: 'other.name@gmail.com' })).status, 200, 'another inbox is fine');
  // A code asked for under one spelling works under another, and every spelling finds the same account.
  const made = await call('enter', { provider: 'email', email: 'mianame@gmail.com', pin: inbox[1].code, username: 'Mia' });
  assert.equal(made.json.name, 'Mia');
  // +tags count as one inbox everywhere; dots only at Gmail.
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('emailCode', { email: `ann+${i}@example.com` })).status, 200);
    later(31 * 1000);
  }
  assert.equal((await call('emailCode', { email: 'ann@example.com' })).status, 429);
  assert.equal((await call('emailCode', { email: 'a.nn@example.com' })).status, 200);
  // Ten a day per inbox, however spread over the hours.
  later(61 * MIN);
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('emailCode', { email: `mianame+d${i}@gmail.com` })).status, 200);
    later(31 * 1000);
  }
  const back = await call('enter', { provider: 'email', email: 'Mia.Name+x@googlemail.com', pin: inbox[0].code });
  assert.equal(back.json.name, 'Mia', 'the same account under yet another spelling');
  later(61 * MIN);
  const sent = inbox.length;
  assert.equal((await call('emailCode', { email: 'mianame+e@gmail.com' })).status, 429, 'ten a day per inbox');
  assert.equal(inbox.length, sent, 'and no mail went out');
});

test('email: the whole game sends at most 30 codes an hour and 80 a day, unless the project raises it', async () => {
  const { call, files, inbox } = setup();
  files.set('limits/mail-all.json', { data: { times: Array(30).fill(Date.now()) }, etag: 'all' });
  assert.equal((await call('emailCode', { email: 'fresh@example.com' })).status, 503);
  assert.equal(inbox.length, 0);
  assert.equal(times(files, 'limits/mail-day.json'), 0, 'a refused request takes nothing from the day');
  try {
    process.env.MAILS_PER_HOUR = '40';
    assert.equal((await call('emailCode', { email: 'fresh@example.com' })).status, 200, 'a paid plan can raise it');
    for (const bad of ['abc', '0', '-5', '2.5', '']) {
      process.env.MAILS_PER_HOUR = bad;
      assert.equal((await call('emailCode', { email: 'fresh3@example.com' })).status, 503, `"${bad}" keeps the default`);
    }
  } finally {
    delete process.env.MAILS_PER_HOUR;
  }
  later(61 * MIN);
  assert.equal((await call('emailCode', { email: 'fresh2@example.com' })).status, 200);
  assert.equal(times(files, 'limits/mail-all.json'), 1, 'old times are dropped');
  // The day has its own cap.
  files.set('limits/mail-day.json', { data: { times: Array(80).fill(Date.now()) }, etag: 'day' });
  assert.equal((await call('emailCode', { email: 'fresh4@example.com' })).status, 503);
  assert.equal(times(files, 'limits/mail-all.json'), 1, 'and the hour gets its share back');
  try {
    process.env.MAILS_PER_DAY = '200';
    assert.equal((await call('emailCode', { email: 'fresh4@example.com' })).status, 200);
  } finally {
    delete process.env.MAILS_PER_DAY;
  }
});

test('email: IPv6 counts per /48, and one place being refused never uses up the whole game\'s cap', async () => {
  const { call, files, inbox } = setup();
  const ipFile = (ip) => `limits/ip-${tag(ip)}.json`;
  // A full game-wide cap refuses first, and costs the place nothing.
  files.set('limits/mail-all.json', { data: { times: Array(30).fill(Date.now()) }, etag: 'all' });
  assert.equal((await call('emailCode', { email: 'a@example.com' }, '', '2001:db8:1:1::1')).status, 503);
  assert.ok(!files.has(ipFile('2001:db8:1')));
  files.delete('limits/mail-all.json');
  // Every /64 inside one /48 is the same place: ten an hour between them.
  for (let i = 0; i < 10; i++) assert.equal((await call('emailCode', { email: `p${i}@example.com` }, '', `2001:db8:1:${i.toString(16)}::1`)).status, 200);
  assert.equal(times(files, ipFile('2001:db8:1')), 10, 'filed under a keyed scramble of the /48');
  assert.equal((await call('emailCode', { email: 'p10@example.com' }, '', '2001:db8:1:ff::1')).status, 429);
  assert.equal((await call('emailCode', { email: 'p10@example.com' }, '', '2001:0db8:0001:0abc:0:0:0:9')).status, 429, 'written out in full');
  assert.equal((await call('emailCode', { email: 'p10@example.com' }, '', '2001:db8:2::1')).status, 200, 'another /48');
  // Hammering from that /48 is refused there and leaves the game-wide counts alone.
  for (let i = 0; i < 300; i++) await call('emailCode', { email: `x${i}@example.org` }, '', `2001:db8:1:${(i % 65536).toString(16)}::1`);
  assert.equal(times(files, 'limits/mail-all.json'), 11);
  assert.equal(times(files, 'limits/mail-day.json'), 11);
  const sent = inbox.length;
  assert.equal((await call('emailCode', { email: 'anna@gmail.com' }, '', '3.3.3.3')).status, 200, 'everyone else still gets codes');
  assert.equal(inbox.length, sent + 1);
});

test('email: one place gets 10 codes an hour and 20 a day', async () => {
  const { call, files } = setup();
  for (let i = 0; i < 9; i++) assert.equal((await call('emailCode', { email: `p${i}@example.com` }, '', '1.2.3.4')).status, 200);
  assert.equal((await call('emailCode', { email: 'p9@example.com' }, '', '1.2.3.4')).status, 200);
  assert.equal((await call('emailCode', { email: 'p10@example.com' }, '', '1.2.3.4')).status, 429, 'ten an hour from one place');
  assert.equal((await call('emailCode', { email: 'p10@example.com' }, '', '5.6.7.8')).status, 200);
  later(61 * MIN);
  for (let i = 11; i < 21; i++) assert.equal((await call('emailCode', { email: `p${i}@example.com` }, '', '1.2.3.4')).status, 200);
  later(61 * MIN);
  assert.equal((await call('emailCode', { email: 'p21@example.com' }, '', '1.2.3.4')).status, 429, 'twenty a day from one place');
  assert.equal((await call('emailCode', { email: 'p21@example.com' }, '', '5.6.7.8')).status, 200);
  assert.ok(!JSON.stringify([...files]).includes('1.2.3.4'), 'the internet address is not stored');
});

test('email: a send that fails costs the player nothing, and the code before it still works', async () => {
  const { call, files, inbox, mail } = setup();
  const ip = '1.2.3.4';
  const counts = () => ['limits/mail-all.json', 'limits/mail-day.json', `limits/ip-${tag(ip)}.json`, `limits/ip-d-${tag(ip)}.json`].map((p) => times(files, p));
  // A first code that fails leaves nothing behind, so asking again works right away.
  mail.down = true;
  assert.equal((await quiet(() => call('emailCode', { email: 'neu@example.com' }, '', ip))).status, 502);
  assert.deepEqual(counts(), [0, 0, 0, 0]);
  assert.deepEqual(codeFile(files, 'neu@example.com'), { sent: [] });
  mail.down = false;
  assert.equal((await call('emailCode', { email: 'neu@example.com' }, '', ip)).status, 200);
  assert.deepEqual(counts(), [1, 1, 1, 1]);
  // A later code that fails gives the earlier one back.
  const first = inbox[0].code;
  aged(files, 31000, 'neu@example.com');
  const before = codeFile(files, 'neu@example.com');
  mail.down = true;
  assert.equal((await quiet(() => call('emailCode', { email: 'neu@example.com' }, '', ip))).status, 502);
  assert.deepEqual(counts(), [1, 1, 1, 1]);
  assert.deepEqual(codeFile(files, 'neu@example.com'), before);
  assert.deepEqual((await call('enter', { provider: 'email', email: 'neu@example.com', pin: first }, '', ip)).json, { needsName: true });
  // Five failures in a row don't use up the five an hour either.
  for (let i = 0; i < 5; i++) assert.equal((await quiet(() => call('emailCode', { email: 'neu@example.com' }, '', ip))).status, 502);
  mail.down = false;
  assert.equal((await call('emailCode', { email: 'neu@example.com' }, '', ip)).status, 200);
});

test('email: a domain that can\'t get mail is refused; a DNS hiccup never blocks a code', async () => {
  const { call, files, inbox } = setup();
  const ip = '4.4.4.4';
  for (const email of ['a@nowhere.example', 'b@nomail.example', 'c@half.example']) {
    const no = await call('emailCode', { email }, '', ip);
    assert.equal(no.status, 400, email);
    assert.equal(no.json.error, "That email address can't get mail.");
  }
  assert.equal(inbox.length, 0);
  assert.ok(![...files.keys()].some((p) => p.startsWith('codes/')), 'no code was made');
  assert.equal(times(files, 'limits/mail-all.json'), 0, 'the game gets its share back');
  assert.equal(times(files, 'limits/mail-day.json'), 0);
  assert.equal(times(files, `limits/ip-${tag(ip)}.json`), 3, 'the place keeps its count');
  for (const email of ['d@webonly.example', 'e@broken.example', 'f@mixed.example', 'g@slow.example', 'h@example.com']) {
    assert.equal((await call('emailCode', { email }, '', '5.5.5.5')).status, 200, email);
  }
  assert.equal(inbox.length, 5);
});

test('mail: only a clear no from DNS means a domain can\'t get mail', async () => {
  const dns = dnsOf(DOMAINS);
  assert.equal(await canGetMail('nowhere.example', dns, 50), false, 'no such domain');
  assert.equal(await canGetMail('nomail.example', dns, 50), false, 'no MX, A or AAAA');
  assert.equal(await canGetMail('half.example', dns, 50), false);
  assert.equal(await canGetMail('nullmx.example', dns, 50), false, 'a null MX says no mail, whatever else it has');
  assert.equal(await canGetMail('example.com', dns, 50), true, 'has MX');
  assert.equal(await canGetMail('webonly.example', dns, 50), true, 'an A record is enough');
  assert.equal(await canGetMail('broken.example', dns, 50), true, 'a server failure lets it through');
  assert.equal(await canGetMail('mixed.example', dns, 50), true, 'a timeout among the answers lets it through');
  const at = Date.now();
  assert.equal(await canGetMail('slow.example', dns, 50), true, 'a slow DNS lets it through');
  assert.ok(Date.now() - at < 1000);
  assert.equal(await canGetMail('x.example', { resolveMx: () => { throw new Error('odd'); } }, 50), true);
  assert.equal(typeof realMail.reachable, 'function', 'the real mail checks addresses too');
});

test('email: wrong codes lock out the stranger, not the owner', async () => {
  const { call, inbox, files } = setup();
  const enter = (email, pin, ip) => call('enter', { provider: 'email', email, pin }, '', ip);
  await call('emailCode', { email: 'lea@example.com' }, '', '1.1.1.1');
  const pin = inbox[0].code;
  // A stranger guessing from one place: ten a day for this address, then only they are refused.
  for (let i = 0; i < 10; i++) assert.equal((await enter('lea@example.com', wrongPin(pin, i), '6.6.6.6')).status, 403);
  assert.equal((await enter('lea@example.com', pin, '6.6.6.6')).status, 429, 'the stranger is out, even with the right code');
  assert.equal((await enter('Lea+x@example.com', wrongPin(pin), '6.6.6.6')).status, 429, 'another spelling is the same address');
  assert.deepEqual((await enter('lea@example.com', pin, '1.1.1.1')).json, { needsName: true }, 'the owner still gets in');
  assert.equal(times(files, `limits/guess-${tag('lea@example.com|1.1.1.1')}.json`), 0, 'a right code takes its try back');
  assert.equal(times(files, `limits/guess-all-${tag('lea@example.com')}.json`), 10);
  later(DAY + MIN);
  assert.equal((await enter('lea@example.com', wrongPin(pin), '6.6.6.6')).status, 403, 'a day later the stranger may try again');

  // One place across many addresses: thirty wrong codes an hour, and IPv6 by /48.
  for (let i = 0; i < 30; i++) assert.equal((await enter(`a${i}@example.com`, '123456', `2001:db8:9:${i.toString(16)}::1`)).status, 403);
  assert.equal((await enter('a30@example.com', '123456', '2001:db8:9:ff::1')).status, 429);
  assert.equal((await enter('a30@example.com', '123456', '2001:db8:a::1')).status, 403, 'another /48');
  later(61 * MIN);
  assert.equal((await enter('a30@example.com', '123456', '2001:db8:9:ff::1')).status, 403, 'an hour later');

  // Guesses spread over many places: fifty a day for one address, then nobody gets in that day.
  await call('emailCode', { email: 'zoe@example.com' }, '', '1.1.1.1');
  const zoe = inbox[0].code;
  for (let p = 0; p < 5; p++) {
    for (let i = 0; i < 10; i++) assert.equal((await enter('zoe@example.com', wrongPin(zoe, i), `7.7.7.${p}`)).status, 403);
  }
  assert.equal((await enter('zoe@example.com', zoe, '1.1.1.1')).status, 429, 'the backstop for the address');
  assert.ok(!JSON.stringify([...files]).includes('7.7.7.'), 'the internet address is not stored');
});

test('email: connects to a signed-in account, and deleting frees it again', async () => {
  const { call, inbox, files } = setup();
  const ann = await call('register', { username: 'Ann', password: PW });
  await call('emailCode', { email: 'ann@example.com' });
  const linked = await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code }, ann.json.token);
  assert.deepEqual(linked.json.links, ['email']);
  assert.equal(linked.json.balance, 100000);
  assert.ok(files.has(`links/email/${tag('ann@example.com')}.json`));
  aged(files, 31000);
  await call('emailCode', { email: 'ann@example.com' });
  assert.equal((await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code })).json.name, 'Ann');
  assert.equal((await call('delete', { password: PW }, ann.json.token)).status, 200);
  assert.ok(![...files.keys()].some((p) => p.startsWith('links/') || p.startsWith('codes/')), 'no link or code left');
  await call('emailCode', { email: 'ann@example.com' });
  assert.deepEqual((await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code })).json, { needsName: true });
});

test('email: only bare addresses, and a bad name is caught before it costs a try', async () => {
  const { call, inbox, files } = setup();
  for (const email of ['q<x@example.com>', '"a"<x@example.com>', 'x@example.com.', 'a,b@example.com', 'x@exa mple.com']) {
    assert.equal((await call('emailCode', { email })).status, 400, email);
  }
  assert.equal((await call('emailCode', { email: 'Ok.Name+tag@Mail.Example.co' })).status, 200);
  await call('emailCode', { email: 'bo@example.com' }, '', '1.2.3.4');
  assert.equal((await call('enter', { provider: 'email', email: 'bo@example.com', pin: inbox[0].code, username: 'x' }, '', '1.2.3.4')).status, 400, 'a bad name is caught first');
  assert.ok(![...files.keys()].some((p) => p.startsWith('limits/guess')), 'and costs no try');
});

test('fingerprints: links, codes and place counts are keyed, and no sign-in runs without the key', async () => {
  for (const key of ['', 'too-short']) {
    const { call, files } = setup({ key });
    const google = await quiet(() => call('enter', { provider: 'google', idToken: 'x', username: 'Gus' }));
    assert.equal(google.status, 503);
    assert.equal(google.json.error, "Sign-in isn't ready yet.");
    assert.equal((await quiet(() => call('enter', { provider: 'apple', idToken: 'x' }))).status, 503);
    assert.equal((await quiet(() => call('enter', { provider: 'email', email: 'mia@example.com', pin: '123456' }))).status, 503);
    assert.equal((await quiet(() => call('emailCode', { email: 'mia@example.com' }))).json.error, "Email sign-in isn't ready yet.");
    assert.equal((await quiet(() => call('register', { username: 'Pat', password: PW }, '', '9.9.9.9'))).status, 200, 'passwords still work');
    assert.ok(![...files.keys()].some((p) => p.startsWith('links/') || p.startsWith('codes/') || p.startsWith('limits/guess')), 'nothing unkeyed is written');
  }
  const { call, files, inbox } = setup();
  const gus = await call('enter', { provider: 'google', idToken: await jwt('google', 'g7'), username: 'Gus' });
  assert.equal(gus.status, 200);
  assert.ok(files.has(`links/google/${tag('g7')}.json`));
  assert.ok(!files.has(`links/google/${sha('g7')}.json`));
  await call('enter', { provider: 'apple', idToken: await jwt('apple', 'a7', { aud: 'app' }), username: 'Amy' });
  assert.ok(files.has(`links/apple/${tag('a7')}.json`));
  await call('emailCode', { email: 'mia@example.com' });
  assert.ok(files.has(`codes/${tag('mia@example.com')}.json`));
  assert.equal(codeFile(files, 'mia@example.com').hash, tag(`mia@example.com:${inbox[0].code}`));
  await call('register', { username: 'Pat', password: PW }, '', '9.9.9.9');
  assert.ok(files.has(`limits/reg-${tag('9.9.9.9')}.json`));
  await call('login', { username: 'pat', password: 'wrong123' }, '', '9.9.9.9');
  assert.ok(files.has(`limits/fails-${tag('9.9.9.9')}.json`));
  assert.ok(files.has(`limits/fail-${tag('pat|9.9.9.9')}.json`));
  assert.ok(![...files.keys()].some((p) => p.includes(sha('9.9.9.9'))), 'no plain scramble of the place');
  // The same sign-in under another key is filed somewhere else, so a copy of the database alone tells nothing.
  const other = setup({ key: 'another-fingerprint-key-0123456789' });
  await other.call('enter', { provider: 'google', idToken: await jwt('google', 'g7'), username: 'Gus' });
  assert.ok(!other.files.has(`links/google/${tag('g7')}.json`));
});

test('fingerprints: a missing or short key is said once in the logs, never the key itself', async () => {
  for (const [key, says] of [['', /FINGERPRINT_KEY is not set/], ['too-short-key', /FINGERPRINT_KEY is shorter than 32 characters/]]) {
    const { call } = setup({ key });
    const logged = [];
    const { error } = console;
    console.error = (...a) => logged.push(a.join(' '));
    try {
      await call('enter', { provider: 'google', idToken: 'x' });
      await call('emailCode', { email: 'mia@example.com' });
      await call('login', { username: 'nobody', password: 'whatever1' }, '', '9.9.9.9');
    } finally { console.error = error; }
    assert.equal(logged.length, 1, logged.join('\n'));
    assert.match(logged[0], says);
    if (key) assert.ok(!logged[0].includes(key));
  }
});

test('links from before the key: the first sign-in moves them to the keyed name, so nobody loses their account', async () => {
  const { call, files, inbox, revoked } = setup();
  // An Apple account and an email account as the server saved them before, under a plain scramble.
  const oldApple = `links/apple/${sha('a8')}.json`;
  files.set('users/amy.json', { data: { name: 'Amy', balance: 4000, sessions: [], links: { apple: { path: oldApple, apple: { refresh: 'r-old', client: 'app' } } } }, etag: 'a' });
  files.set(oldApple, { data: { id: 'amy' }, etag: 'b' });
  const oldEmail = `links/email/${sha('e.ve@gmail.com')}.json`; // the address as it was typed
  files.set('users/eve.json', { data: { name: 'Eve', balance: 5000, sessions: [], links: { email: { path: oldEmail } } }, etag: 'c' });
  files.set(oldEmail, { data: { id: 'eve' }, etag: 'd' });

  const amy = await call('enter', { provider: 'apple', idToken: await jwt('apple', 'a8', { aud: 'app' }) });
  assert.equal(amy.status, 200);
  assert.deepEqual([amy.json.name, amy.json.balance], ['Amy', 4000]);
  const newApple = `links/apple/${tag('a8')}.json`;
  assert.deepEqual(files.get(newApple).data, { id: 'amy' });
  assert.equal(files.has(oldApple), false, 'the plain scramble is gone');
  assert.deepEqual(files.get('users/amy.json').data.links.apple, { path: newApple, apple: { refresh: 'r-old', client: 'app' } });

  await call('emailCode', { email: 'e.ve@gmail.com' });
  const eve = await call('enter', { provider: 'email', email: 'e.ve@gmail.com', pin: inbox[0].code });
  assert.deepEqual([eve.status, eve.json.name], [200, 'Eve']);
  assert.equal(files.has(oldEmail), false);
  assert.equal(files.get('users/eve.json').data.links.email.path, `links/email/${tag('eve@gmail.com')}.json`);

  // Deleting finds the moved link, and Apple is still told.
  assert.deepEqual((await call('delete', { name: 'amy' }, amy.json.token)).json, { deleted: true });
  assert.equal(files.has(newApple), false);
  assert.deepEqual(revoked, [{ refresh: 'r-old', client: 'app' }]);
});

test('links from before the key: a move cut off halfway is finished next time, and a left-over one is not taken', async () => {
  const { call, files, fail } = setup();
  const oldLink = `links/google/${sha('g8')}.json`;
  files.set('users/gus.json', { data: { name: 'Gus', balance: 1, sessions: [], links: { google: { path: oldLink } } }, etag: 'a' });
  files.set(oldLink, { data: { id: 'gus' }, etag: 'b' });
  const token = await jwt('google', 'g8');
  fail((what, p) => what === 'update' && p === 'users/gus.json');
  assert.equal((await quiet(() => call('enter', { provider: 'google', idToken: token }))).status, 500);
  assert.ok(files.has(`links/google/${tag('g8')}.json`), 'the new link was made');
  assert.ok(files.has(oldLink), 'the old one stays until the account names the new one');
  fail();
  const gus = await call('enter', { provider: 'google', idToken: await jwt('google', 'g8') });
  assert.deepEqual([gus.status, gus.json.name], [200, 'Gus']);
  assert.equal(files.has(oldLink), false);

  // An old link whose account is gone (the name was taken again since) moves nothing and signs nobody in.
  const stale = `links/google/${sha('g6')}.json`;
  files.set(stale, { data: { id: 'gus' }, etag: 'c' });
  assert.deepEqual((await call('enter', { provider: 'google', idToken: await jwt('google', 'g6') })).json, { needsName: true });
  assert.equal(files.has(`links/google/${tag('g6')}.json`), false);
});

test('email: failed sends cost nothing, but one place gets only 10 of them an hour', async () => {
  const { call, mail } = setup();
  let asked = 0;
  const { send } = mail;
  mail.send = function (...a) { asked++; return send.apply(this, a); };
  mail.down = true;
  for (let i = 0; i < 10; i++) assert.equal((await quiet(() => call('emailCode', { email: 'neu@example.com' }, '', '7.7.7.7'))).status, 502, `try ${i}`);
  const more = await quiet(() => call('emailCode', { email: 'neu@example.com' }, '', '7.7.7.7'));
  assert.deepEqual([more.status, more.json.error], [429, 'Too many codes. Try again later.']);
  assert.equal(asked, 10, 'Resend is not asked again');
  mail.down = false;
  assert.equal((await call('emailCode', { email: 'neu@example.com' }, '', '7.7.8.8')).status, 200, 'another place still can');
  later(61 * MIN);
  assert.equal((await call('emailCode', { email: 'other@example.com' }, '', '7.7.7.7')).status, 200, 'and this one after an hour');
});

test('mail: a refused email logs no address', async () => {
  const had = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid `to`: secret.person@example.com' }), { status: 422 });
  try {
    await assert.rejects(realMail.send('secret.person@example.com', '123456'), (e) => {
      assert.equal(e.message, 'resend 422 validation_error');
      return true;
    });
  } finally { globalThis.fetch = had; }
});

test('a release check: account limits, deleting past a login lockout, results with no winner, old Apple accounts', async () => {
  const { call, revoked, files, user } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await call('register', { username: `kid${i}`, password: PW }, '', '9.9.9.9')).status, 200);
  assert.equal((await call('register', { username: 'kid10', password: PW }, '', '9.9.9.9')).status, 429, 'ten new accounts an hour from one place');
  assert.equal((await call('register', { username: 'kid10', password: PW }, '', '8.8.8.8')).status, 200);
  assert.ok(!JSON.stringify([...files]).includes('9.9.9.9'));

  const mia = await call('register', { username: 'Mia', password: PW });
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong12' }, '', '6.6.6.6');
  assert.equal((await call('login', { username: 'mia', password: PW }, '', '6.6.6.6')).status, 429, 'a stranger locked the login from there');
  assert.equal((await call('delete', { password: 'nope123' }, mia.json.token)).status, 403);
  assert.equal((await call('delete', { password: PW }, mia.json.token)).status, 200, 'but not the delete');

  const a = await call('register', { username: 'Ann', password: PW });
  const b = await call('register', { username: 'Bob', password: PW });
  const { code } = (await call('room', { op: 'open' }, a.json.token)).json;
  await call('room', { op: 'join', code }, b.json.token);
  await call('room', { op: 'start', code, game: 'abcdefgh2', bet: 1000, players: ['ann', 'bob'] }, a.json.token);
  await call('stake', { game: 'abcdefgh2', bet: 1000 }, a.json.token);
  await call('stake', { game: 'abcdefgh2', bet: 1000 }, b.json.token);
  const none = await call('settle', { game: 'abcdefgh2', winners: [] }, b.json.token);
  assert.equal(none.status, 400, 'a loser can\'t cancel the game');
  assert.deepEqual((await call('settle', { game: 'abcdefgh2', winners: ['ann'] }, b.json.token)).json, { pending: true });
  assert.equal((await call('settle', { game: 'abcdefgh2', winners: ['ann'] }, a.json.token)).json.delta, 1000);
  assert.equal((await call('settle', { game: 'abcdefgh2', winners: ['ann'] }, b.json.token)).json.delta, -1000);

  // An Apple account made while the key was missing gets its token at the next sign-in, so deleting can end it.
  const idToken = await jwt('apple', 'a9', { aud: 'app' });
  await call('enter', { provider: 'apple', idToken, username: 'Zoe' });
  delete user('zoe').links.apple.apple;
  const back = await call('enter', { provider: 'apple', idToken, code: 'c-later' });
  assert.equal(user('zoe').links.apple.apple.refresh, 'r-c-later');
  await call('delete', { name: 'zoe' }, back.json.token);
  assert.equal(revoked.at(-1).refresh, 'r-c-later');
});

test('the daily cleanup removes counters and codes after a day, rooms after two, bets and games after three', async () => {
  const { sweep } = await import('../lib/cleanup.js');
  const now = Date.parse('2027-01-10T03:00:00Z');
  const files = new Map([
    ['limits/ip-a.json', 25], ['limits/reg-b.json', 1], ['codes/c.json', 25], ['codes/d.json', 1],
    ['rooms/AAAAA.json', 49], ['rooms/BBBBB.json', 25],
    ['stakes/g1/x.json', 73], ['stakes/g2/y.json', 49],
    ['games/g1.json', 73], ['games/g2.json', 49],
    ['users/ann.json', 999], ['links/google/z.json', 999],
  ].map(([p, h]) => [p, now - h * 3600e3]));
  const asked = [];
  const store = {
    async removeOlder(prefix, before) {
      asked.push(prefix);
      const old = [...files].filter(([p, at]) => p.startsWith(prefix) && at < before.getTime()).map(([p]) => p);
      old.forEach((p) => files.delete(p));
      return old.length;
    },
  };
  assert.deepEqual(await sweep(store, now), { removed: 5, accounts: 0 }, 'without the account rules, no account goes');
  assert.deepEqual([...files.keys()].sort(), ['codes/d.json', 'games/g2.json', 'limits/reg-b.json', 'links/google/z.json', 'rooms/BBBBB.json', 'stakes/g2/y.json', 'users/ann.json']);
  assert.ok(!asked.some((p) => p.startsWith('users/') || p.startsWith('links/')), 'accounts and links are never swept by age (idle accounts go through the account rules, see cleanup.test.js)');
});
