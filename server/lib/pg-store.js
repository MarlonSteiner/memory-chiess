import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';

// Accounts, rooms and bets are small JSON files kept by path in one Postgres table at Supabase. Every write after the
// first names the version it read, so two phones changing the same file never overwrite each other: the slower one
// is told no and tries again (see change() in accounts.js).
// DATABASE_URL is the server's own login (role mc_server), which can reach this table and nothing else.
// STORE_SCHEMA is memory_chiess for real accounts and memory_chiess_test for test runs.

const SCHEMAS = ['memory_chiess', 'memory_chiess_test'];

// The database's certificate must be signed by Supabase's own root (valid until 2031), so nobody in between can pose
// as the database. It's public; Supabase also offers it under Database settings, SSL.
const SUPABASE_ROOT = readFileSync(new URL('./supabase-root-2021.crt', import.meta.url), 'utf8');

// A connection the pooler or the network dropped, or a session the database or pooler ended (FATAL, or SQLSTATE
// class 08 or 57P, as the driver's own pool counts them). The query may or may not have reached the database.
const LOST = new Set(['CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
const lost = (e) => LOST.has(e?.code) || LOST.has(e?.cause?.code)
  || (e instanceof postgres.PostgresError && (e.severity === 'FATAL' || /^(08|57P)/.test(e.code || '')));

// A new file starts at a random version, so a file that was removed and made again never hands out a version an
// old reader may still hold, and a write based on the old file can't land on the new one. Updates count up from
// there; a create can tell its own file by the start it chose.
const START_BELOW = 2 ** 47;
const OWN_RANGE = 1_000_000n;

// Thrown when a dropped connection leaves it unknown whether a write landed and the file has moved on since.
// accounts.js answers it like any other error ("Something went wrong. Try again."), which is safer than guessing.
export class UnsureWrite extends Error { name = 'UnsureWrite'; }

// Postgres jsonb can't hold the NUL character or half of a UTF-16 pair, which JSON.stringify writes as escapes;
// user text cut with slice() can end in half an emoji. Both are dropped or replaced, in keys as well as values.
const fix = (t) => t.toWellFormed().replaceAll('\0', '');
function clean(key, value) {
  if (typeof value === 'string') return fix(value);
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).some((k) => fix(k) !== k)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [fix(k), v]));
  }
  return value;
}

