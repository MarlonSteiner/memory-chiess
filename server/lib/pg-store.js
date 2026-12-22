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

// A connection the pooler or the network dropped. The query may or may not have reached the database.
const LOST = new Set(['CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
const lost = (e) => LOST.has(e?.code) || LOST.has(e?.cause?.code);

// A new file starts at a random version, so a file that was removed and made again never hands out a version an
// old reader may still hold, and a write based on the old file can't land on the new one.
const START = 'floor(random() * 4e15)::bigint + 1';

// `max` is one connection for a function instance, which serves one request at a time; the local test server,
// which serves every test browser at once, asks for more.
export function pgStore(url = process.env.DATABASE_URL, schema = process.env.STORE_SCHEMA || 'memory_chiess', { max = 1 } = {}) {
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
  const json = (data) => JSON.stringify(data);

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
  const holds = async (path, data, version) =>
    (await sql()`select 1 from ${files()} where path = ${path} and data = ${json(data)}::text::jsonb
      ${version ? sql()`and version = ${version}::bigint` : sql()``}`).length === 1;

  return {
    async read(path) {
      // As text, read back with JSON.parse, so the answer is the same whatever types the driver knows.
      const [row] = await again(() => sql()`select data::text as data, version::text as version from ${files()} where path = ${path}`);
      return row ? { data: JSON.parse(row.data), etag: row.version } : null;
    },
    // False when the file is already there.
    async create(path, data) {
      const insert = async () => (await sql()`insert into ${files()} (path, data, version)
        values (${path}, ${json(data)}::text::jsonb, ${sql().unsafe(START)}) on conflict (path) do nothing returning path`).length === 1;
      return again(insert, async () => (await insert()) || holds(path, data));
    },
    // False when someone changed or removed the file since it was read.
    async update(path, data, etag) {
      if (!/^\d{1,16}$/.test(String(etag))) return false;
      const write = async () => (await sql()`update ${files()} set data = ${json(data)}::text::jsonb, version = version + 1, updated_at = now()
        where path = ${path} and version = ${String(etag)}::bigint returning path`).length === 1;
      return again(write, async () => (await write()) || holds(path, data, String(BigInt(etag) + 1n)));
    },
    async remove(path) {
      await again(() => sql()`delete from ${files()} where path = ${path}`);
    },
    // For the daily cleanup: removes the files in a folder that nobody wrote since `before`, and says how many.
    async removeOlder(prefix, before) {
      if (!/^[a-z]+\/$/.test(prefix)) throw new Error(`Bad folder ${prefix}`);
      const rows = await again(() => sql()`delete from ${files()} where starts_with(path, ${prefix}) and updated_at < ${before} returning path`);
      return rows.length;
    },
    async close() {
      await db?.end({ timeout: 5 });
      db = undefined;
    },
  };
}
