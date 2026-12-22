// npm test: the account rules against an in-memory store, with real signed tokens.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import { accounts } from '../lib/accounts.js';
import { identity } from '../lib/identity.js';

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

function setup() {
  const files = new Map(); let n = 0; const revoked = []; const codes = new Set();
  let broken = () => false; // makes the store fail on chosen writes
  const store = {
    async read(p) { const f = files.get(p); return f ? { data: structuredClone(f.data), etag: f.etag } : null; },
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
  const mail = { ready: true, down: false, async send(to, code) { if (this.down) throw new Error('mail down'); inbox.unshift({ to, code }); } };
  const handle = accounts(store, who, mail);
  return { files, revoked, inbox, mail, fail: (when = () => false) => { broken = when; }, call: (action, body = {}, token = '', ip) => handle({ action, ...body }, token, ip), user: (id) => files.get(`users/${id}.json`).data };
}

test('password accounts still work, and old ones without the new fields too', async () => {
  const { call, user } = setup();
  const a = await call('register', { username: 'Mia', password: 'secret1' });
  assert.equal(a.json.balance, 100000);
  assert.deepEqual(a.json.links, []);
  delete user('mia').ads;
  assert.equal((await call('login', { username: 'mia', password: 'secret1' })).status, 200);
  assert.equal((await call('login', { username: 'mia', password: 'wrong12' })).status, 401);
  assert.equal((await call('register', { username: 'MIA', password: 'secret1' })).status, 409);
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

test('connecting to an existing account keeps its money', async () => {
  const { call, user } = setup();
  const mia = (await call('register', { username: 'mia', password: 'secret1' })).json;
  user('mia').balance = 42000;
  const idToken = await jwt('apple', 'a1');
  const joined = await call('enter', { provider: 'apple', idToken, code: 'c' }, mia.token);
  assert.deepEqual(joined.json.links, ['apple']);
  const back = await call('enter', { provider: 'apple', idToken });
  assert.equal(back.json.balance, 42000);
  const bob = (await call('register', { username: 'bob', password: 'secret1' })).json;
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
  const a = (await call('register', { username: 'mia', password: 'secret1' })).json;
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
  const { call, user } = setup();
  const [a, b] = await Promise.all(['ann', 'bob'].map(async (username) => (await call('register', { username, password: 'secret1' })).json));
  const game = 'abcdefgh1', bet = 1500;
  for (const p of [a, b]) assert.equal((await call('stake', { game, bet }, p.token)).status, 200);
  assert.equal((await call('settle', { game, bet, players: ['ann', 'bob'], winners: ['ann'] }, a.token)).json.delta, 1500);
  assert.equal((await call('settle', { game, bet, players: ['ann', 'bob'], winners: ['ann'] }, b.token)).json.delta, -1500);
  assert.deepEqual([user('ann').balance, user('bob').balance], [101500, 98500]);
});

const quiet = async (run) => { // the server logs what went wrong; expected here
  const { error } = console;
  console.error = () => {};
  try { return await run(); } finally { console.error = error; }
};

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
  const mia = (await call('register', { username: 'mia', password: 'secret1' })).json;
  const both = await Promise.all(['g1', 'g2'].map(async (g) => call('enter', { provider: 'google', idToken: await jwt('google', g) }, mia.token)));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  assert.equal([...files.keys()].filter((p) => p.startsWith('links/')).length, 1);
  assert.equal((await call('delete', { password: 'secret1' }, mia.token)).status, 200);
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
  await call('register', { username: 'mia', password: 'secret1' });
  const body = { provider: 'apple', idToken: await jwt('apple', 'a1'), code: 'once' };
  assert.equal((await call('enter', { ...body, username: 'mia' })).status, 409);
  const made = (await call('enter', { ...body, username: 'mia2' })).json;
  await call('delete', { name: 'mia2' }, made.token);
  assert.equal(revoked.length, 1);
});

test('a burst of guesses runs into the lockout', async () => {
  const { call } = setup();
  await call('register', { username: 'mia', password: 'secret1' });
  const tries = await Promise.all(Array.from({ length: 30 }, (_, i) => call('login', { username: 'mia', password: i === 29 ? 'secret1' : `wrong${i}x` })));
  assert.ok(tries.filter((t) => t.status === 401).length <= 8);
  assert.notEqual(tries[29].status, 200);
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong12' });
  assert.equal((await call('login', { username: 'mia', password: 'secret1' })).status, 429);
});

test('the same watched ad counts once', async () => {
  const { call, user } = setup();
  const a = (await call('register', { username: 'mia', password: 'secret1' })).json;
  user('mia').balance = 0;
  assert.equal((await call('ad', { id: 'one' }, a.token)).json.ads, 1);
  user('mia').adAt = 0;
  assert.equal((await call('ad', { id: 'one' }, a.token)).json.ads, 1);
  assert.equal((await call('ad', { id: 'two' }, a.token)).json.ads, 2);
});

async function table(names = ['ann', 'bob']) {
  const all = setup();
  const seats = {};
  for (const username of names) seats[username] = (await all.call('register', { username, password: 'secret1' })).json;
  const game = 'abcdefgh1', bet = 50000;
  for (const n of names) await all.call('stake', { game, bet }, seats[n].token);
  const settle = (n, more = {}) => all.call('settle', { game, bet, players: names.map((x) => x.toLowerCase()), winners: ['ann'], ...more }, seats[n].token);
  return { ...all, seats, settle };
}

test('an interrupted payout is finished by the next report, and never paid twice', async () => {
  for (const down of ['ann', 'bob']) {
    const { settle, fail, user } = await table();
    fail((what, p) => what === 'update' && p === `users/${down}.json`);
    assert.equal((await quiet(() => settle('ann'))).status, 500);
    fail();
    assert.equal((await settle('bob')).json.delta, -50000);
    await Promise.all(['ann', 'bob', 'ann'].map((n) => settle(n)));
    assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
  }
});

test('naming a player twice wins nothing extra', async () => {
  const { settle, user } = await table();
  await settle('ann', { players: ['ann', 'bob', 'bob', 'bob'] });
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
});

test('every allowed name pays its bets', async () => {
  const { settle, user } = await table(['ann', '__proto__']);
  await settle('ann');
  assert.deepEqual([user('ann').balance, user('__proto__').balance], [150000, 50000]);
});

test('bets keep no name, and a new account never pays for an old one', async () => {
  const { call, files, seats, settle, user } = await table();
  await call('delete', { password: 'secret1' }, seats.bob.token);
  assert.ok(![...files].some(([p, f]) => `${p}${JSON.stringify(f.data)}`.includes('bob')));
  await call('register', { username: 'bob', password: 'secret2' });
  assert.equal((await settle('ann')).json.delta, 50000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 100000]);
});

