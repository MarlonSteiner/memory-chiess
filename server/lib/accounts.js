// Accounts and bets. The store is passed in, so the same rules run on Vercel and in local tests.
import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const START_BALANCE = 100000;
const MIN_BET = 1000;
const BET_STEP = 500;
const MAX_SESSIONS = 5;
const ADS_FOR_REFILL = 3;
const AD_GAP_MS = 5000; // no rewarded ad is shorter, so a faster report isn't a watched ad
const MAX_FAILS = 8;
const ACCOUNT_FAILS = 40; // wrong passwords from everywhere within an hour, then the whole account rests (LOCKS)
const KEEP_SETTLED = 30; // finished games remembered per player, so none is paid twice
const PAYOUT_MS = 15 * 60 * 1000; // an interrupted payout can be finished this long; must be shorter than 30 games take
const LOCK_MS = 10 * 60 * 1000;
// Each lock of the whole account within a day lasts longer than the one before. The count of wrong passwords
// isn't wiped when a lock starts, so the next wrong one after a lock starts the next, longer lock.
const LOCKS = [LOCK_MS, 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const NAME = /^[A-Za-z0-9_-]{3,10}$/;
const GAME = /^[a-z0-9]{8,32}$/;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z0-9-]{2,}$/; // a bare address, nothing around it
const CODE_MS = 10 * 60 * 1000; // a code works this long
const RESEND_MS = 30 * 1000;
const SENDS_PER_HOUR = 5; // per inbox, so nobody can flood someone's inbox
const SENDS_PER_DAY = 10;
// Wrong codes. Six digits can't be guessed in 50 tries a day: the odds are 1 in 20'000 per address and day.
const GUESSES_HERE = 10; // per address from one place, a day: a stranger guessing locks out only themselves
const GUESSES_PLACE = 30; // per place across all addresses, an hour (IPv6 by /48)
const GUESSES_ADDRESS = 50; // per address from everywhere, a day: the backstop against guesses from many places
const NEW_ACCOUNTS_PER_HOUR = 10; // per phone or computer; a family at one table still fits
const IP_PER_HOUR = 10; // code emails per place, so one script can't mail lots of strangers
const IP_PER_DAY = 20;
const MAIL_FAILS = 10; // failed sends per place and hour; they cost nothing else, so this is what bounds them
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SESSION_MS = 180 * DAY; // a sign-in lasts this long, then the phone asks again
// An account nobody signed in to or played with for this long is removed by the daily cleanup (see cleanup.js),
// as the privacy page says: "two years after your last sign-in or game".
export const IDLE_MS = 730 * DAY;
const FAILS_PER_PLACE = 8; // wrong passwords for one account from one place, per LOCK_MS
const FAILS_PER_PLACE_HOUR = 60; // wrong passwords from one place across all accounts, per hour (schools and phone networks share one)
const NEW_PASSWORD = 8; // the shortest new password
const ROOM_MS = DAY; // a room code works this long
const ROOMS_PER_HOUR = 30; // new rooms per account
const STARTS_PER_HOUR = 60; // new games per account, so nobody can fill the database with them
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
// Code emails from the whole game, so the sender can't be used to spam. Resend's free plan sends 100 a day and
// 3'000 a month, so these stay below it. MAILS_PER_HOUR and MAILS_PER_DAY on the Vercel project raise them on a paid plan.
const MAILS_PER_HOUR = 30;
const MAILS_PER_DAY = 80;
const KEY_LENGTH = 32; // the shortest FINGERPRINT_KEY taken
// Refused as new passwords: the ones people guess first.
const COMMON = new Set(('12345678 123456789 1234567890 password password1 password123 qwertyui qwerty123 11111111 00000000 '
  + '12341234 87654321 iloveyou abcd1234 abc12345 1q2w3e4r 1qaz2wsx sunshine princess football baseball letmein1 welcome1 '
  + 'monkey123 dragon123 trustno1 passw0rd superman starwars whatever computer michelle jennifer charlie1 aa123456 '
  + 'qwertyuiop asdfghjkl zxcvbnm1 memorychiess memochie1 memochie123 chiess123 memory123 asdf1234 qazwsxedc 123123123 112233445 '
  + 'hello123 freedom1 shadow12 master12 killer12 pokemon1 internet 1234qwer q1w2e3r4 qweasdzxc').split(' '));

