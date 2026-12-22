// The counters against abuse (limits/) and the email-code files (codes/) are only needed for a day.
// A daily job removes the ones nobody has touched since, so they never pile up.
const DAY = 24 * 60 * 60 * 1000;

export async function sweep({ list, del, now = Date.now() }) {
  let removed = 0;
  for (const prefix of ['limits/', 'codes/']) {
    let cursor;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      const stale = page.blobs.filter((b) => now - new Date(b.uploadedAt).getTime() > DAY).map((b) => b.url);
      if (stale.length) await del(stale);
      removed += stale.length;
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  return removed;
}
