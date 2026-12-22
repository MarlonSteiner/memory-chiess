// Accounts and bets. The store is passed in, so the same rules run on Vercel and in local tests.
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const START_BALANCE = 100000;
const MIN_BET = 1000;
const BET_STEP = 500;
const MAX_SESSIONS = 5;
const ADS_FOR_REFILL = 3;
const AD_GAP_MS = 5000; // no rewarded ad is shorter, so a faster report isn't a watched ad
const MAX_FAILS = 8;
const KEEP_SETTLED = 30; // finished games remembered per player, so none is paid twice
const PAYOUT_MS = 15 * 60 * 1000; // an interrupted payout can be finished this long; must be shorter than 30 games take
const LOCK_MS = 10 * 60 * 1000;
const NAME = /^[A-Za-z0-9_-]{3,10}$/;
const GAME = /^[a-z0-9]{8,32}$/;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z0-9-]{2,}$/; // a bare address, nothing around it
const CODE_MS = 10 * 60 * 1000; // a code works this long
const CODE_TRIES = 8; // then it stops working, so six digits can't be guessed
const RESEND_MS = 30 * 1000;
const SENDS_PER_HOUR = 5; // per address, so nobody can flood someone's inbox
const SENDS_PER_DAY = 10;
const CHECKS_PER_DAY = 20; // per address, across all its codes, so guessing slowly over weeks doesn't work either
const NEW_ACCOUNTS_PER_HOUR = 10; // per phone or computer; a family at one table still fits
const IP_PER_HOUR = 10; // per phone or computer, so one script can't mail lots of strangers
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const hashPassword = async (password, salt) => (await promisify(scrypt)(password, salt, 32)).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const userPath = (id) => `users/${id}.json`;
// Bets are filed under a scramble of game and player, so they hold no name once an account is gone.
const betTag = (game, id) => sha(`${game}:${id}`).slice(0, 32);
const linkPath = (provider, sub) => `links/${provider}/${sha(sub)}.json`;
// Codes are filed under a scramble of the address, so the address itself is never kept.
const codePath = (email) => `codes/${sha(email)}.json`;

class Refusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function accounts(store, identity, mail = { ready: false }) {
  // Two phones can write the same account at once, so a lost race reads again and retries.
  // An edit that returns false leaves the account as it is.
  async function change(id, edit) {
    for (let i = 0; i < 6; i++) {
      const found = await store.read(userPath(id));
      if (!found) throw new Refusal(404, 'That account no longer exists.');
      if (edit(found.data) === false) return found.data;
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
    // The key tells this account from a later one with the same name.
    const user = { key: randomBytes(8).toString('hex'), name: username, balance: START_BALANCE, sessions: [], fails: 0, lockedUntil: 0, ...extra };
    const token = newSession(user, id);
    if (!await store.create(userPath(id), user)) throw new Refusal(409, 'That name is taken.');
    return { id, user, token };
  }

  async function startSession(id, edit = () => {}) {
    let token;
    const user = await change(id, (u) => { edit(u); token = newSession(u, id); });
    return profile(user, token);
  }

  async function register({ username, password }, ip) {
    checkLogin(username, password);
    // One place can only make so many accounts, so a script can't fill the store.
    if (ip) await count(`limits/reg-${sha(String(ip))}.json`, NEW_ACCOUNTS_PER_HOUR, HOUR, new Refusal(429, 'Too many new accounts from here. Try again later.'));
    const salt = randomBytes(16).toString('hex');
    const { user, token } = await addUser(username, { salt, hash: await hashPassword(password, salt) });
    return profile(user, token);
  }

  // Every try counts before the password is looked at, so a burst of guesses can't slip past the lockout.
  async function checkPassword(id, user, password, wrong) {
    if (!user.hash) throw wrong; // signs in with Google or Apple only
    await change(id, (u) => {
      if (u.lockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Wait a few minutes.');
      u.fails++;
      if (u.fails >= MAX_FAILS) { u.fails = 0; u.lockedUntil = Date.now() + LOCK_MS; }
    });
    const given = Buffer.from(await hashPassword(password, user.salt), 'hex');
    if (!timingSafeEqual(given, Buffer.from(user.hash, 'hex'))) throw wrong;
  }

  async function login({ username, password }) {
    checkLogin(username, password);
    const id = username.toLowerCase();
    const found = await store.read(userPath(id));
    const wrong = new Refusal(401, 'Wrong name or password.');
    if (!found) throw wrong;
    await checkPassword(id, found.data, password, wrong);
    return startSession(id, (u) => { u.fails = 0; u.lockedUntil = 0; });
  }

  function checkEmail(email) {
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (address.length > 254 || !EMAIL.test(address)) throw new Refusal(400, 'That email address looks wrong.');
    return address;
  }

  // Continue with email: a six-digit code goes to the address, and typing it in proves the address is yours.
  // The answer is the same whether an account exists or not.
  // Counts one more use in a file of times, or refuses when the limit is reached.
  async function count(path, limit, window, refusal) {
    for (let i = 0; i < 6; i++) {
      const now = Date.now();
      const old = await store.read(path);
      const times = (old?.data.times ?? []).filter((t) => now - t < window);
      if (times.length >= limit) throw refusal;
      const file = { times: [...times, now] };
      if (old ? await store.update(path, file, old.etag) : await store.create(path, file)) return;
    }
    throw new Refusal(503, 'The server is busy. Try again.');
  }

  async function emailCode({ email }, _, ip) {
    const address = checkEmail(email);
    if (!mail.ready) throw new Refusal(503, "Email sign-in isn't ready yet.");
    const path = codePath(address);
    const now = Date.now();
    const old = await store.read(path);
    const sent = (old?.data.sent ?? []).filter((t) => now - t < DAY);
    const waiting = new Refusal(429, 'A code is on its way. Wait a moment before asking again.');
    const tooMany = new Refusal(429, 'Too many codes. Try again later.');
    if (sent.length && now - sent[sent.length - 1] < RESEND_MS) throw waiting;
    if (sent.filter((t) => now - t < HOUR).length >= SENDS_PER_HOUR || sent.length >= SENDS_PER_DAY) throw tooMany;
    if (ip) await count(`limits/ip-${sha(String(ip))}.json`, IP_PER_HOUR, HOUR, tooMany);
    const code = String(randomInt(0, 1e6)).padStart(6, '0');
    const checks = (old?.data.checks ?? []).filter((t) => now - t < DAY);
    const file = { hash: sha(`${address}:${code}`), at: now, tries: 0, sent: [...sent, now], checks };
    if (!(old ? await store.update(path, file, old.etag) : await store.create(path, file))) throw waiting;
    try {
      await mail.send(address, code);
    } catch (e) {
      console.error('mail', e.message);
      throw new Refusal(502, "Couldn't send the email. Try again in a minute.");
    }
    return { sent: true };
  }

  // Every try counts before the code is looked at, so a burst of guesses can't slip past the limit.
  async function emailProof(email, pin) {
    const address = checkEmail(email);
    const path = codePath(address);
    const wrong = new Refusal(403, 'That code is wrong or too old.');
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) throw wrong;
    for (let i = 0; i < 6; i++) {
      const found = await store.read(path);
      const f = found?.data;
      const now = Date.now();
      const checks = (f?.checks ?? []).filter((t) => now - t < DAY);
      if (checks.length >= CHECKS_PER_DAY) throw new Refusal(429, 'Too many tries. Try again tomorrow.');
      if (!f?.hash || now - f.at > CODE_MS || f.tries >= CODE_TRIES) throw wrong;
      if (!await store.update(path, { ...f, tries: f.tries + 1, checks: [...checks, now] }, found.etag)) continue;
      if (!timingSafeEqual(Buffer.from(sha(`${address}:${pin}`)), Buffer.from(f.hash))) throw wrong;
      return { sub: address, client: 'email' };
    }
    throw new Refusal(503, 'The server is busy. Try again.');
  }

  // A code that did its job stops working. The send times stay, for the limits.
  async function spendCode(address) {
    const found = await store.read(codePath(address));
    if (found) await store.update(codePath(address), { sent: found.data.sent ?? [], checks: found.data.checks ?? [] }, found.etag).catch(() => {});
  }

  // Continue with Google, Apple or email. Three outcomes: signs in the player it belongs to, connects it to the
  // player who is already signed in, or (nobody yet) asks for a name and then makes the account.
  async function enter(body, token) {
    const email = body?.provider === 'email';
    if (email && !token && body.username !== undefined) checkName(body.username); // before it costs a try
    const who = email ? await emailProof(body.email, body.pin) : await identity.verify(body?.provider, body?.idToken);
    if (!who) throw new Refusal(403, "That sign-in didn't work. Try again.");
    const got = await join(body, token, who);
    if (email && !got.needsName) await spendCode(who.sub);
    return got;
  }

  async function join({ provider, code, redirect, username }, token, who) {
    const path = linkPath(provider, who.sub);
    const me = token ? await signedIn(token) : null;
    const link = await store.read(path);
    const owner = link && await store.read(userPath(link.data.id));
    const holds = (user) => user?.links?.[provider]?.path === path;
    if (holds(owner?.data)) {
      if (me && me.id !== link.data.id) throw new Refusal(409, `That is already connected to ${owner.data.name}.`);
      // An Apple account saved before the Apple key was set up gets its token now, so deleting it can end the sign-in.
      if (provider === 'apple' && code && !owner.data.links.apple.apple) {
        const saved = await identity.keep(code, who.client, redirect);
        if (saved) await change(link.data.id, (u) => { if (u.links?.apple?.path === path) u.links.apple.apple = saved; }).catch(() => {});
      }
      return me ? profile(me.user) : startSession(link.data.id);
    }
    if (!me && username === undefined) return { needsName: true };
    if (!me) checkName(username);
    const id = me ? me.id : username.toLowerCase();
    const mine = me ? me.user : (await store.read(userPath(id)))?.data;
    // A link that is already there is left over from a deleted account, so it is taken over. Losing the race is
    // fine if the same sign-in was simply sent twice and the other request made the link.
    const connect = async () => (link ? await store.update(path, { id }, link.etag) : await store.create(path, { id }))
      || (await store.read(path))?.data.id === id;
    // The account names this very sign-in, but its link never got saved: finish that instead of refusing.
    if (holds(mine)) {
      if (!await connect()) throw new Refusal(409, 'Please try again.');
      return me ? profile(mine) : startSession(id);
    }
    if (!me && mine) throw new Refusal(409, 'That name is taken.');
    const taken = new Refusal(409, 'Your account already has one connected.');
    if (mine?.links?.[provider]) throw taken;

    // Apple's code works once, so it is only spent when nothing else can go wrong with the name.
    const saved = provider === 'apple' ? await identity.keep(code, who.client, redirect) : null;
    const entry = { path, ...(saved && { apple: saved }) };
    // The account comes first and the link second: a link nobody claims counts as left over.
    const added = me ? null : await addUser(username, { links: { [provider]: entry } });
    const user = added ? added.user : await change(id, (u) => {
      if (u.links?.[provider]) throw taken;
      u.links = { ...u.links, [provider]: entry };
    });
    const undo = () => (added ? store.remove(userPath(id)) : change(id, (u) => { if (u.links?.[provider]?.path === path) delete u.links[provider]; }));
    let failed = new Refusal(409, 'Please try again.');
    const linked = await connect().catch((e) => { failed = e; return false; });
    if (!linked) {
      if ((await store.read(path))?.data.id !== id) await undo();
      throw failed;
    }
    return profile(user, added?.token);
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
      // Its own count of wrong tries: strangers guessing at the login can't block a signed-in player from deleting.
      await change(id, (u) => {
        if (u.deleteLockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Wait a few minutes.');
        u.deleteFails = (u.deleteFails ?? 0) + 1;
        if (u.deleteFails >= MAX_FAILS) { u.deleteFails = 0; u.deleteLockedUntil = Date.now() + LOCK_MS; }
      });
      const given = Buffer.from(await hashPassword(password, user.salt), 'hex');
      if (!timingSafeEqual(given, Buffer.from(user.hash, 'hex'))) throw new Refusal(403, 'Wrong password.'); // not 401, which signs the phone out
    } else if (String(name).trim().toLowerCase() !== id) {
      throw new Refusal(403, `Type ${user.name} to delete your account.`);
    }
    const links = Object.values(user.links ?? {});
    await store.remove(userPath(id));
    await Promise.all(links.map(async (l) => {
      if ((await store.read(l.path))?.data.id === id) await store.remove(l.path);
      if (l.path.startsWith('links/email/')) await store.remove(l.path.replace('links/email/', 'codes/')); // same scramble
      if (l.apple) await identity.revoke(l.apple).catch((e) => console.error('apple revoke', e.message));
    }));
    return { deleted: true };
  }

  // Three watched ads fill an empty purse. The count is kept here, so closing the app keeps the progress.
  // Each watched ad has its own number, so a report that is sent again counts once.
  async function ad({ id: watched }, token) {
    const { id } = await signedIn(token);
    return profile(await change(id, (u) => {
      if (typeof watched === 'string' && watched && u.adId === watched) return false;
      if (u.balance >= MIN_BET) throw new Refusal(409, 'You still have coins to play with.');
      if (Date.now() - (u.adAt ?? 0) < AD_GAP_MS) throw new Refusal(429, 'That was too fast. Try again.');
      u.adAt = Date.now();
      u.adId = typeof watched === 'string' ? watched.slice(0, 40) : '';
      u.ads = (u.ads ?? 0) + 1;
      if (u.ads >= ADS_FOR_REFILL) { u.ads = 0; u.balance = START_BALANCE; }
      return true;
    }));
  }

  const stakePath = (game, id) => `stakes/${game}/${betTag(game, id)}.json`;

  // Bets from before this version are filed under the name.
  const betOf = async (game, id) => (await store.read(stakePath(game, id)) ?? await store.read(`stakes/${game}/${id}.json`))?.data;

  // Each phone agrees to its own bet, so nobody can be charged for a game they never played.
  async function stake({ game, bet }, token) {
    const { id, user } = await signedIn(token);
    checkBet(game, bet);
    if (user.balance < bet) throw new Refusal(409, 'Not enough coins for this bet.');
    await store.create(stakePath(game, id), { bet, ...(user.key && { key: user.key }) });
    return profile(user);
  }

  // Pays a finished game. Safe to repeat: each account remembers the games it was settled for. A player who
  // deleted their account mid-game just isn't charged (nor is anyone who took the name since).
  // Accounts only remember their latest games, so an old one is never paid again, whatever state it is in.
  async function payOut(game, file, bets) {
    if (Date.now() - file.at > PAYOUT_MS) return;
    const due = bets.filter(({ tag }) => file.deltas[tag]);
    await Promise.all(due.map(({ id, tag, stake: bet }) => change(id, (u) => {
      if (u.key !== bet?.key || u.settled?.includes(game)) return false;
      u.balance = Math.max(0, u.balance + file.deltas[tag]);
      u.settled = [...(u.settled ?? []), game].slice(-KEEP_SETTLED);
      return true;
    }).catch((e) => { if (e.status !== 404) throw e; })));
    if (due.length < Object.values(file.deltas).filter(Boolean).length) return;
    const now = await store.read(gamePath(game));
    if (now?.data.open) await store.update(gamePath(game), { bet: file.bet, deltas: file.deltas }, now.etag);
  }

  const gamePath = (game) => `games/${game}.json`;

  // Every phone reports the end of the game. The first report decides and the rest get the same answer.
  // A game stays open until everyone is paid, so a later report finishes what an interrupted one began.
  async function settle({ game, bet, players, winners }, token) {
    const { id } = await signedIn(token);
    checkBet(game, bet);
    if (!Array.isArray(players) || !Array.isArray(winners) || players.length > 4) throw new Refusal(400, 'Unknown game.');
    if (!winners.length) throw new Refusal(400, 'A game always has a winner.'); // so nobody can cancel a game they lost
    const ids = [...new Set(players.filter((p) => typeof p === 'string' && NAME.test(p)))];
    const loadBets = () => Promise.all(ids.map(async (p) => ({ id: p, tag: betTag(game, p), stake: await betOf(game, p) })));
    const answer = (file) => ({ delta: file.deltas[betTag(game, id)] ?? file.deltas[id] ?? 0 }); // by name in older games

    const done = await store.read(gamePath(game));
    if (done) {
      if (done.data.open) await payOut(game, done.data, await loadBets());
      return answer(done.data);
    }

    const betting = (await loadBets()).filter((b) => b.stake?.bet === bet);
    if (!betting.some((b) => b.id === id)) throw new Refusal(403, 'You have no bet in this game.');
    const paid = betting.filter((b) => winners.includes(b.id));
    const deltas = {};
    if (betting.length > 1 && paid.length) {
      const share = Math.floor((bet * betting.length) / paid.length);
      for (const b of betting) deltas[b.tag] = (paid.includes(b) ? share : 0) - bet;
    }
    const file = { bet, deltas, open: true, at: Date.now() };
    const first = await store.create(gamePath(game), file) ? file : (await store.read(gamePath(game))).data;
    if (first.open) await payOut(game, first, betting);
    return answer(first);
  }

  const actions = {
    register: (body, _, ip) => register(body, ip),
    emailCode,
    login: (body) => login(body),
    me: async (_, token) => profile((await signedIn(token)).user),
    enter,
    delete: remove,
    ad,
    stake,
    settle,
  };

  // ip is only used to limit how many emails one phone or computer can ask for.
  return async function handle(body, token, ip) {
    const run = actions[body?.action];
    if (!run) return { status: 400, json: { error: 'Unknown request.' } };
    try {
      return { status: 200, json: await run(body, token, ip) };
    } catch (e) {
      if (e instanceof Refusal) return { status: e.status, json: { error: e.message } };
      console.error(e);
      return { status: 500, json: { error: 'Something went wrong. Try again.' } };
    }
  };
}
