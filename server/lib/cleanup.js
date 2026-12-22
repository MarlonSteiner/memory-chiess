// The counters against abuse (limits/) and the email-code files (codes/) are only needed for a day, rooms for a
// day too, and bets and game results for a few days. A daily job removes old ones, so nothing piles up and no
// bet record outlives the account it belonged to by long.
const DAY = 24 * 60 * 60 * 1000;
const KEEP = { 'limits/': DAY, 'codes/': DAY, 'rooms/': 2 * DAY, 'stakes/': 3 * DAY, 'games/': 3 * DAY };

export async function sweep({ list, del, now = Date.now() }) {
  let removed = 0;
  for (const [prefix, age] of Object.entries(KEEP)) {
    let cursor;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      const stale = page.blobs.filter((b) => now - new Date(b.uploadedAt).getTime() > age).map((b) => b.url);
      if (stale.length) await del(stale);
      removed += stale.length;
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  return removed;
}
