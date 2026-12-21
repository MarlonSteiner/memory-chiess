// The player's account. Names, sign-ins and coins live on a small server; rooms stay on the relay.
const Account = (() => {
  const KEY = 'memory-chiess:account';

  let me = null; // { id, name, balance, ads, password, links, token }
  try { me = JSON.parse(localStorage.getItem(KEY)); } catch {}

  function remember(next) {
    me = next;
    try {
      if (me) localStorage.setItem(KEY, JSON.stringify(me));
      else localStorage.removeItem(KEY);
    } catch {}
  }

  async function call(action, body = {}) {
    let res;
    try {
      res = await fetch(Config.api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(me && { Authorization: `Bearer ${me.token}` }) },
        body: JSON.stringify({ action, ...body }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error("Couldn't reach the server. Check your internet and try again.");
    }
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && me) remember(null);
    if (!res.ok) throw new Error(json.error || 'Something went wrong. Try again.');
    return json;
  }

  return {
    get id() { return me?.id; },
    get name() { return me?.name; },
    get balance() { return me?.balance ?? 0; },
    get signedIn() { return !!me; },
    get ads() { return me?.ads ?? 0; },
    get links() { return me?.links ?? []; },
    get hasPassword() { return me?.password ?? true; },
    async enter(action, username, password) { remember(await call(action, { username, password })); },
    // Google or Apple. Someone new gets { needsName: true } and calls this again with a name.
    // If a player is already signed in, it connects to their account instead.
    async enterWith(proof, username) {
      const got = await call('enter', { ...proof, username });
      if (!got.needsName) remember({ ...me, ...got });
      return got;
    },
    signOut() { remember(null); },
    async remove(confirm) { await call('delete', confirm); remember(null); },
    async watchedAd() { remember({ ...me, ...await call('ad') }); },
    async refresh() {
      if (!me) return;
      const latest = await call('me');
      if (me) remember({ ...me, ...latest });
    },
    stake: (game, bet) => call('stake', { game, bet }),
    settle: (game, bet, players, winners) => call('settle', { game, bet, players, winners }),
  };
})();
