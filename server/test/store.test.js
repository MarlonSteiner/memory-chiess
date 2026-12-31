// The Postgres store against the real database, in the test schema: DATABASE_URL=... node --test test/store.test.js
// Skipped without DATABASE_URL, so `npm test` stays offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { pgStore } from '../lib/pg-store.js';

const url = process.env.DATABASE_URL;
const store = url && pgStore(url, 'memory_chiess_test', { max: 1 }); // one session, so dropConnections() cuts the right one
const run = randomBytes(4).toString('hex');
const p = (name) => `users/t-${run}-${name}.json`;

test('read, create, update and remove keep each file whole and in order', { skip: !url }, async () => {
  assert.equal(await store.read(p('a')), null);
  assert.equal(await store.create(p('a'), { coins: 100000, name: 'Ann', list: [1, 2], nested: { ok: true } }), true);
  assert.equal(await store.create(p('a'), { coins: 1 }), false, 'a second create is refused');
  const first = await store.read(p('a'));
  assert.deepEqual(first.data, { coins: 100000, name: 'Ann', list: [1, 2], nested: { ok: true } });
  assert.equal(await store.update(p('a'), { coins: 99000 }, first.etag), true);
  assert.equal(await store.update(p('a'), { coins: 1 }, first.etag), false, 'a stale version is refused');
  const second = await store.read(p('a'));
  assert.deepEqual(second.data, { coins: 99000 });
  assert.notEqual(second.etag, first.etag);
  assert.equal(await store.update(p('missing'), { coins: 1 }, second.etag), false, 'no update brings a file into being');
  for (const bad of [undefined, null, '', 'abc', '1 or 1=1', -1, {}]) assert.equal(await store.update(p('a'), { coins: 1 }, bad), false);
  await store.remove(p('a'));
  assert.equal(await store.read(p('a')), null);
  await store.remove(p('a')); // removing twice is fine
});

test('only one of many phones changing a file at once wins each round', { skip: !url }, async () => {
  await store.create(p('race'), { n: 0 });
  const { etag } = await store.read(p('race'));
  const wins = await Promise.all(Array.from({ length: 12 }, (_, i) => store.update(p('race'), { n: i + 1 }, etag)));
  assert.equal(wins.filter(Boolean).length, 1);
  const creates = await Promise.all(Array.from({ length: 12 }, () => store.create(p('race2'), { n: 1 })));
  assert.equal(creates.filter(Boolean).length, 1);
  await store.remove(p('race'));
  await store.remove(p('race2'));
});

test('paths with odd characters are just names', { skip: !url }, async () => {
  const odd = `links/email/t-${run}-'; drop table files; --%_.json`;
  assert.equal(await store.create(odd, { id: "o'brien" }), true);
  assert.deepEqual((await store.read(odd)).data, { id: "o'brien" });
  await store.remove(odd);
});

test('the cleanup removes only old files in the folder it is given', { skip: !url }, async () => {
  const fresh = `limits/t-${run}-fresh.json`;
  const user = p('keep');
  await store.create(fresh, { times: [] });
  await store.create(user, { coins: 1 });
  await store.removeOlder('limits/', new Date(Date.now() - 60e3)); // other test runs may have left older counters
  assert.ok(await store.read(fresh), 'a file written just now stays');
  assert.ok((await store.removeOlder('limits/', new Date(Date.now() + 60e3))) >= 1, 'once old enough it goes');
  assert.equal(await store.read(fresh), null);
  assert.ok(await store.read(user), 'other folders are untouched');
  await assert.rejects(store.removeOlder('', new Date()), /Bad folder/);
  await assert.rejects(store.removeOlder("limits/' or 1=1", new Date()), /Bad folder/);
  await store.remove(user);
});

test('a remove with a version only removes the file nobody changed since', { skip: !url }, async () => {
  await store.create(p('cond'), { n: 1 });
  const first = await store.read(p('cond'));
  await store.update(p('cond'), { n: 2 }, first.etag);
  assert.equal(await store.remove(p('cond'), first.etag), false, 'changed since: stays');
  assert.ok(await store.read(p('cond')));
  assert.equal(await store.remove(p('cond'), 'abc'), false);
  const second = await store.read(p('cond'));
  assert.equal(await store.remove(p('cond'), second.etag), true);
  assert.equal(await store.read(p('cond')), null);
});

test('the cleanup lists old files in a folder, oldest first, with their versions, and no more than asked', { skip: !url }, async () => {
  const mine = [p('old1'), p('old2'), p('old3')];
  for (const path of mine) await store.create(path, { n: 1 });
  const listed = (await store.older('users/', new Date(Date.now() + 60e3), 100000)).filter((f) => mine.includes(f.path));
  assert.deepEqual(listed.map((f) => f.path).sort(), [...mine].sort());
  for (const f of listed) assert.equal(f.etag, (await store.read(f.path)).etag);
  assert.equal((await store.older('users/', new Date(Date.now() + 60e3), 2)).length, 2);
  assert.equal((await store.older('users/', new Date(Date.now() - 60e3), 100000)).filter((f) => mine.includes(f.path)).length, 0, 'just written: not old');
  await assert.rejects(store.older('', new Date(), 1), /Bad folder/);
  for (const path of mine) await store.remove(path);
});

