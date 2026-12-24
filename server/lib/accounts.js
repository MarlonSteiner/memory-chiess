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
const ACCOUNT_FAILS = 40; // wrong passwords from everywhere within an hour, then the account rests for LOCK_MS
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
const SESSION_MS = 180 * DAY; // a sign-in lasts this long, then the phone asks again
const FAILS_PER_PLACE = 8; // wrong passwords for one account from one place, per LOCK_MS
const FAILS_PER_PLACE_HOUR = 60; // wrong passwords from one place across all accounts, per hour (schools and phone networks share one)
const NEW_PASSWORD = 8; // the shortest new password
const ROOM_MS = DAY; // a room code works this long
const ROOMS_PER_HOUR = 30; // new rooms per account
const MISSES_PER_HOUR = 20; // wrong room codes per account (and 3x that per place), so codes can't be guessed
const KEYS_KEPT = 4; // signing keys kept per player and room
const ROOM_MEMBERS = 12; // different accounts that can open one room over its life
const ROOM_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // the same as the game's; no 0/O or 1/I/L
const ROOM = /^[A-HJKMNP-Z2-9]{5}$/;
const STAKE_MS = HOUR; // coins bet on a game that never ends are free again after this
const ALONE_MS = 60 * 1000; // a result nobody else reports counts after this (the others left)
const STAKE_WINDOW = 2 * 60 * 1000; // bets are placed when the game starts, not once someone knows how it goes
// A game still open this long after it started is called off. With PAYOUT_MS it stays inside the hour bets are
// held (STAKE_MS), so a payout never meets a bet whose coins were already freed.
const DECIDE_MS = 40 * 60 * 1000;
const MAILS_PER_HOUR = 300; // code emails from the whole game, so the sender can't be used to spam
// Refused as new passwords: the ones people guess first.
const COMMON = new Set(('12345678 123456789 1234567890 password password1 password123 qwertyui qwerty123 11111111 00000000 '
  + '12341234 87654321 iloveyou abcd1234 abc12345 1q2w3e4r 1qaz2wsx sunshine princess football baseball letmein1 welcome1 '
  + 'monkey123 dragon123 trustno1 passw0rd superman starwars whatever computer michelle jennifer charlie1 aa123456 '
  + 'qwertyuiop asdfghjkl zxcvbnm1 memorychiess memochie1 memochie123 chiess123 memory123 asdf1234 qazwsxedc 123123123 112233445 '
  + 'hello123 freedom1 shadow12 master12 killer12 pokemon1 internet 1234qwer q1w2e3r4 qweasdzxc').split(' '));