test('games and accounts from before this version keep working', async () => {
  const { call, files, seats, settle, user } = await table();
  files.set('games/oldgame01.json', { data: { bet: 50000, deltas: { ann: 50000, bob: -50000 } }, etag: 'x' });
  assert.equal((await settle('bob', { game: 'oldgame01' })).json.delta, -50000);
  assert.equal(user('bob').balance, 100000); // was paid back then
  for (const n of ['ann', 'bob']) delete user(n).key;
  for (const n of ['ann', 'bob']) await call('stake', { game: 'newgame01', bet: 1000 }, seats[n].token);
  await settle('ann', { game: 'newgame01', bet: 1000 });
  assert.deepEqual([user('ann').balance, user('bob').balance], [101000, 99000]);
  // Bets placed on the old server, settled on the new one before the other phone repeats its bet.
  for (const n of ['ann', 'bob']) files.set(`stakes/midgame01/${n}.json`, { data: { bet: 1000 }, etag: n });
  await settle('ann', { game: 'midgame01', bet: 1000 });
  assert.deepEqual([user('ann').balance, user('bob').balance], [102000, 98000]);
});

test('the same sign-in sent twice at once ends in one working account', async () => {
  for (const connecting of [false, true]) {
    const { call, fail, files } = setup();
    const token = connecting ? (await call('register', { username: 'mia', password: 'secret1' })).json.token : '';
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
  fail((what, p) => what === 'update' && p.startsWith('games/')); // stays open
  await quiet(() => settle('ann'));
  fail();
  assert.equal(files.get('games/abcdefgh1.json').data.open, true);
  for (const n of ['ann', 'bob']) user(n).settled = []; // 30 games later
  files.get('games/abcdefgh1.json').data.at -= 16 * 60 * 1000;
  assert.equal((await settle('ann')).json.delta, 50000);
  assert.deepEqual([user('ann').balance, user('bob').balance], [150000, 50000]);
});

const codeFile = (files, email) => (email ? files.get(`codes/${createHash('sha256').update(email).digest('hex')}.json`) : [...files].find(([p]) => p.startsWith('codes/'))[1]).data;
const later = (files, ms, email) => { const f = codeFile(files, email); f.at -= ms; f.sent = f.sent.map((t) => t - ms); };

test('email: a code makes the account, signs in again later, and works only once', async () => {
  const { call, inbox, files } = setup();
  assert.deepEqual((await call('emailCode', { email: ' Mia@Example.com ' })).json, { sent: true });
  assert.equal(inbox[0].to, 'mia@example.com');
  assert.match(inbox[0].code, /^\d{6}$/);
  const pin = inbox[0].code;
  const wrongPin = pin === '000000' ? '111111' : '000000';
  assert.equal((await call('enter', { provider: 'email', email: 'mia@example.com', pin: wrongPin })).status, 403);
  assert.deepEqual((await call('enter', { provider: 'email', email: 'MIA@example.com', pin })).json, { needsName: true });
  const made = await call('enter', { provider: 'email', email: 'mia@example.com', pin, username: 'Mia' });
  assert.equal(made.json.name, 'Mia');
  assert.deepEqual(made.json.links, ['email']);
  assert.equal(made.json.password, false);
  assert.equal((await call('enter', { provider: 'email', email: 'mia@example.com', pin })).status, 403, 'a used code is spent');
  assert.equal((await call('emailCode', { email: 'mia@example.com' })).status, 429, 'not again right away');
  later(files, 31000);
  assert.equal((await call('emailCode', { email: 'mia@example.com' })).status, 200);
  const back = await call('enter', { provider: 'email', email: 'mia@example.com', pin: inbox[0].code });
  assert.equal(back.json.name, 'Mia');
  assert.ok(back.json.token);
  assert.ok(!JSON.stringify([...files]).includes('example.com'), 'the address itself is never stored');
});

test('email: guesses run out, old codes stop working, and the limits hold', async () => {
  const { call, inbox, files, mail } = setup();
  await call('emailCode', { email: 'lea@example.com' });
  const pin = inbox[0].code;
  for (let i = 0; i < 8; i++) {
    const guess = String((+pin + 1 + i) % 1e6).padStart(6, '0');
    assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin: guess })).status, 403);
  }
  assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin })).status, 403, 'too many guesses');
  later(files, 31000);
  await call('emailCode', { email: 'lea@example.com' });
  later(files, 11 * 60 * 1000);
  assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin: inbox[0].code })).status, 403, 'too old');
  const f = codeFile(files);
  f.sent = [1, 2, 3, 4, 5].map((k) => Date.now() - k * 60 * 1000);
  assert.equal((await call('emailCode', { email: 'lea@example.com' })).status, 429, 'five an hour');
  for (const email of ['', 'lea', 'lea@x', 'a b@example.com', `${'a'.repeat(250)}@example.com`, 7]) {
    assert.equal((await call('emailCode', { email })).status, 400);
  }
  assert.equal((await call('enter', { provider: 'email', email: 'lea@example.com', pin: '12345' })).status, 403);
  mail.down = true;
  assert.equal((await call('emailCode', { email: 'ann@example.com' })).status, 502);
  mail.ready = false;
  assert.equal((await call('emailCode', { email: 'bob@example.com' })).status, 503);
});

