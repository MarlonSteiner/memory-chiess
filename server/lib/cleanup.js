// The counters against abuse (limits/) and the email-code files (codes/) are only needed for a day, rooms for a
// day too, and bets and game results for a few days. A daily job removes old ones, so nothing piles up and no
// bet record outlives the account it belonged to by long.
const DAY = 24 * 60 * 60 * 1000;
const KEEP = { 'limits/': DAY, 'codes/': DAY, 'rooms/': 2 * DAY, 'stakes/': 3 * DAY, 'games/': 3 * DAY };

export async function sweep(store, now = Date.now()) {
  let removed = 0;
  for (const [prefix, age] of Object.entries(KEEP)) removed += await store.removeOlder(prefix, new Date(now - age));
  return removed;
}