test('a file made again after removal never reuses an old version', { skip: !url }, async () => {
  await store.create(p('again'), { owner: 'first' });
  const old = await store.read(p('again'));
  await store.remove(p('again'));
  await store.create(p('again'), { owner: 'second' });
  assert.equal(await store.update(p('again'), { owner: 'first, overwriting' }, old.etag), false);
  assert.deepEqual((await store.read(p('again'))).data, { owner: 'second' });
  await store.remove(p('again'));
});

// Cuts the store's own connection, as the pooler or the network sometimes does. Only that one: the same login
// may be serving the live API at the same time.
async function dropConnections() {
  const pid = await store.connectionId();
  const other = postgres(url, { prepare: false, max: 1, ssl: { rejectUnauthorized: false } });
  await other`select pg_terminate_backend(${pid})`;
  await other.end();
}

test('after a dropped connection every call still answers right, and no write lands twice', { skip: !url }, async () => {
  await store.create(p('drop'), { n: 1 });
  let { etag } = await store.read(p('drop'));
  await dropConnections();
  assert.equal(await store.update(p('drop'), { n: 2 }, etag), true, 'update');
  ({ etag } = await store.read(p('drop')));
  assert.equal((await store.read(p('drop'))).data.n, 2);
  await dropConnections();
  assert.equal(await store.update(p('drop'), { n: 3 }, etag), true, 'update right after the drop');
  assert.equal(await store.update(p('drop'), { n: 4 }, etag), false, 'the same version once more is refused');
  await dropConnections();
  assert.equal(await store.create(p('drop2'), { made: 1 }), true, 'create');
  await dropConnections();
  assert.equal(await store.create(p('drop2'), { made: 2 }), false, 'create of an existing file');
  await dropConnections();
  assert.deepEqual((await store.read(p('drop2'))).data, { made: 1 }, 'read');
  await dropConnections();
  await store.remove(p('drop'));
  await store.remove(p('drop2'));
  assert.equal(await store.read(p('drop')), null);
});

// Holds the file locked from another session, ends the store's session while its write waits for the lock, then
// either changes the file itself (`theirs`) or leaves it, and lets go.
async function cutMidWrite(name, theirs) {
  await store.create(p(name), { n: 1 });
  const { etag } = await store.read(p(name));
  const pid = await store.connectionId();
  const holder = postgres(url, { prepare: false, max: 1, ssl: { rejectUnauthorized: false } });
  const cutter = postgres(url, { prepare: false, max: 1, ssl: { rejectUnauthorized: false } });
  let pending;
  await holder.begin(async (tx) => {
    await tx`select 1 from memory_chiess_test.files where path = ${p(name)} for update`;
    pending = store.update(p(name), { n: 2 }, etag);
    pending.catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    await cutter`select pg_terminate_backend(${pid})`;
    if (theirs) await tx`update memory_chiess_test.files set data = ${JSON.stringify(theirs)}::text::jsonb, version = version + 1 where path = ${p(name)}`;
  });
  await Promise.all([holder.end(), cutter.end()]);
  const result = await pending;
  const after = (await store.read(p(name))).data;
  await store.remove(p(name));
  return { result, after };
}

test('a session ended in the middle of a write is tried again', { skip: !url }, async () => {
  assert.deepEqual(await cutMidWrite('mid1'), { result: true, after: { n: 2 } });
});

test('a write cut off while someone else changed the file says no, so the caller reads again', { skip: !url }, async () => {
  assert.deepEqual(await cutMidWrite('mid2', { n: 3 }), { result: false, after: { n: 3 } });
});

test('a cut-off write is not taken for its own when someone else wrote the very same data', { skip: !url }, async () => {
  assert.deepEqual(await cutMidWrite('mid3', { n: 2 }), { result: false, after: { n: 2 } });
});

test('text jsonb cannot hold is cleaned instead of failing the write', { skip: !url }, async () => {
  const half = 'x'.repeat(5) + '\u{1F600}'.slice(0, 1);
  const odd = { note: `a\u0000b${half}`, [`k\u0000${half}`]: 1, list: [half, 'ok \u{1F600}'] };
  assert.equal(await store.create(p('odd'), odd), true);
  const { data, etag } = await store.read(p('odd'));
  assert.deepEqual(data, { note: 'abxxxxx\uFFFD', 'kxxxxx\uFFFD': 1, list: ['xxxxx\uFFFD', 'ok \u{1F600}'] });
  assert.equal(await store.update(p('odd'), { ...odd, n: 2 }, etag), true);
  assert.equal((await store.read(p('odd'))).data.n, 2);
  await store.remove(p('odd'));
});

test('an unknown schema is refused before connecting', () => {
  assert.throws(() => pgStore('postgres://x', 'public'), /Unknown store schema/);
});

test.after(() => store?.close());
