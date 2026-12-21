// npm test: the account rules against an in-memory store, with real signed tokens.
import assert from 'node:assert/strict';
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
  const files = new Map(); let n = 0; const revoked = [];
  const store = {
    async read(p) { const f = files.get(p); return f ? { data: structuredClone(f.data), etag: f.etag } : null; },
    async create(p, data) { if (files.has(p)) return false; files.set(p, { data: structuredClone(data), etag: ++n }); return true; },
    async update(p, data, etag) { if (files.get(p)?.etag !== etag) return false; files.set(p, { data: structuredClone(data), etag: ++n }); return true; },
    async remove(p) { files.delete(p); },
  };
  const who = {
    verify: (p, t) => identity.verify(p, t, PROVIDERS),
    keep: async (code, client) => (code ? { refresh: `r-${code}`, client } : null),
    revoke: async (x) => { revoked.push(x); },
  };
  const handle = accounts(store, who);
  return { files, revoked, call: (action, body = {}, token = '') => handle({ action, ...body }, token), user: (id) => files.get(`users/${id}.json`).data };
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
