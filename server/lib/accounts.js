// Accounts and bets. The store is passed in, so the same rules run on Vercel and in local tests.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const START_BALANCE = 100000;
const MIN_BET = 1000;
const BET_STEP = 500;
const MAX_SESSIONS = 5;
const ADS_FOR_REFILL = 3;
const AD_GAP_MS = 5000; // no rewarded ad is shorter, so a faster report isn't a watched ad
const MAX_FAILS = 8;
const LOCK_MS = 10 * 60 * 1000;
const NAME = /^[A-Za-z0-9_-]{3,10}$/;
const GAME = /^[a-z0-9]{8,32}$/;

const hashPassword = async (password, salt) => (await promisify(scrypt)(password, salt, 32)).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const userPath = (id) => `users/${id}.json`;
const linkPath = (provider, sub) => `links/${provider}/${sha(sub)}.json`;

class Refusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function accounts(store, identity) {
  // Two phones can write the same account at once, so a lost race reads again and retries.
  async function change(id, edit) {
    for (let i = 0; i < 6; i++) {
      const found = await store.read(userPath(id));
      if (!found) throw new Refusal(404, 'That account no longer exists.');
      edit(found.data);
      if (await store.update(userPath(id), found.data, found.etag)) return found.data;
    }
    throw new Refusal(503, 'The server is busy. Try again.');
  }

  function checkName(username) {
    if (typeof username !== 'string' || !NAME.test(username)) {
      throw new Refusal(400, 'Names have 3 to 10 letters or numbers.');
    }
  }

  function checkLogin(username, password) {
    checkName(username);
    if (typeof password !== 'string' || password.length < 6 || password.length > 72) {
      throw new Refusal(400, 'Passwords have at least 6 characters.');
    }
  }

  function newSession(user, id) {
    const secret = randomBytes(24).toString('hex');
    user.sessions = [...user.sessions, sha(secret)].slice(-MAX_SESSIONS);
    return `${id}.${secret}`;
  }

  const profile = (user, token) => ({
    id: user.name.toLowerCase(), name: user.name, balance: user.balance, ads: user.ads ?? 0,
    password: !!user.hash, links: Object.keys(user.links ?? {}), ...(token && { token }),
  });

  async function addUser(username, extra) {
    const id = username.toLowerCase();
    const user = { name: username, balance: START_BALANCE, sessions: [], fails: 0, lockedUntil: 0, ...extra };
    const token = newSession(user, id);
    if (!await store.create(userPath(id), user)) throw new Refusal(409, 'That name is taken.');
    return { id, user, token };
  }

  async function startSession(id, edit = () => {}) {
    let token;
    const user = await change(id, (u) => { edit(u); token = newSession(u, id); });
    return profile(user, token);
  }

  async function register({ username, password }) {
    checkLogin(username, password);
    const salt = randomBytes(16).toString('hex');
    const { user, token } = await addUser(username, { salt, hash: await hashPassword(password, salt) });
    return profile(user, token);
  }