const hashPassword = async (password, salt) => (await promisify(scrypt)(password, salt, 32)).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
// IPv6 hands every home a whole block, so the block counts as one place: a /64, or a /48 where the limit is
// cheap to abuse from many /64s (sign-in emails).
const place = (ip, blocks = 4) => {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return '';
  const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  const [head, tail] = s.split('::').map((p) => (p ? p.split(':') : []));
  const parts = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return parts.slice(0, blocks).map((p) => p.replace(/^0+(?=.)/, '')).join(':');
};
// The same inbox under another spelling (dots and +tags in Gmail, +tags anywhere) counts as one address.
const inbox = (address) => {
  const [local, domain] = address.split('@');
  const bare = local.split('+')[0];
  return ['gmail.com', 'googlemail.com'].includes(domain) ? `${bare.replace(/\./g, '')}@gmail.com` : `${bare}@${domain}`;
};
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

  // Older accounts may have a six-character password, so signing in still takes one.
  function checkLogin(username, password) {
    checkName(username);
    if (typeof password !== 'string' || password.length < 6 || password.length > 72) {
      throw new Refusal(400, 'Wrong name or password.');
    }
  }

  function checkNewPassword(username, password) {
    checkName(username);
    if (typeof password !== 'string' || password.length < NEW_PASSWORD || password.length > 72) {
      throw new Refusal(400, `Passwords have at least ${NEW_PASSWORD} characters.`);
    }
    const p = password.toLowerCase();
    if (COMMON.has(p) || p.includes(username.toLowerCase()) || /^(.)\1+$/.test(p)) {
      throw new Refusal(400, 'That password is too easy to guess. Try another.');
    }
  }

  // Sessions are kept as { h: scramble of the secret, at }. Older ones are a bare scramble and count from now.
  const live = (sessions, now = Date.now()) => (sessions ?? [])
    .map((s) => (typeof s === 'string' ? { h: s, at: now } : s))
    .filter((s) => s?.h && now - s.at < SESSION_MS);

  function newSession(user, id) {
    const secret = randomBytes(24).toString('hex');
    user.sessions = [...live(user.sessions), { h: sha(secret), at: Date.now() }].slice(-MAX_SESSIONS);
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
    checkNewPassword(username, password);
    // One place can only make so many accounts, so a script can't fill the store.
    if (place(ip)) await count(`limits/reg-${sha(place(ip))}.json`, NEW_ACCOUNTS_PER_HOUR, HOUR, new Refusal(429, 'Too many new accounts from here. Try again later.'));
    const salt = randomBytes(16).toString('hex');
    const { user, token } = await addUser(username, { salt, hash: await hashPassword(password, salt) });
    return profile(user, token);
  }

  // Wrong guesses are counted per account and place, and per place, so a stranger guessing at a name only
  // locks themselves out. Plenty of guesses from many places lock the account itself for a while.
  async function checkPassword(id, user, password, wrong, ip) {
    const busy = new Refusal(429, 'Too many tries. Wait a few minutes.');
    const here = place(ip);
    const mine = here && `limits/fail-${sha(`${id}|${here}`)}.json`;
    const all = here && `limits/fails-${sha(here)}.json`;
    if (user.lockedUntil > Date.now()) throw busy;
    // Every try counts before the password is looked at, so a burst of guesses at once can't slip past the
    // limit. A right password takes its try back.
    const held = here ? [[mine, await count(mine, FAILS_PER_PLACE, LOCK_MS, busy)], [all, await count(all, FAILS_PER_PLACE_HOUR, HOUR, busy)]] : [];
    const given = Buffer.from(await hashPassword(password, user.salt ?? 'none'), 'hex');
    if (user.hash && timingSafeEqual(given, Buffer.from(user.hash, 'hex'))) {
      await Promise.all(held.map(([path, t]) => uncount(path, t))).catch(() => {});
      return;
    }
    if (user.hash) {
      await change(id, (u) => {
        if (Date.now() - (u.failAt ?? 0) > HOUR) u.fails = 0;
        u.fails = (u.fails ?? 0) + 1;
        u.failAt = Date.now();
        if (u.fails >= ACCOUNT_FAILS) {
          u.fails = 0;
          u.lockedUntil = Date.now() + LOCK_MS;
          console.log(JSON.stringify({ event: 'locked', id }));
        }
      }).catch(() => {});
    }
    throw wrong;
  }

  // Unknown names take as long as known ones, so the answer time doesn't tell which names exist.
  const nobody = { salt: 'nobody', fails: 0, lockedUntil: 0 };

  async function login({ username, password }, ip) {
    checkLogin(username, password);
    const id = username.toLowerCase();
    const found = await store.read(userPath(id));
    const wrong = new Refusal(401, 'Wrong name or password.');
    await checkPassword(id, found?.data ?? nobody, password, wrong, ip);
    if (!found) throw wrong;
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
      if (old ? await store.update(path, file, old.etag) : await store.create(path, file)) return now;
    }
    throw new Refusal(503, 'The server is busy. Try again.');
  }

  // Takes back one use that count() made at time t.
  async function uncount(path, t) {
    for (let i = 0; i < 6; i++) {
      const old = await store.read(path);
      const times = old?.data.times ?? [];
      const at = times.indexOf(t);
      if (at < 0) return;
      if (await store.update(path, { times: times.filter((_, k) => k !== at) }, old.etag)) return;
    }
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
    const all = await count('limits/mail-all.json', MAILS_PER_HOUR, HOUR, new Refusal(503, 'Email sign-in is busy right now. Try again later.'));
    try {
      if (place(ip, 3)) await count(`limits/ip-${sha(place(ip, 3))}.json`, IP_PER_HOUR, HOUR, tooMany);
      // Other spellings of the same inbox share the limits, and the whole game has a cap too.
      const same = sha(inbox(address));
      await count(`limits/inbox-h-${same}.json`, SENDS_PER_HOUR, HOUR, tooMany);
      await count(`limits/inbox-d-${same}.json`, SENDS_PER_DAY, DAY, tooMany);
    } catch (e) {
      // A request refused here sends nothing, so it takes back its share of the game's cap: one place can't use it up.
      await uncount('limits/mail-all.json', all).catch(() => {});
      throw e;
    }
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
    if (!found || !live(found.data.sessions).some((s) => s.h === sha(secret))) throw new Refusal(401, 'Please sign in again.');
    return { id, user: found.data };
  }

  function checkBet(game, bet) {
    if (typeof game !== 'string' || !GAME.test(game)) throw new Refusal(400, 'Unknown game.');
    if (!Number.isInteger(bet) || bet < MIN_BET || bet > 1e9 || bet % BET_STEP) throw new Refusal(400, 'That bet is not allowed.');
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
  const gamePath = (game) => `games/${game}.json`;
  const roomPath = (code) => `rooms/${code}.json`;

  // Bets from before this version are filed under the name.
  const betOf = async (game, id) => (await store.read(stakePath(game, id)) ?? await store.read(`stakes/${game}/${id}.json`))?.data;

  // Coins already bet on games that haven't been paid yet. They can't back a second game at the same time.
  const pledged = (u, now = Date.now()) => Object.fromEntries(Object.entries(u.pledges ?? {}).filter(([, p]) => now - p.at < STAKE_MS));
  const free = (u, except) => u.balance - Object.entries(pledged(u)).reduce((sum, [g, p]) => sum + (g === except ? 0 : p.bet), 0);

  // Rooms. The code is short so it can be read out at the table, so it isn't the secret: the server hands the
  // long secret that encrypts the room only to signed-in players who know the code, and wrong codes are limited.
  async function room(body, token, ip) {
    const { id } = await signedIn(token);
    const op = body?.op;
    // Each phone signs its room messages. The server vouches for which signing key belongs to which player,
    // so nobody in a room can send a message in someone else's name.
    const key = typeof body?.key === 'string' && /^[A-Za-z0-9_-]{80,100}$/.test(body.key) ? body.key : null;
    if ((op === 'open' || op === 'join') && !key) throw new Refusal(400, 'Please update the game.');
    if (op === 'open') {
      await count(`limits/rooms-${sha(id)}.json`, ROOMS_PER_HOUR, HOUR, new Refusal(429, 'Too many new rooms. Try again later.'));
      for (let i = 0; i < 6; i++) {
        const code = Array.from({ length: 5 }, () => ROOM_LETTERS[randomInt(ROOM_LETTERS.length)]).join('');
        const file = { secret: randomBytes(32).toString('base64url'), members: [id], keys: { [id]: [key] }, at: Date.now() };
        const old = await store.read(roomPath(code));
        if (old && Date.now() - old.data.at < ROOM_MS) continue;
        if (old ? await store.update(roomPath(code), file, old.etag) : await store.create(roomPath(code), file)) return { code, secret: file.secret };
      }
      throw new Refusal(503, 'The server is busy. Try again.');
    }
    const code = typeof body?.code === 'string' ? body.code.toUpperCase() : '';
    if (!ROOM.test(code)) throw new Refusal(400, 'Room codes have 5 characters.');
    const missing = new Refusal(404, "We couldn't find that room. Check the code.");
    if (op === 'join') {
      const tooMany = new Refusal(429, 'Too many wrong codes. Try again later.');
      const here = place(ip);
      // Every look counts before the room is looked up, so a burst of guesses at once can't slip past the
      // limit. A right code takes its look back.
      const limits = [[`limits/miss-${sha(id)}.json`, MISSES_PER_HOUR], ...(here ? [[`limits/miss-ip-${sha(here)}.json`, MISSES_PER_HOUR * 3]] : [])];
      const held = [];
      for (const [path, limit] of limits) held.push([path, await count(path, limit, HOUR, tooMany)]);
      const right = async (answer) => { await Promise.all(held.map(([path, t]) => uncount(path, t))).catch(() => {}); return answer; };
      for (let i = 0; i < 6; i++) {
        const found = await store.read(roomPath(code));
        if (!found || Date.now() - found.data.at > ROOM_MS) throw missing;
        const f = found.data;
        const member = f.members.includes(id);
        if (!member && f.members.length >= ROOM_MEMBERS) throw await right(new Refusal(409, 'That room is full.'));
        // A player's last few keys stay valid: the room's saved state may be signed by a visit before this one.
        const had = Object.hasOwn(f.keys ?? {}, id) ? [].concat(f.keys[id]) : [];
        if (member && had.includes(key)) return right({ secret: f.secret });
        const next = { ...f, members: member ? f.members : [...f.members, id], keys: { ...f.keys, [id]: [...had, key].slice(-KEYS_KEPT) } };
        if (await store.update(roomPath(code), next, found.etag)) return right({ secret: f.secret });
      }
      throw new Refusal(503, 'The server is busy. Try again.');
    }
    if (op === 'keys') {
      const found = await store.read(roomPath(code));
      if (!found || Date.now() - found.data.at > ROOM_MS || !found.data.members.includes(id)) throw missing;
      return { keys: found.data.keys ?? {} };
    }
    if (op === 'start') {
      // Writes down who plays a game and for how much, so only they can bet on it, and only that much.
      const { game, bet, players } = body;
      checkBet(game, bet);
      const found = await store.read(roomPath(code));
      if (!found || Date.now() - found.data.at > ROOM_MS || !found.data.members.includes(id)) throw missing;
      const list = Array.isArray(players) ? players : [];
      const ids = [...new Set(list)];
      if (ids.length !== list.length || ids.length < 2 || ids.length > 4 || !ids.every((p) => typeof p === 'string' && found.data.members.includes(p)) || !ids.includes(id)) {
        throw new Refusal(400, 'Unknown game.');
      }
      const plan = { room: code, bet, players: ids, at: Date.now(), reports: {} };
      if (await store.create(gamePath(game), plan)) return { started: true };
      const had = (await store.read(gamePath(game)))?.data;
      if (had?.room === code && had.bet === bet && JSON.stringify(had.players) === JSON.stringify(ids)) return { started: true };
      throw new Refusal(409, 'Unknown game.');
    }
    throw new Refusal(400, 'Unknown request.');
  }

  // Each phone agrees to its own bet, so nobody can be charged for a game they never played. Only the players
  // the game was started with can bet, only the bet it was started with, and only with coins not already bet.
  async function stake({ game, bet }, token) {
    const { id } = await signedIn(token);
    checkBet(game, bet);
    const plan = (await store.read(gamePath(game)))?.data;
    const unknown = new Refusal(409, 'Unknown game.');
    if (!plan?.players?.includes(id) || plan.bet !== bet || plan.deltas) throw unknown;
    if (Date.now() - plan.at > STAKE_WINDOW || Object.keys(plan.reports ?? {}).length) throw new Refusal(409, 'Bets are placed when the game starts.');
    const user = await change(id, (u) => {
      if (u.settled?.includes(game)) throw unknown; // a game id that was used before never takes a bet again
      if (Object.hasOwn(pledged(u), game)) return false;
      if (free(u, game) < bet) throw new Refusal(409, 'Not enough coins for this bet.');
      u.pledges = { ...pledged(u), [game]: { bet, at: Date.now() } };
      return true;
    });
    // The bet is only filed while the coins are held for it.
    if (Object.hasOwn(pledged(user), game)) await store.create(stakePath(game, id), { bet, ...(user.key && { key: user.key }) });
    return profile(user);
  }

  // Pays a decided game. Safe to repeat: each account remembers the games it was settled for. A player who
  // deleted their account mid-game just isn't charged (nor is anyone who took the name since).
  // Accounts only remember their latest games, so an old one is never paid again, whatever state it is in.
  // Losers are charged before winners are paid, so a payout cut off halfway never makes coins. Only an account
  // that still holds coins for this game is paid or charged, so a payout can't happen twice.
  async function payOut(game, file, bets) {
    if (Date.now() - file.decided > PAYOUT_MS) return;
    const losers = bets.filter((b) => (file.deltas[b.tag] ?? 0) < 0);
    const others = bets.filter((b) => !losers.includes(b));
    for (const group of [losers, others]) await Promise.all(group.map(({ id, tag, stake: bet }) => change(id, (u) => {
      if (u.key !== bet?.key || u.settled?.includes(game) || !Object.hasOwn(u.pledges ?? {}, game)) return false;
      u.balance = Math.max(0, u.balance + (file.deltas[tag] ?? 0));
      u.settled = [...(u.settled ?? []), game].slice(-KEEP_SETTLED);
      const rest = pledged(u);
      delete rest[game];
      u.pledges = rest;
      return true;
    }).catch((e) => { if (e.status !== 404) throw e; })));
    const now = await store.read(gamePath(game));
    if (now?.data.open) await store.update(gamePath(game), { ...now.data, open: false }, now.etag);
  }

  // Every phone reports the result when the game ends: who won, or (a player who leaves) that they lost.
  // The game is paid only when every player with a bet has reported and they all agree. Reports that disagree
  // call it off, and nobody pays. When someone never reports, the game waits a minute after the first report and
  // is then paid only if every silent player is among the winners, so staying silent can't cost anyone else;
  // otherwise it is called off. Phones that get { pending: true } ask again.
  async function settle({ game, winners, forfeit }, token) {
    const { id } = await signedIn(token);
    if (typeof game !== 'string' || !GAME.test(game)) throw new Refusal(400, 'Unknown game.');
    for (let i = 0; i < 6; i++) {
      const found = await store.read(gamePath(game));
      const plan = found?.data;
      if (!plan?.players?.includes(id)) throw new Refusal(409, 'Unknown game.');
      const bets = await Promise.all(plan.players.map(async (p) => ({ id: p, tag: betTag(game, p), stake: await betOf(game, p) })));
      const betting = bets.filter((b) => b.stake?.bet === plan.bet);
      const mine = betTag(game, id);
      const answer = (f) => ({ delta: f.deltas[mine] ?? 0 });
      if (plan.deltas) {
        if (plan.open) await payOut(game, plan, betting);
        return answer(plan);
      }
      if (!betting.some((b) => b.id === id)) throw new Refusal(403, 'You have no bet in this game.');
      let report;
      if (forfeit === true) report = { forfeit: true };
      else {
        const said = Array.isArray(winners) ? [...new Set(winners)].filter((w) => plan.players.includes(w)).sort() : [];
        if (!said.length || said.length !== winners.length) throw new Refusal(400, 'A game always has a winner.');
        report = { winners: said };
      }
      // A phone's first report stands; sending it again changes nothing.
      const reports = plan.reports[mine] ? plan.reports : { ...plan.reports, [mine]: { ...report, at: Date.now() } };
      const of = (b) => reports[b.tag];
      const named = betting.filter((b) => of(b)?.winners);
      const result = named[0] && of(named[0]).winners;
      const agree = named.every((b) => of(b).winners.join() === result.join())
        && betting.every((b) => !of(b)?.forfeit || !result?.includes(b.id));
      const silent = betting.filter((b) => !of(b));
      const waited = Date.now() - Math.min(...Object.values(reports).map((r) => r.at)) >= ALONE_MS;
      let won = null; // the winners to pay, [] to call it off, null to wait
      if (betting.length < 2 || !agree || Date.now() - plan.at > DECIDE_MS) won = [];
      else if (!result) won = silent.length === 1 && waited ? [silent[0].id] : silent.length ? null : [];
      else if (!silent.length) won = result;
      else if (waited) won = silent.every((b) => result.includes(b.id)) ? result : [];
      if (!agree) console.log(JSON.stringify({ event: 'settle-conflict', game }));
      const next = { ...plan, reports };
      if (won) {
        const paid = betting.filter((b) => won.includes(b.id));
        const deltas = {};
        if (paid.length) {
          const share = Math.floor((plan.bet * betting.length) / paid.length);
          for (const b of betting) deltas[b.tag] = (paid.includes(b) ? share : 0) - plan.bet;
        }
        Object.assign(next, { deltas, open: true, decided: Date.now() });
      }
      if (!await store.update(gamePath(game), next, found.etag)) continue;
      if (!next.deltas) return { pending: true };
      await payOut(game, next, betting);
      return answer(next);
    }
    throw new Refusal(503, 'The server is busy. Try again.');
  }

  // Signing out ends this phone's sign-in on the server too, so a copied token stops working.
  async function signout(_, token) {
    const { id } = await signedIn(token);
    const h = sha(String(token).split('.')[1]);
    await change(id, (u) => { u.sessions = live(u.sessions).filter((s) => s.h !== h); });
    return { signedOut: true };
  }

  const actions = {
    register: (body, _, ip) => register(body, ip),
    emailCode,
    login: (body, _, ip) => login(body, ip),
    me: async (_, token) => profile((await signedIn(token)).user),
    enter,
    delete: remove,
    ad,
    stake,
    settle,
    room,
    signout,
  };

  // ip is only used to limit how many emails one phone or computer can ask for.
  return async function handle(body, token, ip) {
    const run = Object.hasOwn(actions, body?.action) ? actions[body.action] : null;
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
