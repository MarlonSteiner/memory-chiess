import { createHash, timingSafeEqual } from 'node:crypto';
import { accounts } from '../lib/accounts.js';
import { sweep } from '../lib/cleanup.js';
import { identity } from '../lib/identity.js';
import { pgStore } from '../lib/pg-store.js';

// Both sides are scrambled to the same length first, so the comparison takes as long however much of the
// header is right, and a stranger can't find the secret one character at a time. No secret, no entry.
const digest = (s) => createHash('sha256').update(s).digest();
export const allowed = (header, secret = process.env.CRON_SECRET) => typeof secret === 'string' && secret.length > 0
  && timingSafeEqual(digest(typeof header === 'string' ? header : ''), digest(`Bearer ${secret}`));

// The route, with the store and the account rules passed in, so tests can run it without a database.
export function cleanupRoute(store, expire) {
  return async function cleanup(req, res) {
    if (!allowed(req.headers?.authorization)) return res.status(401).json({ error: 'Not allowed.' });
    try {
      return res.status(200).json(await sweep(store, Date.now(), expire));
    } catch (e) {
      // Only what kind of error, never the message: a database error could name the connection.
      console.error(JSON.stringify({ event: 'cleanup-failed', name: e?.name, code: e?.code }));
      return res.status(500).json({ error: 'Cleanup failed.' });
    }
  };
}

// Vercel runs this once a day (vercel.json) and signs the call with CRON_SECRET. Nobody else can start it.
// The daily query also keeps the free Supabase database from pausing for lack of use.
const store = pgStore();
export default cleanupRoute(store, accounts(store, identity).expire);