  // Wrong passwords count towards a short lockout, so nobody can guess one by trying thousands.
  async function checkPassword(id, user, password, wrong) {
    if (!user.hash) throw wrong; // signs in with Google or Apple only
    if (user.lockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Wait a few minutes.');
    const given = Buffer.from(await hashPassword(password, user.salt), 'hex');
    if (timingSafeEqual(given, Buffer.from(user.hash, 'hex'))) return;
    await change(id, (u) => {
      u.fails++;
      if (u.fails >= MAX_FAILS) { u.fails = 0; u.lockedUntil = Date.now() + LOCK_MS; }
    });
    throw wrong;
  }

  async function login({ username, password }) {
    checkLogin(username, password);
    const id = username.toLowerCase();
    const found = await store.read(userPath(id));
    const wrong = new Refusal(401, 'Wrong name or password.');
    if (!found) throw wrong;
    await checkPassword(id, found.data, password, wrong);
    return startSession(id, (u) => { u.fails = 0; });
  }

  // Continue with Google or Apple. Three outcomes: signs in the player it belongs to, connects it to the
  // player who is already signed in, or (nobody yet) asks for a name and then makes the account.
  async function enter({ provider, idToken, code, redirect, username }, token) {
    const who = await identity.verify(provider, idToken);
    if (!who) throw new Refusal(403, "That sign-in didn't work. Try again.");
    const path = linkPath(provider, who.sub);
    const me = token ? await signedIn(token) : null;
    const link = await store.read(path);
    const owner = link && await store.read(userPath(link.data.id));
    if (owner?.data.links?.[provider]) {
      if (me && me.id !== link.data.id) throw new Refusal(409, `That is already connected to ${owner.data.name}.`);
      return me ? profile(me.user) : startSession(link.data.id);
    }
    if (link) await store.remove(path); // left over from a deleted account

    if (!me && username === undefined) return { needsName: true };
    if (!me) checkName(username);
    if (me?.user.links?.[provider]) throw new Refusal(409, 'Your account already has one connected.');
    const saved = provider === 'apple' ? await identity.keep(code, who.client, redirect) : null;
    const entry = { path, ...(saved && { apple: saved }) };
    const id = me ? me.id : username.toLowerCase();
    const added = me ? null : await addUser(username, { links: { [provider]: entry } });
    if (!await store.create(path, { id })) {
      if (added) await store.remove(userPath(id));
      throw new Refusal(409, 'Please try again.');
    }
    if (added) return profile(added.user, added.token);
    return profile(await change(id, (u) => { u.links = { ...u.links, [provider]: entry }; }));
  }

  async function signedIn(token) {
    const [id, secret] = String(token).split('.');
    const found = id && secret && NAME.test(id) ? await store.read(userPath(id)) : null;
    if (!found || !found.data.sessions.includes(sha(secret))) throw new Refusal(401, 'Please sign in again.');
    return { id, user: found.data };
  }

  function checkBet(game, bet) {
    if (typeof game !== 'string' || !GAME.test(game)) throw new Refusal(400, 'Unknown game.');
    if (!Number.isInteger(bet) || bet < MIN_BET || bet % BET_STEP) throw new Refusal(400, 'That bet is not allowed.');
  }

  // Deleting asks for the password again (or the player's name, without a password), so it never happens by accident.
  async function remove({ password, name }, token) {
    const { id, user } = await signedIn(token);
    if (user.hash) {
      if (typeof password !== 'string') throw new Refusal(400, 'Type your password to delete your account.');
      await checkPassword(id, user, password, new Refusal(403, 'Wrong password.')); // not 401, which signs the phone out
    } else if (String(name).trim().toLowerCase() !== id) {
      throw new Refusal(403, `Type ${user.name} to delete your account.`);
    }
    const links = Object.values(user.links ?? {});
    await store.remove(userPath(id));
    await Promise.all(links.map(async (l) => {
      await store.remove(l.path);
      if (l.apple) await identity.revoke(l.apple).catch((e) => console.error('apple revoke', e.message));
    }));
    return { deleted: true };
  }

  // Three watched ads fill an empty purse. The count is kept here, so closing the app keeps the progress.
  async function ad(_, token) {
    const { id } = await signedIn(token);
    return profile(await change(id, (u) => {
      if (u.balance >= MIN_BET) throw new Refusal(409, 'You still have coins to play with.');
      if (Date.now() - (u.adAt ?? 0) < AD_GAP_MS) throw new Refusal(429, 'That was too fast. Try again.');
      u.adAt = Date.now();
      u.ads = (u.ads ?? 0) + 1;
      if (u.ads >= ADS_FOR_REFILL) { u.ads = 0; u.balance = START_BALANCE; }
    }));
  }

  // Each phone agrees to its own bet, so nobody can be charged for a game they never played.
  async function stake({ game, bet }, token) {
    const { id, user } = await signedIn(token);
    checkBet(game, bet);
    if (user.balance < bet) throw new Refusal(409, 'Not enough coins for this bet.');
    await store.create(`stakes/${game}/${id}.json`, { bet });
    return profile(user);
  }

  // Every phone reports the end of the game. The first report pays out and the rest get the same answer.
  async function settle({ game, bet, players, winners }, token) {
    const { id } = await signedIn(token);
    checkBet(game, bet);
    if (!Array.isArray(players) || !Array.isArray(winners) || players.length > 4) throw new Refusal(400, 'Unknown game.');
    const path = `games/${game}.json`;
    const done = await store.read(path);
    if (done) return { delta: done.data.deltas[id] ?? 0 };

    const ids = players.filter((p) => typeof p === 'string' && NAME.test(p));
    const stakes = await Promise.all(ids.map((p) => store.read(`stakes/${game}/${p}.json`)));
    const betting = ids.filter((_, i) => stakes[i]?.data.bet === bet);
    if (!betting.includes(id)) throw new Refusal(403, 'You have no bet in this game.');
    const paid = betting.filter((p) => winners.includes(p));
    const deltas = {};
    if (betting.length > 1 && paid.length) {
      const share = Math.floor((bet * betting.length) / paid.length);
      for (const p of betting) deltas[p] = (paid.includes(p) ? share : 0) - bet;
    }
    if (!await store.create(path, { bet, deltas })) {
      const first = await store.read(path);
      return { delta: first.data.deltas[id] ?? 0 };
    }
    // A player who deleted their account mid-game just isn't paid; everyone else still is.
    await Promise.all(Object.entries(deltas).filter(([, d]) => d).map(([p, d]) =>
      change(p, (u) => { u.balance = Math.max(0, u.balance + d); })
        .catch((e) => { if (e.status !== 404) throw e; })));
    return { delta: deltas[id] ?? 0 };
  }

  const actions = {
    register: (body) => register(body),
    login: (body) => login(body),
    me: async (_, token) => profile((await signedIn(token)).user),
    enter,
    delete: remove,
    ad,
    stake,
    settle,
  };

  return async function handle(body, token) {
    const run = actions[body?.action];
    if (!run) return { status: 400, json: { error: 'Unknown request.' } };
    try {
      return { status: 200, json: await run(body, token) };
    } catch (e) {
      if (e instanceof Refusal) return { status: e.status, json: { error: e.message } };
      console.error(e);
      return { status: 500, json: { error: 'Something went wrong. Try again.' } };
    }
  };
}
