// The player's account. Names, sign-ins and coins live on a small server; rooms stay on the relay.
const Account = (() => {
  const KEY = 'memory-chiess:account';

  let me = null; // { id, name, balance, ads, password, links, token, pendingAd }
  try { me = JSON.parse(localStorage.getItem(KEY)); } catch {}

  function remember(next) {
    me = next;
    try {
      if (me) localStorage.setItem(KEY, JSON.stringify(me));
      else localStorage.removeItem(KEY);
    } catch {}
  }

  async function call(action, body = {}) {
    const token = me?.token;
    let res;
    try {
      res = await fetch(Config.api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
        body: JSON.stringify({ action, ...body }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error("Couldn't reach the server. Check your internet and try again.");
    }
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && token && me?.token === token) remember(null);
    if (!res.ok) throw Object.assign(new Error(json.error || 'Something went wrong. Try again.'), { status: res.status });
    return json;
  }

  // An answer can arrive after the player signed out or changed accounts, so it only counts for who asked.
  async function update(action, body, extra) {
    const token = me?.token;
    const got = await call(action, body);
    if (token && me?.token === token && !got.needsName) remember({ ...me, ...got, ...extra });
    return got;
  }

  async function keepToken(action, body) {
    const token = me?.token;
    const got = await call(action, body);
    if (typeof got.token === 'string' && token && me?.token === token) remember({ ...me, token: got.token });
    return got;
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
      const got = await update('enter', { ...proof, username });
      if (got.token) remember(got);
      return got;
    },
    emailCode: (email) => call('emailCode', { email }),
    // Ends the sign-in on the server too, so a copy of the token stops working. Leaves at once either way.
    signOut() {
      const token = me?.token;
      remember(null);
      if (token) fetch(Config.api, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ action: 'signout' }), keepalive: true }).catch(() => {});
    },
    async remove(confirm) { await call('delete', confirm); remember(null); },
    // Both end every other sign-in. If the server hands this phone a fresh token, it is kept.
    signOutOthers: () => keepToken('signOutOthers', {}),
    changePassword: (password, newPassword) => keepToken('changePassword', { password, newPassword }),
    // A watched ad is written down before it is reported, so a lost connection can't lose it.
    get adWaiting() { return !!me?.pendingAd; },
    watchedAd() { if (me) remember({ ...me, pendingAd: crypto.randomUUID() }); },
    async reportAd() {
      if (!me?.pendingAd) return;
      try {
        await update('ad', { id: me.pendingAd }, { pendingAd: undefined });
      } catch (e) {
        if (e.status !== 409) throw e;
        await update('me', {}, { pendingAd: undefined }); // the purse is full already
      }
    },
    async refresh() { if (me) await update('me'); },
    stake: (game, bet) => call('stake', { game, bet }),
    settle: (game, winners) => call('settle', { game, winners }),
    forfeit: (game) => call('settle', { game, forfeit: true }),
    // Rooms: the server makes the code and keeps the secret that encrypts the room.
    openRoom: (key) => call('room', { op: 'open', key }),
    joinRoom: (code, key) => call('room', { op: 'join', code, key }),
    roomKeys: (code) => call('room', { op: 'keys', code }).then((r) => r.keys),
    startGame: (code, game, bet, players) => call('room', { op: 'start', code, game, bet, players }),
  };
})();