test('email: connects to a signed-in account, and deleting frees it again', async () => {
  const { call, inbox, files } = setup();
  const ann = await call('register', { username: 'Ann', password: 'secret1' });
  await call('emailCode', { email: 'ann@example.com' });
  const linked = await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code }, ann.json.token);
  assert.deepEqual(linked.json.links, ['email']);
  assert.equal(linked.json.balance, 100000);
  later(files, 31000);
  await call('emailCode', { email: 'ann@example.com' });
  assert.equal((await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code })).json.name, 'Ann');
  assert.equal((await call('delete', { password: 'secret1' }, ann.json.token)).status, 200);
  assert.ok(![...files.keys()].some((p) => p.startsWith('links/') || p.startsWith('codes/')), 'no link or code left');
  await call('emailCode', { email: 'ann@example.com' });
  assert.deepEqual((await call('enter', { provider: 'email', email: 'ann@example.com', pin: inbox[0].code })).json, { needsName: true });
});

test('email: only bare addresses, a daily limit on tries across codes, and a limit per internet address', async () => {
  const { call, inbox, files } = setup();
  for (const email of ['q<x@example.com>', '"a"<x@example.com>', 'x@example.com.', 'a,b@example.com', 'x@exa mple.com']) {
    assert.equal((await call('emailCode', { email })).status, 400, email);
  }
  assert.equal((await call('emailCode', { email: 'Ok.Name+tag@Mail.Example.co' })).status, 200);
  for (let round = 0; round < 3; round++) {
    if (round) later(files, 31000, 'lea@example.com');
    assert.equal((await call('emailCode', { email: 'lea@example.com' })).status, 200);
    for (let i = 0; i < 8; i++) await call('enter', { provider: 'email', email: 'lea@example.com', pin: String((+inbox[0].code + 1 + i) % 1e6).padStart(6, '0') });
  }
  later(files, 31000, 'lea@example.com');
  assert.equal((await call('emailCode', { email: 'lea@example.com' })).status, 200);
  const right = await call('enter', { provider: 'email', email: 'lea@example.com', pin: inbox[0].code });
  assert.equal(right.status, 429, 'twenty tries a day, whatever the code');
  await call('emailCode', { email: 'bo@example.com' }, '', '1.2.3.4');
  assert.equal((await call('enter', { provider: 'email', email: 'bo@example.com', pin: inbox[0].code, username: 'x' })).status, 400, 'a bad name is caught first');
  assert.equal(codeFile(files, 'bo@example.com').tries, 0, 'and costs no try');
  for (let i = 0; i < 9; i++) assert.equal((await call('emailCode', { email: `p${i}@example.com` }, '', '1.2.3.4')).status, 200);
  assert.equal((await call('emailCode', { email: 'p9@example.com' }, '', '1.2.3.4')).status, 429, 'ten an hour from one place');
  assert.equal((await call('emailCode', { email: 'p9@example.com' }, '', '5.6.7.8')).status, 200);
  assert.ok(!JSON.stringify([...files]).includes('1.2.3.4'), 'the internet address is not stored');
});

