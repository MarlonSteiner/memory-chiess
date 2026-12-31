// The counters against abuse (limits/) and the email-code files (codes/) are only needed for a day, rooms for a
// day too, and bets and game results for a few days. A daily job removes old ones, so nothing piles up and no
// bet record outlives the account it belonged to by long.
// Accounts nobody used for two years (IDLE_MS) are removed too, the same way deleting one does, so their name is
// free again and no sign-in link points at an account that is gone.
import { IDLE_MS } from './accounts.js';

const DAY = 24 * 60 * 60 * 1000;
const KEEP = { 'limits/': DAY, 'codes/': DAY, 'rooms/': 2 * DAY, 'stakes/': 3 * DAY, 'games/': 3 * DAY };
export const IDLE_BATCH = 200; // idle accounts removed per run at most, so a run always ends in time; the rest go tomorrow

// expire(path, etag) removes one idle account (from accounts(...).expire). Without it, accounts are left alone.
export async function sweep(store, now = Date.now(), expire = null, batch = IDLE_BATCH) {
  let accounts = 0;
  let failed = 0;
  if (expire) {
    for (const { path, etag } of await store.older('users/', new Date(now - IDLE_MS), batch)) {
      // One account that can't be removed today doesn't stop the others.
      try {
        if (await expire(path, etag)) accounts++;
      } catch {
        failed++;
      }
    }
    if (failed) console.error(JSON.stringify({ event: 'cleanup-accounts-failed', count: failed }));
  }
  let removed = 0;
  for (const [prefix, age] of Object.entries(KEEP)) removed += await store.removeOlder(prefix, new Date(now - age));
  return { removed, accounts };
}