// `max` is the most connections one function instance opens. The Vercel project runs with Fluid compute, so
// several requests can share an instance at once; 3 lets them run side by side, and with Supabase's 60
// connections and the session pooler there is room for many instances. The local test server, which serves
// every test browser at once, asks for more.
export function pgStore(url = process.env.DATABASE_URL, schema = process.env.STORE_SCHEMA || 'memory_chiess', { max = 3 } = {}) {
  if (!SCHEMAS.includes(schema)) throw new Error(`Unknown store schema ${schema}`);
  let db;
  // Opened on first use, so a cold start that never needs the store never connects. DATABASE_URL points at the
  // session pooler (port 5432): the transaction pooler (6543) left this driver's queued statements half sent and
  // their row locks held. Connections close after 20 idle seconds and are renewed every few minutes.
  const sql = () => (db ??= postgres(url, {
    prepare: false, max, idle_timeout: 20, max_lifetime: 5 * 60, connect_timeout: 8,
    ssl: { ca: SUPABASE_ROOT, rejectUnauthorized: true },
  }));
  const files = () => sql().identifier(schema, 'files');
  // Sent as plain text and turned into jsonb by Postgres, so the driver never encodes it a second time.
  const json = (data) => JSON.stringify(data, clean);

  // When the connection drops, ask once more on a fresh one. A write may have landed the first time: `landed`
  // then checks for it, so a write is never applied twice and never reported as failed when it worked.
  async function again(ask, landed = ask) {
    try {
      return await ask();
    } catch (e) {
      if (!lost(e)) throw e;
      return landed();
    }
  }
  // Every write stamps a random writer id, so after a dropped connection a write can tell its own row from
  // someone else's, even one with the very same data. Here: the file's version now, and whether `writer` wrote it.
  const now = async (path, writer) => (await sql()`select version::text as version, writer = ${writer}::uuid as mine
    from ${files()} where path = ${path}`)[0];

  return {
    async read(path) {
      // As text, read back with JSON.parse, so the answer is the same whatever types the driver knows.
      const [row] = await again(() => sql()`select data::text as data, version::text as version from ${files()} where path = ${path}`);
      return row ? { data: JSON.parse(row.data), etag: row.version } : null;
    },
    // False when the file is already there.
    async create(path, data) {
      const body = json(data), start = randomInt(1, START_BELOW), writer = randomUUID();
      const insert = async () => (await sql()`insert into ${files()} (path, data, version, writer)
        values (${path}, ${body}::text::jsonb, ${start}, ${writer}::uuid) on conflict (path) do nothing returning path`).length === 1;
      return again(insert, async () => {
        if (await insert()) return true;
        // Ours if we wrote it, or if it still counts up from the start we chose and was changed since (another
        // writer's start is a different random number).
        const row = await now(path, writer);
        const since = row ? BigInt(row.version) - BigInt(start) : -1n;
        return Boolean(row?.mine) || (since >= 0n && since < OWN_RANGE);
      });
    },
    // False when someone changed or removed the file since it was read.
    async update(path, data, etag) {
      if (!/^\d{1,16}$/.test(String(etag))) return false;
      const body = json(data), writer = randomUUID();
      const write = async () => (await sql()`update ${files()} set data = ${body}::text::jsonb, version = version + 1,
        updated_at = now(), writer = ${writer}::uuid where path = ${path} and version = ${String(etag)}::bigint returning path`).length === 1;
      return again(write, async () => {
        if (await write()) return true;
        const row = await now(path, writer);
        if (!row) return false; // removed: nothing to write to, as before
        // One step on: ours if we wrote it, otherwise someone else's write came first and ours never landed.
        if (BigInt(row.version) === BigInt(etag) + 1n) return Boolean(row.mine);
        // Further on: ours may have landed and been written over since. Saying no would make the caller apply its
        // change a second time, so stop instead.
        throw new UnsureWrite(`Unsure whether the write to ${path} landed`);
      });
    },
    // With an etag, removes the file only if nobody changed it since it was read, and says whether it did.
    async remove(path, etag) {
      if (etag === undefined) {
        await again(() => sql()`delete from ${files()} where path = ${path}`);
        return true;
      }
      if (!/^\d{1,16}$/.test(String(etag))) return false;
      const drop = async () => (await sql()`delete from ${files()} where path = ${path}
        and version = ${String(etag)}::bigint returning path`).length === 1;
      // After a dropped connection: gone means ours went through (or someone removed it first, which is the same).
      return again(drop, async () => (await drop())
        || (await sql()`select 1 from ${files()} where path = ${path}`).length === 0);
    },
    // For the daily cleanup: removes the files in a folder that nobody wrote since `before`, and says how many.
    async removeOlder(prefix, before) {
      if (!/^[a-z]+\/$/.test(prefix)) throw new Error(`Bad folder ${prefix}`);
      const rows = await again(() => sql()`delete from ${files()} where starts_with(path, ${prefix}) and updated_at < ${before} returning path`);
      return rows.length;
    },
    // For the daily cleanup: up to `limit` files in a folder that nobody wrote since `before`, oldest first, each
    // with the version it had, so removing it can check nobody wrote it in the meantime.
    async older(prefix, before, limit) {
      if (!/^[a-z]+\/$/.test(prefix)) throw new Error(`Bad folder ${prefix}`);
      const rows = await again(() => sql()`select path, version::text as version from ${files()}
        where starts_with(path, ${prefix}) and updated_at < ${before} order by updated_at limit ${limit}`);
      return rows.map((r) => ({ path: r.path, etag: r.version }));
    },
    // The database session this store uses, so a test can cut exactly that one. Tests open the store with
    // { max: 1 }, so every query uses that same session.
    async connectionId() {
      return (await sql()`select pg_backend_pid() as pid`)[0].pid;
    },
    async close() {
      await db?.end({ timeout: 5 });
      db = undefined;
    },
  };
}