test('a release check: account limits, deleting past a login lockout, results with no winner, old Apple accounts', async () => {
  const { call, revoked, files, user } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await call('register', { username: `kid${i}`, password: 'secret1' }, '', '9.9.9.9')).status, 200);
  assert.equal((await call('register', { username: 'kid10', password: 'secret1' }, '', '9.9.9.9')).status, 429, 'ten new accounts an hour from one place');
  assert.equal((await call('register', { username: 'kid10', password: 'secret1' }, '', '8.8.8.8')).status, 200);
  assert.ok(!JSON.stringify([...files]).includes('9.9.9.9'));

  const mia = await call('register', { username: 'Mia', password: 'secret1' });
  for (let i = 0; i < 8; i++) await call('login', { username: 'mia', password: 'wrong12' });
  assert.equal((await call('login', { username: 'mia', password: 'secret1' })).status, 429, 'a stranger locked the login');
  assert.equal((await call('delete', { password: 'nope123' }, mia.json.token)).status, 403);
  assert.equal((await call('delete', { password: 'secret1' }, mia.json.token)).status, 200, 'but not the delete');

  const a = await call('register', { username: 'Ann', password: 'secret1' });
  const b = await call('register', { username: 'Bob', password: 'secret1' });
  await call('stake', { game: 'abcdefgh2', bet: 1000 }, a.json.token);
  await call('stake', { game: 'abcdefgh2', bet: 1000 }, b.json.token);
  const none = await call('settle', { game: 'abcdefgh2', bet: 1000, players: ['ann', 'bob'], winners: [] }, b.json.token);
  assert.equal(none.status, 400, 'a loser can\'t cancel the game');
  assert.equal((await call('settle', { game: 'abcdefgh2', bet: 1000, players: ['ann', 'bob'], winners: ['ann'] }, b.json.token)).json.delta, -1000);

  // An Apple account made while the key was missing gets its token at the next sign-in, so deleting can end it.
  const idToken = await jwt('apple', 'a9', { aud: 'app' });
  await call('enter', { provider: 'apple', idToken, username: 'Zoe' });
  delete user('zoe').links.apple.apple;
  const back = await call('enter', { provider: 'apple', idToken, code: 'c-later' });
  assert.equal(user('zoe').links.apple.apple.refresh, 'r-c-later');
  await call('delete', { name: 'zoe' }, back.json.token);
  assert.equal(revoked.at(-1).refresh, 'r-c-later');
});

test('the daily cleanup removes only counters and code files nobody touched for a day', async () => {
  const { sweep } = await import('../lib/cleanup.js');
  const now = Date.parse('2027-01-10T03:00:00Z');
  const old = new Date(now - 25 * 3600e3).toISOString(), fresh = new Date(now - 3600e3).toISOString();
  const blobs = [['limits/ip-a.json', old], ['limits/reg-b.json', fresh], ['codes/c.json', old], ['codes/d.json', fresh], ['users/ann.json', old]]
    .map(([p, at]) => ({ url: `https://x/${p}`, pathname: p, uploadedAt: at }));
  const gone = [];
  const list = async ({ prefix, cursor }) => {
    const all = blobs.filter((b) => b.pathname.startsWith(prefix));
    return cursor ? { blobs: all.slice(1), hasMore: false } : { blobs: all.slice(0, 1), hasMore: all.length > 1, cursor: 'next' };
  };
  const removed = await sweep({ list, del: async (urls) => gone.push(...urls), now });
  assert.equal(removed, 2);
  assert.deepEqual(gone, ['https://x/limits/ip-a.json', 'https://x/codes/c.json']);
});