// Passwords are scrambled with scrypt. Each account keeps the cost its scramble was made with (kdf); one
// without it was made with Node's default (OLD_COST). COST takes about 0.4 s and 128 MB on a laptop, so guessing
// from a stolen copy of the database is slow. An old scramble is redone at COST at the next sign-in.
const OLD_COST = { N: 2 ** 14, r: 8, p: 1 };
const COST = { N: 2 ** 17, r: 8, p: 1 };
const MAXMEM = 256 * 1024 * 1024; // scrypt needs 128 * N * r bytes
const hashPassword = async (password, salt, { N, r, p } = OLD_COST) => (await promisify(scrypt)(password, salt, 32, { N, r, p, maxmem: MAXMEM })).toString('hex');
// Offensive names, refused for new accounts. A name is lowercased, look-alike digits become letters, and then
// it is refused if it (or a part between _ and -, or it without numbers at the end) is one of WORDS, or if it
// holds one of PARTS anywhere. PARTS are only words that hide in no ordinary name, so "Scunthorpe",
// "Cassie" or "Peacock" still work. Words that are also people's names (Dick, Kike, Semen, Hooker) aren't in
// WORDS, and numbers at the end are a number, not letters, so "Ana1" isn't read as a word.
const WORDS = new Set(('anal anus asshole bitch blowjob boob boobs chink cock coon cum cunt dildo dyke '
  + 'fag fags gook jizz nazi nazis nigga nigger penis porn porno pussy rape rapist retard sex '
  + 'shemale slut sluts sperm spic tits titty tranny twat vagina wank wanker whore').split(' '));
const PARTS = ['nigger', 'nigga', 'niggr', 'faggot', 'fuck', 'jizz', 'dildo', 'blowjob', 'whore', 'bitch', 'asshole', 'hitler', 'shemale'];
const LOOKS = { 0: 'o', 3: 'e', 4: 'a', 5: 's', 7: 't', $: 's' };
// The ways a name can be read: 1 as i and as l, and the other look-alike digits as letters.
const spellings = (name) => {
  const plain = name.replace(/[0345$7]/g, (c) => LOOKS[c]);
  return ['i', 'l'].map((one) => plain.replace(/1/g, one));
};
const offensive = (name) => {
  const lower = name.toLowerCase();
  const joined = lower.replace(/[_-]/g, '');
  const parts = lower.split(/[_-]+/);
  // The whole name and each part between _ and -, each as it is and without the numbers at its end ("cunt69"),
  // where only the digits left inside are read as letters.
  const words = [joined, ...parts].flatMap((w) => [w, ...spellings(w.replace(/\d+$/, ''))]);
  return words.some((w) => WORDS.has(w)) || spellings(joined).some((w) => PARTS.some((p) => w.includes(p)));
};

const sha = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => createHmac('sha256', key).update(s).digest('hex');
// A whole number above 0 from the environment, or the default.
const positive = (value, fallback) => {
  const n = Number(value);
  return value && Number.isInteger(n) && n > 0 ? n : fallback;
};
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
// Today as a day number. An account notes the last day it was used (seen), so using it writes the account file
// at most once a day, and the file's last change in the database tells how long it has been idle.
const today = () => Math.floor(Date.now() / DAY);
// Bets are filed under a scramble of game and player, so they hold no name once an account is gone.
const betTag = (game, id) => sha(`${game}:${id}`).slice(0, 32);

class Refusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// options.key is the secret for fingerprints (FINGERPRINT_KEY by default); tests pass their own.
// options.cost is the scrypt cost for new password scrambles (COST by default); tests pass a cheaper one.
export function accounts(store, identity, mail = { ready: false }, options = {}) {
  const cost = { ...COST, ...options.cost };
  let warned = false;
  const serverKey = () => {
    const key = options.key ?? process.env.FINGERPRINT_KEY;
    if (typeof key === 'string' && key.length >= KEY_LENGTH) return key;
    // Said once in the logs (never the key itself), so a missing key isn't mistaken for a broken sign-in.
    if (!warned) {
      warned = true;
      console.error(`FINGERPRINT_KEY is ${key ? `shorter than ${KEY_LENGTH} characters` : 'not set'}, so sign-in with Google, Apple and email stays off`);
    }
    return null;
  };
  // Links, codes and the counts per address are filed under a keyed scramble. A plain one could be undone by
  // trying every known address (or every Google ID) against a copy of the database; this one needs the server's key.
  // Without the key nothing like that is ever written. The key must never change once set: every link is found by it.
  const fingerprint = (s) => {
    const key = serverKey();
    if (!key) throw new Refusal(503, "Sign-in isn't ready yet.");
    return hmac(key, s);
  };
  // Internet addresses are few enough to try them all, so their counts are keyed too. Until the key is set, password
  // sign-in keeps working with the plain scramble it had before.
  const placeTag = (s) => { const key = serverKey(); return key ? hmac(key, s) : sha(s); };
  const linkPath = (provider, sub) => `links/${provider}/${fingerprint(sub)}.json`;
  // Codes are filed under a scramble of the inbox, so the address itself is never kept. Deleting an account finds
  // its code file from the email link, so both use the same scramble.
  const codePath = (same) => `codes/${fingerprint(same)}.json`;
  const mailCaps = () => ({ hour: positive(process.env.MAILS_PER_HOUR, MAILS_PER_HOUR), day: positive(process.env.MAILS_PER_DAY, MAILS_PER_DAY) });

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

  // A name for a new account must also not be offensive. Accounts that already have one still sign in.
  function checkNewName(username) {
    checkName(username);
    if (offensive(username)) throw new Refusal(400, 'Please choose another name.');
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
    user.seen = today();
    user.sessions = [...live(user.sessions), { h: sha(secret), at: Date.now() }].slice(-MAX_SESSIONS);
    return `${id}.${secret}`;
  }

  // A new scramble of a password, at today's cost.
  async function newHash(password) {
    const salt = randomBytes(16).toString('hex');
    return { salt, hash: await hashPassword(password, salt, cost), kdf: { alg: 'scrypt', ...cost } };
  }
  // The cost a scramble was made with. Accounts without a password (and unknown names) pay today's cost, so the
  // answer time doesn't tell them apart.
  const costOf = (user) => (user.hash ? user.kdf ?? OLD_COST : cost);
  const stale = (user) => { const k = costOf(user); return k.N !== cost.N || k.r !== cost.r || k.p !== cost.p; };
  // Always runs a scramble, even for an account without a password.
  async function matches(user, password) {
    const given = Buffer.from(await hashPassword(password, user.salt ?? 'none', costOf(user)), 'hex');
    return !!user.hash && timingSafeEqual(given, Buffer.from(user.hash, 'hex'));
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
    checkNewName(username);
    checkNewPassword(username, password);
    // One place can only make so many accounts, so a script can't fill the store.
    if (place(ip)) await count(`limits/reg-${placeTag(place(ip))}.json`, NEW_ACCOUNTS_PER_HOUR, HOUR, new Refusal(429, 'Too many new accounts from here. Try again later.'));
    const { user, token } = await addUser(username, await newHash(password));
    return profile(user, token);
  }

  // Wrong guesses are counted per account and place, and per place, so a stranger guessing at a name only
  // locks themselves out. A place is an IPv4 address or an IPv6 /48, so one home can't spread over many /64s.
  // Plenty of guesses from many places lock the account itself, each time longer within a day (LOCKS).
  async function checkPassword(id, user, password, wrong, ip) {
    const busy = new Refusal(429, 'Too many tries. Wait a few minutes.');
    const here = place(ip, 3);
    const mine = here && `limits/fail-${placeTag(`${id}|${here}`)}.json`;
    const all = here && `limits/fails-${placeTag(here)}.json`;
    if (user.lockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Try again later.');
    // Every try counts before the password is looked at, so a burst of guesses at once can't slip past the
    // limit. A right password takes its try back.
    const held = here ? await countAll([[mine, FAILS_PER_PLACE, LOCK_MS, busy], [all, FAILS_PER_PLACE_HOUR, HOUR, busy]]) : [];
    if (await matches(user, password)) {
      await giveBack(held);
      return;
    }
    if (user.hash) {
      await change(id, (u) => {
        const now = Date.now();
        if (now - (u.failAt ?? 0) > HOUR) u.fails = 0;
        u.fails = (u.fails ?? 0) + 1;
        u.failAt = now;
        // The count stays when a lock starts, so one more wrong password after it starts the next lock. Guesses
        // that were already on their way when the lock started don't lengthen it.
        if (u.fails >= ACCOUNT_FAILS && !(u.lockedUntil > now)) {
          const locks = (u.locks ?? []).filter((t) => now - t < DAY);
          u.lockedUntil = now + LOCKS[Math.min(locks.length, LOCKS.length - 1)];
          u.locks = [...locks, now];
          console.log(JSON.stringify({ event: 'locked', id, times: u.locks.length }));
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
    // A scramble made at an older cost is made again at today's, unless the password changed meanwhile.
    const fresh = stale(found.data) ? await newHash(password) : null;
    return startSession(id, (u) => {
      u.fails = 0;
      u.lockedUntil = 0;
      if (fresh && u.hash === found.data.hash) Object.assign(u, fresh);
    });
  }

  // A bare address whose inbox has a name (not just "+tag@..."), lowercased.
  function checkEmail(email) {
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (address.length > 254 || !EMAIL.test(address) || inbox(address).startsWith('@')) throw new Refusal(400, 'That email address looks wrong.');
    return address;
  }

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

  // Counts in a row; when one refuses, the ones before it are taken back. Returns what giveBack() needs.
  async function countAll(limits) {
    const held = [];
    try {
      for (const [path, limit, window, refusal] of limits) held.push([path, await count(path, limit, window, refusal)]);
    } catch (e) {
      await giveBack(held);
      throw e;
    }
    return held;
  }
  const giveBack = (held) => Promise.all(held.map(([path, t]) => uncount(path, t))).catch(() => {});

  // Continue with email: a six-digit code goes to the address, and typing it in proves the address is yours.
  // The answer is the same whether an account exists or not. Other spellings of one inbox (dots and +tags in
  // Gmail, +tags anywhere) are one account with one code and one set of limits; the email still goes to the
  // address as it was typed.
  async function emailCode({ email }, _, ip) {
    const address = checkEmail(email);
    if (!mail.ready || !serverKey()) throw new Refusal(503, "Email sign-in isn't ready yet.");
    const same = inbox(address);
    const path = codePath(same);
    const now = Date.now();
    const old = await store.read(path);
    const sent = (old?.data.sent ?? []).filter((t) => now - t < DAY);
    const waiting = new Refusal(429, 'A code is on its way. Wait a moment before asking again.');
    const tooMany = new Refusal(429, 'Too many codes. Try again later.');
    if (sent.length && now - sent[sent.length - 1] < RESEND_MS) throw waiting;
    if (sent.filter((t) => now - t < HOUR).length >= SENDS_PER_HOUR || sent.length >= SENDS_PER_DAY) throw tooMany;
    // The whole game's caps come first, so a full one costs the place nothing. A place that is refused takes back
    // its share of the game's caps, so one place can't use them up.
    const busy = new Refusal(503, 'Email sign-in is busy right now. Try again later.');
    const caps = mailCaps();
    const here = place(ip, 3);
    const game = await countAll([
      ['limits/mail-all.json', caps.hour, HOUR, busy],
      ['limits/mail-day.json', caps.day, DAY, busy],
    ]);
    const local = await countAll(here ? [
      [`limits/ip-${placeTag(here)}.json`, IP_PER_HOUR, HOUR, tooMany],
      [`limits/ip-d-${placeTag(here)}.json`, IP_PER_DAY, DAY, tooMany],
    ] : []).catch(async (e) => { await giveBack(game); throw e; });
    // A failed send is given back below, so on its own nothing would stop one place from making the server call
    // Resend again and again with an address it refuses. After a few failures in an hour the place waits.
    const failed = here && `limits/mail-fail-${placeTag(here)}.json`;
    if (failed && ((await store.read(failed))?.data.times ?? []).filter((t) => now - t < HOUR).length >= MAIL_FAILS) {
      await giveBack([...game, ...local]);
      throw tooMany;
    }
    // A domain that can't get mail sends nothing, so the game's caps get their share back. The place keeps its
    // count, so nobody can use the server to look up lots of domains.
    if (mail.reachable && !await mail.reachable(address).catch(() => true)) {
      await giveBack(game);
      throw new Refusal(400, "That email address can't get mail.");
    }
    // The code is saved before the email goes out, not after: saving claims the send in the inbox's file (only
    // one request can write it), so two requests at once can't both get past the wait above. If Resend then
    // refuses, the request is undone: the code from before works again, the send time goes, and every count it
    // made is given back, so a failed email costs the player nothing. Only the place's count of failures grows.
    const code = String(randomInt(0, 1e6)).padStart(6, '0');
    const file = { hash: fingerprint(`${same}:${code}`), at: now, sent: [...sent, now] };
    const held = [...game, ...local];
    const saved = await (old ? store.update(path, file, old.etag) : store.create(path, file)).catch(async (e) => { await giveBack(held); throw e; });
    if (!saved) {
      await giveBack(held);
      throw waiting;
    }
    try {
      await mail.send(address, code);
    } catch (e) {
      console.error('mail', e.message);
      await Promise.all([giveBack(held), unsend(path, file.hash, now, old?.data), failed && count(failed, Infinity, HOUR).catch(() => {})]);
      throw new Refusal(502, "Couldn't send the email. Try again in a minute.");
    }
    return { sent: true };
  }

  // Takes back a code whose email never went out: the code before it (if any) works again, and its send time goes.
  async function unsend(path, hash, at, before) {
    for (let i = 0; i < 6; i++) {
      const found = await store.read(path).catch(() => null);
      if (!found) return;
      const f = found.data;
      const sent = f.sent ?? [];
      const next = { ...f, sent: sent.filter((_, k) => k !== sent.indexOf(at)) };
      if (f.hash === hash) {
        delete next.hash;
        delete next.at;
        if (before?.hash) Object.assign(next, { hash: before.hash, at: before.at });
      }
      if (await store.update(path, next, found.etag).catch(() => true)) return;
    }
  }

  // Every try counts before the code is looked at, so a burst of guesses can't slip past the limits. Wrong codes
  // are counted per address and place, so a stranger guessing at someone's address only locks out themselves,
  // like wrong passwords. One place can't try many addresses either, and an address has a backstop for guesses
  // spread over many places. A right code takes its try back.
  async function emailProof(email, pin, ip) {
    const address = checkEmail(email);
    const same = inbox(address);
    const wrong = new Refusal(403, 'That code is wrong or too old.');
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) throw wrong;
    const here = place(ip, 3) || 'unknown';
    const busy = new Refusal(429, 'Too many tries. Try again later.');
    const held = await countAll([
      [`limits/guess-${fingerprint(`${same}|${here}`)}.json`, GUESSES_HERE, DAY, busy],
      [`limits/guess-ip-${placeTag(here)}.json`, GUESSES_PLACE, HOUR, busy],
      [`limits/guess-all-${fingerprint(same)}.json`, GUESSES_ADDRESS, DAY, busy],
    ]);
    const f = (await store.read(codePath(same)))?.data;
    const given = Buffer.from(fingerprint(`${same}:${pin}`));
    const right = typeof f?.hash === 'string' && Date.now() - f.at <= CODE_MS
      && f.hash.length === given.length && timingSafeEqual(given, Buffer.from(f.hash));
    if (!right) throw wrong;
    await giveBack(held);
    // old: what links made before FINGERPRINT_KEY were filed under (see adopt()).
    return { sub: same, client: 'email', old: [address, same] };
  }

  // A code that did its job stops working. The send times stay, for the limits.
  async function spendCode(same) {
    const path = codePath(same);
    const found = await store.read(path);
    if (found) await store.update(path, { sent: found.data.sent ?? [] }, found.etag).catch(() => {});
  }

  // Continue with Google, Apple or email. Three outcomes: signs in the player it belongs to, connects it to the
  // player who is already signed in, or (nobody yet) asks for a name and then makes the account.
  // Without FINGERPRINT_KEY none of them runs, so a link is never filed under a plain scramble.
  async function enter(body, token, ip) {
    if (!serverKey()) throw new Refusal(503, "Sign-in isn't ready yet.");
    const email = body?.provider === 'email';
    if (email && !token && body.username !== undefined) checkNewName(body.username); // before it costs a try
    const who = email ? await emailProof(body.email, body.pin, ip) : await identity.verify(body?.provider, body?.idToken);
    if (!who) throw new Refusal(403, "That sign-in didn't work. Try again.");
    const got = await join(body, token, who);
    if (email && !got.needsName) await spendCode(who.sub);
    return got;
  }

  // Links saved before FINGERPRINT_KEY were filed under a plain scramble of the ID (email ones under the address
  // as it was typed). The first sign-in since moves such a link to its keyed name, so the player finds their
  // account again and the plain scramble goes. Stopped halfway, the next sign-in finishes it.
  async function adopt(provider, path, who) {
    const now = await store.read(path);
    if (now && (await store.read(userPath(now.data.id)))?.data.links?.[provider]?.path === path) return;
    for (const sub of new Set(who.old ?? [who.sub])) {
      const was = `links/${provider}/${sha(sub)}.json`;
      const old = await store.read(was);
      if (!old) continue;
      const { id } = old.data;
      // A link the account no longer names is left over from a deleted account, and stays left over.
      if ((await store.read(userPath(id)))?.data.links?.[provider]?.path !== was) continue;
      // The new link first, then the account names it, then the old one goes.
      const linked = now ? await store.update(path, { id }, now.etag) : await store.create(path, { id });
      if (!linked && (await store.read(path))?.data.id !== id) return;
      await change(id, (u) => {
        if (u.links?.[provider]?.path !== was) return false;
        u.links[provider] = { ...u.links[provider], path };
      });
      await store.remove(was);
      return;
    }
  }

  async function join({ provider, code, redirect, username }, token, who) {
    const path = linkPath(provider, who.sub);
    await adopt(provider, path, who);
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
    // Only a brand-new account is checked against the blocklist; an existing one above still signs in.
    if (!me) checkNewName(username);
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
    // The first use of the day is written down, so a player who stays signed in and only plays without bets
    // still counts as active. If it fails, the request goes on: tomorrow's use tries again.
    const day = today();
    if (found.data.seen !== day) await change(id, (u) => { if (u.seen === day) return false; u.seen = day; }).catch(() => {});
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
      if (password.length > 72) throw new Refusal(403, 'Wrong password.'); // no password is longer
      // Its own count of wrong tries: strangers guessing at the login can't block a signed-in player from deleting.
      await change(id, (u) => {
        if (u.deleteLockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Wait a few minutes.');
        u.deleteFails = (u.deleteFails ?? 0) + 1;
        if (u.deleteFails >= MAX_FAILS) { u.deleteFails = 0; u.deleteLockedUntil = Date.now() + LOCK_MS; }
      });
      if (!await matches(user, password)) throw new Refusal(403, 'Wrong password.'); // not 401, which signs the phone out
    } else if (String(name).trim().toLowerCase() !== id) {
      throw new Refusal(403, `Type ${user.name} to delete your account.`);
    }
    await forget(id, user);
    return { deleted: true };
  }

  // Removes an account and what points at it: its sign-in links, its email code, its Apple sign-in. The name is
  // free again afterwards. With an etag, only if the account file is still the one that was read; false if not.
  // The account goes first: a link left behind if this stops halfway counts as left over (see join()).
  async function forget(id, user, etag) {
    const links = Object.values(user.links ?? {});
    if (await store.remove(userPath(id), etag) === false) return false;
    await Promise.all(links.map(async (l) => {
      if ((await store.read(l.path))?.data.id === id) await store.remove(l.path);
      if (l.path.startsWith('links/email/')) await store.remove(l.path.replace('links/email/', 'codes/')); // same scramble
      if (l.apple) await identity.revoke(l.apple).catch((e) => console.error('apple revoke', e.message));
    }));
    return true;
  }

  // For the daily cleanup: removes an idle account the way deleting does, unless it was used since the cleanup
  // listed it (etag is the version it listed). Says whether it was removed.
  async function expire(path, etag) {
    const id = /^users\/([A-Za-z0-9_-]{3,10})\.json$/.exec(path)?.[1];
    if (!id || id !== id.toLowerCase()) return false;
    const found = await store.read(userPath(id));
    if (!found || String(found.etag) !== String(etag)) return false;
    // A day noted in the account itself counts too, in case the file's date in the database was ever reset.
    if (Number.isInteger(found.data.seen) && (today() - found.data.seen) * DAY < IDLE_MS) return false;
    return forget(id, found.data, found.etag);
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
      const limits = [[`limits/miss-${sha(id)}.json`, MISSES_PER_HOUR], ...(here ? [[`limits/miss-ip-${placeTag(here)}.json`, MISSES_PER_HOUR * 3]] : [])];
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
      // Each start makes a game file, so one account can only start so many.
      await count(`limits/starts-${sha(id)}.json`, STARTS_PER_HOUR, HOUR, new Refusal(429, 'Too many games. Try again later.'));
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

  // Ends every sign-in of this account except the one asking, for a lost or shared phone.
  async function signOutOthers(_, token) {
    const { id } = await signedIn(token);
    const h = sha(String(token).split('.')[1]);
    await change(id, (u) => { u.sessions = live(u.sessions).filter((s) => s.h === h); });
    return { ok: true };
  }

  // A new password needs the old one. Wrong old passwords have their own count, like deleting, so strangers
  // guessing at the login can't block it. Every other sign-in ends; this phone stays signed in.
  async function changePassword({ password, newPassword }, token) {
    const { id, user } = await signedIn(token);
    if (!user.hash) throw new Refusal(400, 'This account has no password.');
    if (typeof password !== 'string' || !password) throw new Refusal(400, 'Type your password.');
    checkNewPassword(user.name, newPassword);
    // No password is longer than 72, so a longer one is wrong without the slow scramble.
    if (password.length > 72) throw new Refusal(403, 'Wrong password.');
    await change(id, (u) => {
      if (u.passwordLockedUntil > Date.now()) throw new Refusal(429, 'Too many tries. Wait a few minutes.');
      u.passwordFails = (u.passwordFails ?? 0) + 1;
      if (u.passwordFails >= MAX_FAILS) { u.passwordFails = 0; u.passwordLockedUntil = Date.now() + LOCK_MS; }
    });
    if (!await matches(user, password)) throw new Refusal(403, 'Wrong password.'); // not 401, which signs the phone out
    const fresh = await newHash(newPassword);
    const h = sha(String(token).split('.')[1]);
    await change(id, (u) => {
      if (u.hash !== user.hash) throw new Refusal(409, 'Your password just changed. Try again.');
      Object.assign(u, fresh, { passwordFails: 0 });
      u.sessions = live(u.sessions).filter((s) => s.h === h);
    });
    return { ok: true };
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
    signOutOthers,
    changePassword,
  };

  // ip is only used for the limits per phone or computer (emails, wrong codes and passwords, new accounts, rooms).
  async function handle(body, token, ip) {
    const run = Object.hasOwn(actions, body?.action) ? actions[body.action] : null;
    if (!run) return { status: 400, json: { error: 'Unknown request.' } };
    try {
      return { status: 200, json: await run(body, token, ip) };
    } catch (e) {
      if (e instanceof Refusal) return { status: e.status, json: { error: e.message } };
      console.error(e);
      return { status: 500, json: { error: 'Something went wrong. Try again.' } };
    }
  }
  handle.expire = expire; // for the daily cleanup, never reachable from the API
  return handle;
}
