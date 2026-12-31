const COLORS = [
  { id: 'rose',   name: 'pink',   face: 'smile',  edge: '#ee5f8c', fill: '#ff9dbb', light: '#ffc6d8' },
  { id: 'butter', name: 'yellow', face: 'joy',    edge: '#efb02e', fill: '#ffdb73', light: '#ffeeb0' },
  { id: 'mint',   name: 'green',  face: 'wink',   edge: '#5fb981', fill: '#a4e0b5', light: '#d0f0d9' },
  { id: 'sky',    name: 'blue',   face: 'ooh',    edge: '#5aa5e0', fill: '#a3d3f6', light: '#d2eafb' },
  { id: 'lilac',  name: 'purple', face: 'tongue', edge: '#9574e0', fill: '#cbb3f4', light: '#e6dbfb' },
];
const BLACK = { id: 'black', name: 'black', edge: '#231c20', fill: '#3a3136', light: '#4b4046' };
const BUDDIES = [
  { shape: 'flower', face: 'sweet',  edge: '#f58fb0', fill: '#ffc4d6', light: '#ffe0ea' },
  { shape: 'star',   face: 'joy',    edge: '#f2bd45', fill: '#ffe08a', light: '#fff0bd' },
  { shape: 'cloud',  face: 'wink',   edge: '#7db8e6', fill: '#bfe0f8', light: '#e0f0fc' },
  { shape: 'clover', face: 'ooh',    edge: '#79c495', fill: '#b7e6c5', light: '#dbf3e2' },
];
const CHIPS_PER_COLOR = 4;
const RINGS = [{ count: 13, radius: 39.5, start: -90 }, { count: 7, radius: 22.5, start: -90 }];
// One dice face per color; the cube rotation that brings each face to the front.
const CUBE = [
  { side: 'rotateY(0deg)',   x: 0,   y: 0 },
  { side: 'rotateY(90deg)',  x: 0,   y: -90 },
  { side: 'rotateY(180deg)', x: 0,   y: 180 },
  { side: 'rotateY(-90deg)', x: 0,   y: 90 },
  { side: 'rotateX(90deg)',  x: -90, y: 0 },
  { side: 'rotateX(-90deg)', x: 90,  y: 0 },
];
const DICE_FACES = [...COLORS, BLACK];
const SAVE_KEY = 'memory-chiess:save';
const NAMES_KEY = 'memory-chiess:names';
const ROOM_KEY = 'memory-chiess:room';
const DEVICE_KEY = 'memory-chiess:device';
const START_BALANCE = 100000;
const ADS_FOR_REFILL = 3;
const MAX_PLAYERS = 4;
const MIN_BET = 1000;
const BET_STEP = 500;
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I/L to mix up
const CODE_LENGTH = 5;
// Online, a player who doesn't move for this long is skipped, so one closed app can't freeze the game.
const AWAY_MS = 75000;
const AWAY_AGAIN_MS = 25000; // once they've been skipped before

const $ = (s) => document.querySelector(s);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const slots = RINGS.flatMap((ring) => Array.from({ length: ring.count }, (_, i) => {
  const a = ((ring.start + (i * 360) / ring.count) * Math.PI) / 180;
  return { x: 50 + Math.cos(a) * ring.radius, y: 50 + Math.sin(a) * ring.radius };
}));

let game = null;      // { players, chips, turn, pending, again }: identical on every phone in a room
let phase = 'idle';   // idle | roll | pick | busy
let session = 0;      // bumps when a game is left, so pending timers stop acting on it
let chain = Promise.resolve(); // animations play one at a time, in order
let cubeX = 0, cubeY = 0;
let playerCount = 2;
let names = store.get(NAMES_KEY) || [];
let online = null;    // { code, me, host, seq, status, lobby, room, joining }; null when playing on one device

/* ---------- Menu ---------- */

const show = Stage.show;

// The player count is a little slider: drag the knob, tap a number, or use the arrow keys.
// While a finger drags, only the knob changes; the name fields follow when it lets go, so nothing jumps under it.
function setCount(n) {
  n = Math.min(4, Math.max(2, n));
  const slider = $('#count');
  const knob = slider.querySelector('.count-knob b');
  if (knob.textContent !== String(n) && !matchMedia('(prefers-reduced-motion: reduce)').matches) knob.animate([{ scale: 1.3 }, { scale: 1 }], { duration: 220, easing: 'cubic-bezier(.3, 1.6, .5, 1)' });
  knob.textContent = n;
  slider.setAttribute('aria-valuenow', n);
  slider.setAttribute('aria-valuetext', `${n} players`);
  if (!slider.classList.contains('dragging')) slider.style.setProperty('--at', (n - 2) / 2);
  if (n !== playerCount && !slider.classList.contains('dragging')) { playerCount = n; renderNames(); }
}

function countSlider() {
  const slider = $('#count');
  const at = (e) => {
    const box = slider.getBoundingClientRect();
    const knob = slider.querySelector('.count-knob').offsetWidth;
    return Math.min(1, Math.max(0, (e.clientX - box.left - knob / 2) / (box.width - knob)));
  };
  const follow = (e) => {
    const where = at(e);
    slider.style.setProperty('--at', where);
    setCount(2 + Math.round(where * 2));
  };
  slider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    slider.setPointerCapture(e.pointerId);
    slider.classList.add('dragging');
    follow(e);
  });
  slider.addEventListener('pointermove', (e) => { if (slider.classList.contains('dragging')) follow(e); });
  const drop = () => {
    if (!slider.classList.contains('dragging')) return;
    slider.classList.remove('dragging');
    setCount(+slider.getAttribute('aria-valuenow'));
    slider.style.setProperty('--at', (playerCount - 2) / 2);
  };
  slider.addEventListener('pointerup', drop);
  slider.addEventListener('pointercancel', drop);
  slider.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    const to = e.key === 'Home' ? 2 : e.key === 'End' ? 4 : step ? playerCount + step : null;
    if (to === null) return;
    e.preventDefault();
    setCount(to);
  });
  setCount(playerCount);
}

function renderNames() {
  $('#names').innerHTML = BUDDIES.slice(0, playerCount).map((p, i) =>
    `<label class="name">${Art.buddy(p, 50 + i)}<input data-i="${i}" maxlength="10" autocomplete="off" autocorrect="off"
      aria-label="Name of player ${i + 1}" placeholder="Player ${i + 1}"></label>`).join('');
  for (const input of document.querySelectorAll('#names input')) {
    input.value = names[input.dataset.i] || '';
    input.addEventListener('input', () => {
      names[input.dataset.i] = input.value.trim();
      store.set(NAMES_KEY, names);
    });
  }
}

function openMenu() {
  session++;
  stopAd();
  phase = 'idle';
  leaveRoom();
  $('#end-sheet').hidden = true;
  $('#continue').hidden = !store.get(SAVE_KEY);
  const room = store.get(ROOM_KEY);
  $('#rejoin').hidden = !room;
  if (room) $('#rejoin').innerHTML = `${pic('house')}${sr('Rejoin room')} ${safe(room.code)}`;
  renderNames();
  renderAccountBar();
  Account.refresh().then(renderAccountBar).catch(renderAccountBar);
  show('menu');
}

/* ---------- Account ---------- */

// Shrinks the menu a step at a time (see #menu.fit1-3 in style.css) until everything shows without scrolling.
function fitMenu() {
  const menu = $('#menu');
  if (menu.hidden) return;
  menu.classList.remove('fit1', 'fit2', 'fit3');
  for (const step of ['fit1', 'fit2', 'fit3']) {
    if (menu.scrollHeight <= menu.clientHeight + 1) break;
    menu.classList.add(step);
  }
}
let fitting = 0;
const fitSoon = () => { cancelAnimationFrame(fitting); fitting = requestAnimationFrame(fitMenu); };
addEventListener('resize', fitSoon);
// Buttons that come and go (Continue, Rejoin, the account chips, more player names) change what has to fit.
new MutationObserver(fitSoon).observe(document.querySelector('#menu'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
document.fonts?.ready.then(fitSoon);
fitSoon();

function renderAccountBar() {
  const bar = $('#account-bar');
  if (Account.signedIn) {
    const broke = !enoughMoney();
    bar.innerHTML = `<button class="chip who" aria-label="Your account, ${safe(Account.name)}">${Art.buddy(BUDDIES[0])}<span>${safe(Account.name)}</span></button>` +
      `<button class="chip purse${broke ? ' broke' : ''}" aria-label="Your coins, ${Account.balance}${broke ? '. Get more' : ''}">${money(Account.balance)}${broke ? '<i>+</i>' : ''}</button>`;
    const [who, purse] = bar.children;
    who.onclick = openMe;
    purse.onclick = broke ? () => openPurse() : openMe;
  } else {
    bar.innerHTML = ''; // a local game needs no account; Online asks for one
  }
  bar.hidden = !Account.signedIn;
}

// Online play needs an account, so this asks for one first if the phone isn't signed in.
// "then" is the same thing in words that survive a trip to Google's or Apple's website and back.
let afterAccount = openMenu;
let then = {};
let proof = null; // a good Google or Apple sign-in that still needs a player name
function withAccount(next, room = null) {
  if (Account.signedIn) return next();
  afterAccount = next;
  then = room === null ? {} : { online: true, room };
  $('#account-error').textContent = '';
  $('#password').value = '';
  usePassword(!SignIn.providers.length);
  show('account');
}

function usePassword(on) {
  $('#account-form').hidden = !on;
  $('#use-password').hidden = on;
}

const LOGOS = {
  apple: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.05 12.54c-.03-2.6 2.12-3.85 2.22-3.91-1.21-1.77-3.1-2.01-3.77-2.04-1.6-.16-3.13.94-3.94.94-.82 0-2.07-.92-3.4-.9-1.75.03-3.37 1.02-4.27 2.58-1.82 3.16-.46 7.84 1.31 10.4.87 1.26 1.9 2.67 3.26 2.62 1.31-.05 1.8-.85 3.38-.85 1.58 0 2.03.85 3.41.82 1.41-.02 2.3-1.28 3.16-2.55 1-1.46 1.41-2.88 1.43-2.95-.03-.01-2.75-1.06-2.79-4.16ZM14.46 4.9c.72-.88 1.21-2.09 1.08-3.3-1.04.04-2.3.69-3.05 1.56-.67.78-1.26 2.02-1.1 3.21 1.16.09 2.35-.59 3.07-1.47Z"/></svg>',
  email: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="m3.5 7 8.5 6.5L20.5 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  google: '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>',
};
const brand = (p) => (p === 'email' ? 'email' : p[0].toUpperCase() + p.slice(1));

function renderProviders(box, list, words) {
  box.innerHTML = list.map((p) => `<button class="provider ${p}" data-provider="${p}">${LOGOS[p]}${words} ${brand(p)}</button>`).join('');
  for (const b of box.children) b.onclick = () => continueWith(b.dataset.provider);
}

const accountMessage = (text) => { $(Account.signedIn ? '#me-error' : '#account-error').textContent = text; };

// A slow sign-in may finish after the player went back and started something else. Then it only signs them in.
function arrive(from, go) {
  if (from === session || !$('#account').hidden) go();
  else renderAccountBar();
}

function signInFailed(from, wasIn, e) {
  if (from !== session) return;
  if (wasIn && !Account.signedIn) withAccount(openMenu); // the phone's old sign-in ran out meanwhile
  accountMessage(e.message);
}

async function continueWith(provider) {
  if (provider === 'email') return openEmail();
  const from = session;
  const wasIn = Account.signedIn;
  const buttons = document.querySelectorAll('.provider');
  buttons.forEach((b) => { b.disabled = true; });
  accountMessage('One moment…');
  try {
    const got = await SignIn.start(provider, Account.signedIn ? { me: true } : then);
    if (got) await useProof(got, from);
    accountMessage('');
  } catch (e) {
    signInFailed(from, wasIn, e);
  }
  buttons.forEach((b) => { b.disabled = false; });
}

async function useProof(got, from) {
  const connecting = Account.signedIn;
  const { needsName } = await Account.enterWith(got);
  if (connecting) return arrive(from, openMe);
  if (!needsName) return arrive(from, afterAccount);
  if (from !== session) return;
  proof = got;
  $('#name-error').textContent = '';
  show('pick-name');
}

async function saveName() {
  const from = session;
  const button = $('#save-name');
  button.disabled = true;
  $('#name-error').textContent = 'One moment…';
  try {
    await Account.enterWith(proof, $('#new-name').value.trim());
    proof = null;
    arrive(from, afterAccount);
  } catch (e) {
    if (proof?.provider === 'email' && e.status === 403) { // the code ran out while a name was picked
      proof = null;
      emailFrom = 'account';
      show('email');
      emailStep(false);
      $('#email-error').textContent = 'Your code ran out. Send a new one.';
    } else $('#name-error').textContent = e.message;
  }
  button.disabled = false;
}

// Back from Google's or Apple's website: carry on where the player left.
async function finishSignIn({ then: to = {}, proof: got, error }) {
  const online = () => openOnline(to.room || '');
  if (to.me && Account.signedIn) openMe();
  else withAccount(to.online ? online : openMenu, to.online ? to.room : null);
  if (error) accountMessage(error);
  if (!got) return;
  const from = session;
  const wasIn = Account.signedIn;
  accountMessage('One moment…');
  try { await useProof(got, from); } catch (e) { signInFailed(from, wasIn, e); }
}

/* ---------- Continue with email ---------- */

// A code goes to the address; typing it in signs in, makes the account, or connects it to the signed-in one.
let emailTo = '';
let emailFrom = 'account';

function emailStep(code) {
  $('#email-form').hidden = code;
  $('#code-form').hidden = !code;
  $('#email-error').textContent = '';
}

function openEmail() {
  emailFrom = Account.signedIn ? 'me' : 'account';
  emailStep(false);
  show('email');
}

function leaveEmail() {
  if (!$('#code-form').hidden) return emailStep(false);
  if (emailFrom === 'me' && Account.signedIn) openMe();
  else show('account');
}

async function sendCode() {
  const address = $('#email-address').value.trim();
  const buttons = [$('#send-code'), $('#resend-code')];
  buttons.forEach((b) => { b.disabled = true; });
  $('#email-error').textContent = 'One moment…';
  try {
    await Account.emailCode(address);
    emailTo = address;
    $('#code-to').textContent = address;
    $('#email-code').value = '';
    emailStep(true);
    $('#email-code').focus();
  } catch (e) {
    if (e.status === 429 && address === emailTo) emailStep(true); // a code is already on its way to this address
    $('#email-error').textContent = e.message;
  }
  buttons.forEach((b) => { b.disabled = false; });
}

async function checkCode() {
  const pin = $('#email-code').value.replace(/\D/g, '');
  if (pin.length !== 6 || $('#check-code').disabled) return;
  const from = session;
  const wasIn = Account.signedIn;
  $('#check-code').disabled = true;
  $('#email-error').textContent = 'One moment…';
  try {
    await useProof({ provider: 'email', email: emailTo, pin }, from);
  } catch (e) {
    if (from !== session) return;
    if (wasIn && !Account.signedIn) withAccount(openMenu);
    else $('#email-error').textContent = e.message;
  }
  $('#check-code').disabled = false;
}

async function enterAccount(action) {
  const from = session;
  const buttons = [$('#sign-in'), $('#sign-up')];
  buttons.forEach((b) => { b.disabled = true; });
  $('#account-error').textContent = 'One moment…';
  try {
    await Account.enter(action, $('#username').value.trim(), $('#password').value);
    $('#password').value = '';
    arrive(from, afterAccount);
  } catch (e) {
    $('#account-error').textContent = e.message;
  }
  buttons.forEach((b) => { b.disabled = false; });
}

function openMe() {
  $('#me-art').innerHTML = Art.buddy(BUDDIES[0], 1, true);
  $('#me-who').innerHTML = `<b>${safe(Account.name)}</b> ${money(Account.balance)}`;
  $('#me-error').textContent = '';
  const { links } = Account;
  const more = SignIn.providers.filter((p) => !links.includes(p));
  $('#me-connect').hidden = !links.length && !more.length;
  $('#connect-note').textContent = links.length ? `Connected to ${links.map(brand).join(' and ')}.` : '';
  renderProviders($('#me-connect .providers'), more, 'Continue with'); // Apple's button may only say Sign in, Sign up or Continue
  const field = $('#delete-password');
  const typed = Account.hasPassword;
  $('#delete-note').textContent = `This removes your account and your coins for good. Type ${typed ? 'your password' : `"${Account.name}"`} to confirm.`;
  field.type = typed ? 'password' : 'text';
  field.autocomplete = typed ? 'current-password' : 'off';
  field.placeholder = typed ? 'Password' : Account.name;
  field.value = '';
  $('#password-form').hidden = !typed; // Google and Apple accounts have no password
  $('#old-password').value = $('#new-password').value = '';
  show('me');
}

// Signing out other devices and changing the password work alike: a word on success, the server's words otherwise.
async function meAction(button, run, done) {
  button.disabled = true;
  $('#me-error').textContent = 'One moment…';
  try {
    await run();
    $('#me-error').textContent = done;
  } catch (e) {
    button.disabled = false;
    if (!Account.signedIn) return withAccount(openMe); // signed out meanwhile: sign in, then back here
    $('#me-error').textContent = e.message;
    if (e.status === 403) $('#old-password').select(); // the current password was wrong
  }
  button.disabled = false;
}

const signOutOthers = () => meAction($('#sign-out-others'), () => Account.signOutOthers(), 'Other devices are signed out.');

const changePassword = () => meAction($('#change-password'), async () => {
  await Account.changePassword($('#old-password').value, $('#new-password').value);
  $('#old-password').value = $('#new-password').value = '';
}, 'Password changed.');

function leaveAccount() { store.del(ROOM_KEY); openMenu(); }

async function deleteAccount() {
  const button = $('#delete-account');
  button.disabled = true;
  $('#me-error').textContent = 'One moment…';
  try {
    const typed = $('#delete-password').value;
    await Account.remove(Account.hasPassword ? { password: typed } : { name: typed });
    leaveAccount();
  } catch (e) {
    button.disabled = false;
    if (!Account.signedIn) return withAccount(openMe); // signed out meanwhile: sign in, then back here
    $('#me-error').textContent = e.message;
  }
  button.disabled = false;
}

/* ---------- Purse ---------- */

// An empty purse fills up again after three ads. Ads only exist in the app, so the website points there.
let ads = null; // { available, privacy }
let adBusy = false; // an ad is loading or playing
async function openPurse() {
  session++;
  leaveRoom();
  $('#end-sheet').hidden = true;
  renderPurse();
  show('purse');
  if (!Config.native) return;
  const from = session;
  const [got] = await Promise.all([
    Native.call('prepareAds').catch(() => ({ available: false })),
    Account.reportAd().catch(() => {}), // one that didn't get through last time
  ]);
  if (from !== session) return;
  ads = got;
  renderPurse();
}

// Leaving the purse calls off an ad that hasn't started, so none ever opens over a game.
function stopAd() {
  if (Config.native && !$('#purse').hidden) Native.call('cancelAd').catch(() => {});
}

function renderPurse(status = '') {
  const full = enoughMoney();
  const seen = full ? ADS_FOR_REFILL : Account.ads;
  $('#purse-title').textContent = full ? 'All filled up!' : 'Out of coins';
  $('#purse-art').innerHTML = pic(full ? 'purse-happy' : 'purse-sad', 'hero-pic');
  $('#purse-slots').innerHTML = Array.from({ length: ADS_FOR_REFILL }, (_, i) => `<span class="${i < seen ? 'on' : ''}">${Art.coin()}</span>`).join('');
  $('#purse-slots').setAttribute("aria-label", `${seen} of ${ADS_FOR_REFILL} ads watched`);
  $('#purse-text').innerHTML = full ? `${sr('You have')}${money(Account.balance)}`
    : Config.native ? `${sr(`Watch ${ADS_FOR_REFILL} short ads and get`)}<span class="trade"><i aria-hidden="true">${ADS_FOR_REFILL} ×</i>${pic('tv')}<i aria-hidden="true">=</i>${money(START_BALANCE)}</span>`
      : `Refills are in the iPhone and iPad app. ${Config.appStore ? 'Sign in there with the same account.' : 'It will be on the App Store soon.'}`;
  const button = $('#watch-ad');
  button.hidden = !full && !Config.native;
  button.disabled = !full && (adBusy || !(ads?.available || Account.adWaiting));
  button.innerHTML = full ? `${pic('online')}Play online` : Account.adWaiting && !adBusy ? `${Art.coin()}Get your coin` : `${pic('tv')}${sr(`Watch ad ${seen + 1} of ${ADS_FOR_REFILL}`)}<i aria-hidden="true">${seen + 1}/${ADS_FOR_REFILL}</i>`;
  $('#get-app').hidden = full || Config.native || !Config.appStore;
  $('#get-app').href = Config.appStore;
  $('#purse-status').textContent = status || (adBusy ? 'Getting an ad…' : !full && Config.native && ads && !ads.available ? 'No ads right now. Try again later.' : '');
  $('#ad-privacy').hidden = !ads?.privacy;
  // Apple wants a way to report a bad ad. The ad's own info button reports to Google; this one reaches us.
  $('#report-ad').hidden = !Config.native || !Config.support;
  $('#report-ad').href = `mailto:${Config.support}?subject=${encodeURIComponent('Memochie: an ad I want to report')}`;
}

async function watchAd() {
  if (enoughMoney()) return store.get(ROOM_KEY) ? rejoinRoom() : openOnline();
  if (adBusy) return;
  adBusy = true;
  let status = '';
  try {
    if (!Account.adWaiting) {
      renderPurse();
      const { rewarded, cancelled } = await Native.call('showAd').catch(() => { throw new Error('No ad came through. Try again in a moment.'); });
      if (rewarded) Account.watchedAd();
      else if (!cancelled) status = 'Watch it to the end to get your coins.';
    }
    $('#watch-ad').disabled = true;
    await Account.reportAd();
  } catch (e) {
    status = e.message;
  }
  adBusy = false;
  renderPurse(status);
}

/* ---------- Game setup ---------- */

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function dealChips() {
  return shuffle(COLORS.flatMap((c) => Array(CHIPS_PER_COLOR).fill(c.id))).map((color) => ({ color, gone: false }));
}

function newGame() {
  const players = Array.from({ length: playerCount }, (_, i) => ({
    name: names[i] || `Player ${i + 1}`, buddy: i, score: 0,
  }));
  game = { players, chips: dealChips(), turn: 0, pending: null, again: false };
  store.set(SAVE_KEY, game);
  startBoard();
}

// Draws the board straight from the current state, with no animation.
function startBoard() {
  session++;
  $('#end-sheet').hidden = true;
  renderPlayers();
  renderChips();
  chain = show('game'); // the first move waits until the board is in view
  if (online && game.bet) stakeAgreed();
  if (game.pending) spinTo(DICE_FACES.find((f) => f.id === game.pending));
  settle();
}

function renderPlayers() {
  const box = $('#players');
  box.dataset.n = game.players.length;
  box.innerHTML = game.players.map((p, i) => `
    <div class="player${p.left ? ' left' : ''}" data-i="${i}" role="group" aria-label="${safe(p.name)}${p.left ? ', left the game' : ''}">
      ${Art.buddy(BUDDIES[p.buddy], 50 + p.buddy)}
      <b class="score">${Number(p.score) || 0}</b>
      <span class="pname"></span>
    </div>`).join('');
  box.querySelectorAll('.pname').forEach((el, i) => { el.textContent = game.players[i].name; });
}

function renderChips() {
  const box = $('#chips');
  box.innerHTML = '';
  game.chips.forEach((chip, i) => {
    if (chip.gone) return;
    const color = COLORS.find((c) => c.id === chip.color);
    const el = document.createElement('button');
    el.className = 'slot';
    el.dataset.i = i;
    el.setAttribute('aria-label', `Hidden chip ${i + 1}`);
    el.style.left = `${slots[i].x}%`;
    el.style.top = `${slots[i].y}%`;
    el.style.setProperty('--order', i);
    // The back art depends on the slot, never on the color underneath.
    el.innerHTML = `<div class="flip"><div class="side back">${Art.chipBack(100 + i)}</div><div class="side front">${Art.chipFront(color, 200 + i)}</div></div>`;
    box.append(el);
  });
}

// Pictures from pics/ and the words that go with them for screen readers.
const pic = (name, cls = '') => `<img class="pic ${cls}" src="pics/${name}.svg" alt="" draggable="false">`;
const sr = (text) => `<span class="sr">${text}</span>`;
// The bubble speaks in pictures; the sentence is there for screen readers.
function say(text, ...art) { $('#bubble').innerHTML = `${sr(text)}<span class="talk" aria-hidden="true">${art.join('')}</span>`; }
const faceOf = (p) => `<span class="talk-who">${Art.buddy(BUDDIES[p.buddy], 50 + p.buddy)}</span>`;
const chipOf = (c, cls = '') => `<span class="talk-chip ${cls}">${Art.chipFront(c, 90, false)}</span>`;
const dieOf = (f, cls = '') => `<span class="talk-die ${cls}"><span class="mini-face" style="background:${f.fill};border-color:${f.edge}"></span></span>`;
const money = (n) => `<span class="money">${Art.coin()}${String(Math.max(0, Math.trunc(Number(n)) || 0)).replace(/\B(?=(\d{3})+$)/g, "'")}</span>`;
const safe = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const current = () => game.players[game.turn];
const isMine = () => !online || current().id === online.me;
// Online, a game also ends when everyone else has left.
const ended = (g) => g.chips.every((c) => c.gone) || g.players.filter((p) => !p.left).length < 2;
const isOver = () => ended(game);

// Everything the screen shows between animations follows from the state alone.
function settle() {
  if (isOver()) return finish();
  if (!online) store.set(SAVE_KEY, game);
  phase = game.pending ? 'pick' : 'roll';
  $('#end-sheet').hidden = true;
  document.querySelectorAll('.player').forEach((el, i) => el.classList.toggle('active', i === game.turn));
  $('#board').classList.toggle('picking', phase === 'pick' && isMine());
  $('#dice').classList.toggle('ready', phase === 'roll' && isMine());

  const p = current();
  const who = safe(p.name);
  const name = `<b>${online && isMine() ? 'You' : who}</b>`;
  const color = DICE_FACES.find((f) => f.id === game.pending);
  if (color) {
    // The bar shows only whose turn it is; the dice already shows the colour to find.
    say(isMine() ? `Find a ${color.name} chip!` : `${who} is finding a ${color.name} chip`, name);
  } else {
    const text = online && isMine() ? (game.again ? 'You get to roll again!' : 'Your turn, tap the dice!')
      : online ? (game.again ? `${who} rolls again` : `It's ${who}'s turn`)
        : game.again ? `${who}, roll again!` : `${who}, tap the dice!`;
    say(text, name);
  }
  watchTurn();
}

/* ---------- Turn ---------- */

// The rules: the same action gives the same result on every phone.
function applyAction(g, act) {
  const s = JSON.parse(JSON.stringify(g));
  // The dice goes to the next player who is still in the game.
  const pass = () => {
    for (let k = 1; k <= s.players.length; k++) {
      const i = (s.turn + k) % s.players.length;
      if (!s.players[i].left) { s.turn = i; return; }
    }
  };
  s.again = false;
  // Online only: a player left for good, or didn't move for a long time.
  if (act.t === 'leave' || act.t === 'skip') {
    const p = s.players[act.who];
    if (!p || s.chips.every((c) => c.gone)) return s; // a finished game stays as it ended
    if (act.t === 'leave') p.left = true;
    else p.skips = (p.skips || 0) + 1;
    if (s.turn === act.who) { s.pending = null; pass(); }
    return s;
  }
  delete s.players[s.turn].skips; // they're back
  if (act.t === 'roll') {
    if (act.face === BLACK.id) pass();
    else s.pending = act.face;
  } else {
    const chip = s.chips[act.i];
    if (chip.color === s.pending) {
      chip.gone = true;
      s.players[s.turn].score++;
      s.again = true; // a correct guess keeps the turn: only a wrong chip or black passes the dice on
    } else {
      pass();
    }
    s.pending = null;
  }
  return s;
}

function act(a) {
  phase = 'busy';
  $('#board').classList.remove('picking');
  $('#dice').classList.remove('ready');
  const next = applyAction(game, a);
  if (online) {
    online.seq++;
    online.before = online.game ?? game;
    online.heardAt = Date.now();
    online.game = next;
    online.room.state(roomMessage(a, next));
  } else {
    store.set(SAVE_KEY, next); // saved now, so going home mid-animation can't undo a move
  }
  play(a, next);
}

// Queued so a message that arrives mid-animation waits its turn before changing the state.
function play(a, next) {
  const me = session;
  chain = chain.then(() => {
    if (me !== session) return null;
    const before = game;
    game = next;
    if (a.t === 'roll') return showRoll(a, before, me);
    if (a.t === 'pick') return showPick(a, before, me);
    return showNote(a, before, me);
  }).catch(console.error);
}

function spinTo(face) {
  const pose = CUBE[DICE_FACES.indexOf(face)];
  const spins = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1; // with Reduce Motion it just turns to the face
  cubeX = Math.ceil(cubeX / 360) * 360 + 720 * spins + pose.x;
  cubeY = Math.ceil(cubeY / 360) * 360 + 1080 * spins + pose.y;
  $('#cube').style.transform = `rotateX(${cubeX}deg) rotateY(${cubeY}deg)`;
}

function roll() {
  if (phase !== 'roll' || !isMine()) return;
  // A color with no chips left is rolled again, so nobody hunts for chips that don't exist.
  const left = new Set(game.chips.filter((c) => !c.gone).map((c) => c.color));
  const options = DICE_FACES.filter((f) => f === BLACK || left.has(f.id));
  act({ t: 'roll', face: options[Math.floor(Math.random() * options.length)].id });
}

function pick(el) {
  if (phase !== 'pick' || !isMine()) return;
  act({ t: 'pick', i: +el.dataset.i });
}

// Someone left or was skipped: say so, then carry on.
async function showNote(a, before, me) {
  if (me !== session) return;
  phase = 'busy';
  const p = before.players[a.who];
  renderPlayers();
  say(a.t === 'leave' ? `${safe(p.name)} left the game` : `${safe(p.name)} is away, so the next player goes`, faceOf(p), pic('wait', 'look'));
  await wait(1600);
  if (me === session) settle();
}

// Online: if the player whose turn it is doesn't move for a long time, the next players skip them, one after the other.
function watchTurn() {
  if (!online) return;
  clearTimeout(online.idle);
  if (online.status !== 'play' || isOver() || isMine()) return;
  const mine = online;
  const { seq } = online;
  const away = game.turn;
  const me = game.players.findIndex((p) => p.id === online.me);
  if (me < 0 || game.players[me].left) return;
  let rank = 0; // 1 for the next player, 2 for the one after
  for (let k = 1, i = away; k < game.players.length; k++) {
    i = (away + k) % game.players.length;
    if (game.players[i].left) continue;
    rank++;
    if (i === me) break;
  }
  const delay = (game.players[away].skips ? AWAY_AGAIN_MS : AWAY_MS) + (rank - 1) * 10000;
  const due = Date.now() + delay;
  mine.idle = setTimeout(() => {
    if (online !== mine || mine.seq !== seq || game.turn !== away || phase === 'busy') return;
    // Late means this phone was asleep: the news from while it slept comes first, so wait a full round again.
    if (Date.now() - due > 2000) return watchTurn();
    if (document.hidden || !mine.up) return watchTurn(); // can't tell who is away while this phone is offline
    act({ t: 'skip', who: away });
  }, delay);
}

async function showRoll(a, before, me) {
  if (me !== session) return;
  phase = 'busy';
  $('#dice').classList.remove('ready');
  say('Rolling…', faceOf(before.players[before.turn]), `<span class="mini-dice rolling">${COLORS.slice(0, 3).map((c) => dieOf(c)).join('')}</span>`);
  const face = DICE_FACES.find((f) => f.id === a.face);
  spinTo(face);
  await wait(1150);
  if (me !== session) return;
  if (face === BLACK) {
    say(`Black! ${safe(before.players[before.turn].name)} skips this round`, faceOf(before.players[before.turn]), `<span class="talk-poop">${Art.poop(false)}</span>`, dieOf(BLACK));
    plop();
    await wait(1900);
    if (me !== session) return;
  }
  settle();
}

async function showPick(a, before, me) {
  if (me !== session) return;
  phase = 'busy';
  $('#board').classList.remove('picking');
  const el = document.querySelector(`.slot[data-i="${a.i}"]`);
  if (!el) return settle();
  const chip = before.chips[a.i];
  const color = COLORS.find((c) => c.id === chip.color);
  const who = before.players[before.turn];
  el.classList.add('up');
  el.setAttribute('aria-label', `${color.name} chip`);
  await wait(520);
  if (me !== session) return;

  if (chip.color === before.pending) {
    say(`Yay! One point for ${safe(who.name)}`, faceOf(who), '<b class="yay">+1</b>', chipOf(color, 'got'));
    el.classList.add('match');
    bloom(a.i, color);
    await wait(750);
    if (me !== session) return;
    flyToPlayer(el, before.turn);
    await wait(620);
    if (me !== session) return;
    el.remove();
    if (!isOver()) await wait(250);
  } else {
    say(`Oops, that's ${color.name}. Remember it!`, pic('think', 'look'), chipOf(color, 'oops'));
    el.classList.add('miss');
    await wait(1500);
    if (me !== session) return;
    el.classList.remove('up', 'miss');
    el.setAttribute('aria-label', `Hidden chip ${a.i + 1}`);
    await wait(420);
  }
  if (me === session) settle();
}

// Black gets a big poop on the dice with little ones landing around it.
function plop() {
  const count = 6;
  const piece = (x, y, size, turn, delay, withFace = false) =>
    `<div class="bloom-flower" style="--x:${x}cqw;--y:${y}cqw;--s:${size}cqw;--r:${turn}deg;--d:${delay}ms">${Art.poop(withFace)}</div>`;
  const box = document.createElement('div');
  box.className = 'bloom stinky';
  box.style.left = '50%'; box.style.top = '50%';
  box.innerHTML = Array.from({ length: count }, (_, k) => {
    const a = (k / count) * Math.PI * 2 - Math.PI / 2;
    return piece((Math.cos(a) * 25).toFixed(1), (Math.sin(a) * 25).toFixed(1), 11 + (k % 2) * 3, ((k % 3) - 1) * 10, 120 + k * 55);
  }).join('') + piece(0, 0, 27, 0, 0, true);
  $('#chips').append(box);
  setTimeout(() => box.remove(), 1700);
}

// A ring of flowers opens around the scored chip, or clovers for green.
// It stays on the board while the chip flies off.
function bloom(i, color) {
  const lucky = color.id === 'mint';
  const friend = COLORS[(COLORS.indexOf(color) + 1) % COLORS.length];
  const count = 7;
  const box = document.createElement('div');
  box.className = lucky ? 'bloom lucky' : 'bloom';
  box.style.left = `${slots[i].x}%`;
  box.style.top = `${slots[i].y}%`;
  box.innerHTML = Array.from({ length: count }, (_, k) => {
    const a = (k / count) * Math.PI * 2 - Math.PI / 2;
    const reach = 11.5 + (k % 2) * 3;
    const small = lucky && k % 2;
    const size = lucky ? (small ? 6.5 : 13 + (k % 3)) : 9 + (k % 3) * 2;
    const turn = lucky ? ((k % 3) - 1) * 13 : k * 47; // clovers stay nearly upright
    const style = `--x:${(Math.cos(a) * reach).toFixed(1)}cqw;--y:${(Math.sin(a) * reach).toFixed(1)}cqw;` +
      `--s:${size}cqw;--r:${turn}deg;--d:${k * 45}ms`;
    const art = lucky ? (small ? Art.cloverling(500 + k) : Art.clover()) : Art.bloom(k % 2 ? friend : color);
    return `<div class="bloom-flower" style="${style}">${art}</div>`;
  }).join('');
  $('#chips').append(box);
  setTimeout(() => box.remove(), 1500);
}

function flyToPlayer(el, who) {
  const card = document.querySelector(`.player[data-i="${who}"]`);
  const from = el.getBoundingClientRect();
  const to = card.getBoundingClientRect();
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  el.style.zIndex = 20;
  el.animate(
    [{ translate: '-50% -50%', scale: 1, opacity: 1 },
     { translate: `calc(-50% + ${dx}px) calc(-50% + ${dy}px)`, scale: 0.35, opacity: 0.7 }],
    { duration: 580, easing: 'cubic-bezier(.5,0,.3,1)', fill: 'forwards' });
  setTimeout(() => {
    card.querySelector('.score').textContent = game.players[who]?.score ?? '';
    card.classList.remove('bump');
    void card.offsetWidth;
    card.classList.add('bump');
  }, 520);
}

function finish() {
  phase = 'idle';
  if (!online) store.del(SAVE_KEY);
  // Score cards can lag behind the last flying chip, so settle them before the sheet opens.
  game.players.forEach((p, i) => { document.querySelector(`.player[data-i="${i}"] .score`).textContent = p.score; });
  // Whoever left an online game can't win it.
  const still = game.players.filter((p) => !p.left);
  const top = Math.max(...still.map((p) => p.score));
  const winners = still.filter((p) => p.score === top);
  if (online) clearTimeout(online.idle);
  $('#winner-art').innerHTML = winners.map((p) => Art.buddy(BUDDIES[p.buddy], 50 + p.buddy, true)).join('');
  $('#winner-title').textContent = winners.length > 1 ? "It's a tie!" : `${winners[0].name} wins!`;
  $('#ranking').innerHTML = '';
  [...game.players].sort((a, b) => b.score - a.score).forEach((p) => {
    const li = document.createElement('li');
    li.innerHTML = `${Art.buddy(BUDDIES[p.buddy], 50 + p.buddy)}<span></span><b>${Number(p.score) || 0}</b>`;
    li.querySelector('span').textContent = p.name;
    li.classList.toggle('left', !!p.left);
    if (p.left) li.insertAdjacentHTML('beforeend', sr(' (left)'));
    $('#ranking').append(li);
  });
  $('#petals').innerHTML = Array.from({ length: 26 }, (_, i) => {
    const c = COLORS[i % COLORS.length];
    return `<span style="left:${(i * 37) % 100}%;animation-delay:${(i * 0.23) % 3}s;animation-duration:${3.4 + (i % 5) * 0.5}s">${Art.svg(100, Art.wash(50, 50, 46, c, 400 + i, 'flower'))}</span>`;
  }).join('');
  $('#refill').hidden = true;
  $('#waiting-host').innerHTML = `${pic('wait')}${sr('The host can start a new game.')}`;
  if (online && game.bet && online.counted !== game.id) {
    // Until everyone has reported their real balance, the losers count as poorer by the bet.
    online.counted = game.id;
    for (const p of online.lobby) if (!winners.some((w) => w.id === p.id)) p.balance = Math.max(0, p.balance - game.bet);
  }
  settleBet(winners);
  const canRestart = !online || online.host === online.me;
  $('#again').hidden = !canRestart;
  $('#waiting-host').hidden = canRestart;
  $('#end-sheet').hidden = false;
  $('#winner-title').focus(); // VoiceOver reads out who won
}

async function settleBet(winners) {
  const line = $('#bet-result');
  line.hidden = !online || !game.bet;
  if (line.hidden) return;
  line.textContent = 'Counting the bets…';
  const { id } = game;
  if (online.unchecked === id) {
    line.textContent = 'Your coins are counted when the others finish.';
    setTimeout(() => Account.refresh().then(() => { if (online?.counted === id) tellBalance(); }).catch(() => {}), 70000);
    return;
  }
  const report = () => Account.settle(id, winners.map((p) => p.id));
  try {
    await stakeAgreed(true); // in case the first try never got through
    // The server pays once two phones agree, or after a minute if nobody else reports (they left).
    let got = await report().catch(async () => { await wait(1500); return report(); });
    for (let i = 0; got.pending && i < 40; i++) {
      await wait(4000);
      got = await report().catch(() => got);
    }
    if (got.pending) throw new Error('no result yet');
    const { delta } = got;
    await Account.refresh().catch(() => {});
    if (online?.counted === id) tellBalance();
    if (game.id !== id) return;
    $('#refill').hidden = enoughMoney();
    line.innerHTML = delta > 0 ? `${pic('purse-full')}${sr('You won ')}<i class="up" aria-hidden="true">+</i>${money(delta)}`
      : delta < 0 ? `${pic('purse-empty')}${sr('You lost ')}<i aria-hidden="true">−</i>${money(-delta)}` : 'Nobody lost any coins';
  } catch (e) {
    if (game.id === id) line.textContent = e.message;
  }
}

/* ---------- Online rooms ---------- */

function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return [...bytes].map((b) => CODE_LETTERS[b % CODE_LETTERS.length]).join('');
}

const cleanCode = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
const enoughMoney = () => Account.balance >= MIN_BET;
// A random number per phone tells "back again" from "the same account on a second phone".
const device = store.get(DEVICE_KEY) || crypto.randomUUID();
store.set(DEVICE_KEY, device);
const seat = () => ({ id: Account.id, name: Account.name, balance: Account.balance, device });
const canPay = (p) => p.balance >= MIN_BET;

// Bets only what this phone agreed to in the lobby, and each game only once.
function stakeAgreed(again = false) {
  const o = online;
  if (!o || !game?.bet || !game.id) return Promise.resolve();
  const ok = game.bet === o.agreed && game.players.some((p) => p.id === o.me);
  if (!ok || (o.staked.has(game.id) && !again)) return Promise.resolve();
  o.staked.add(game.id);
  return Account.stake(game.id, game.bet).catch(() => {});
}

// Room messages come from other phones, so nothing in them is used until it has the right shape.
const ID = /^[a-z0-9_-]{3,10}$/;
const PLAYER_NAME = /^[A-Za-z0-9_-]{3,10}$/;
const CHIPS = COLORS.length * CHIPS_PER_COLOR;
const isInt = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const okBet = (b) => isInt(b, MIN_BET, 1e9) && b % BET_STEP === 0;
const okDevice = (d) => d === undefined || (typeof d === 'string' && d.length <= 64);
const okSeat = (p) => isObj(p) && ID.test(p.id) && PLAYER_NAME.test(p.name) && p.name.toLowerCase() === p.id && isInt(p.balance, 0, 1e12) && okDevice(p.device);
const gone = (g) => g.chips.filter((c) => c.gone).length;

function okGame(g) {
  if (!isObj(g) || typeof g.id !== 'string' || !/^[a-z0-9]{8,32}$/.test(g.id) || !okBet(g.bet)) return false;
  const ps = g.players;
  if (!Array.isArray(ps) || ps.length < 2 || ps.length > MAX_PLAYERS) return false;
  if (!ps.every((p) => isObj(p) && ID.test(p.id) && PLAYER_NAME.test(p.name) && isInt(p.buddy, 0, BUDDIES.length - 1) && isInt(p.score, 0, CHIPS)
    && (p.left === undefined || typeof p.left === 'boolean') && (p.skips === undefined || isInt(p.skips, 0, 1e6)))) return false;
  if (new Set(ps.map((p) => p.id)).size !== ps.length) return false;
  if (!Array.isArray(g.chips) || g.chips.length !== CHIPS || !g.chips.every((c) => isObj(c) && COLORS.some((k) => k.id === c.color) && typeof c.gone === 'boolean')) return false;
  if (COLORS.some((k) => g.chips.filter((c) => c.color === k.id).length !== CHIPS_PER_COLOR)) return false;
  if (!isInt(g.turn, 0, ps.length - 1) || typeof g.again !== 'boolean') return false;
  if (g.pending !== null && !COLORS.some((k) => k.id === g.pending)) return false;
  return ps.reduce((n, p) => n + p.score, 0) === gone(g); // every point is a chip taken off the board
}

function okAct(a, g) {
  if (a === null || a === undefined) return true;
  if (!isObj(a) || !g) return false;
  if (a.t === 'roll') return DICE_FACES.some((f) => f.id === a.face);
  if (a.t === 'pick') return isInt(a.i, 0, CHIPS - 1);
  if (a.t === 'leave' || a.t === 'skip') return isInt(a.who, 0, g.players.length - 1);
  return false;
}

function roomShape(m) {
  if (!isObj(m) || !isInt(m.seq, 1, 1e12) || !['lobby', 'play', 'closed'].includes(m.status)) return false;
  if (typeof m.host !== 'string' || !ID.test(m.host) || typeof m.by !== 'string' || !(m.by === '' || ID.test(m.by))) return false;
  if (!Array.isArray(m.lobby) || m.lobby.length > MAX_PLAYERS || !m.lobby.every(okSeat) || new Set(m.lobby.map((p) => p.id)).size !== m.lobby.length) return false;
  if (!okBet(m.bet)) return false;
  if (m.status === 'play' ? !okGame(m.game) : !(m.game === null || m.game === undefined || okGame(m.game))) return false;
  return okAct(m.act, m.game);
}

const askShape = (m) => isObj(m) && Number.isSafeInteger(m.at) && Math.abs(Date.now() - m.at) < 86400000
  && (m.t === 'leave' ? ID.test(m.id) : m.t === 'join' && okSeat(m));

// Same players, same board, and nothing taken back: what any later state of the same game looks like.
function sameGame(a, b) {
  return a.id === b.id && a.bet === b.bet && a.players.length === b.players.length
    && a.players.every((p, i) => { const q = b.players[i]; return q.id === p.id && q.name === p.name && q.buddy === p.buddy && q.score >= p.score && (!p.left || q.left); })
    && a.chips.every((c, i) => b.chips[i].color === c.color && (!c.gone || b.chips[i].gone));
}

// A phone only follows the rules: the host runs the lobby and starts games, a move comes from the player whose
// turn it is and gives exactly what the rules give, a goodbye comes from whoever leaves, and only a player
// who hasn't moved for a long time is skipped.
// A game this phone took without seeing every step (on joining, or after a gap) could have been made up by
// another phone, so this phone never reports a result for it: then the server can only pay if this player won.
function trusted(m, o) {
  const unchecked = () => { if (m.status === 'play') o.unchecked = m.game.id; return true; };
  if (o.status === 'joining') return m.status === 'play' || m.by === m.host ? unchecked() : false; // nothing to compare with yet
  if (m.seq > o.seq + 1000) return false; // a jump this big would freeze the room
  const oldHost = o.game?.players.find((p) => p.id === o.host);
  const hostLeft = m.status === 'play' && m.game.players.some((p) => p.id === o.host && p.left) && !oldHost?.left;
  if (m.host !== o.host && !(hostLeft && m.game.players.some((p) => p.id === m.host && !p.left))) return false;
  if (m.status !== 'play') return m.by === o.host;
  const prev = o.game;
  if (!prev || prev.id !== m.game.id) {
    // A new game: from the host, from scratch, with players from the lobby.
    const fresh = m.game.players.every((p) => p.score === 0 && !p.left && !p.skips) && gone(m.game) === 0 && m.game.turn === 0 && m.game.pending === null;
    if (m.by === o.host && fresh && m.game.players.every((p) => o.lobby.some((l) => l.id === p.id)) && !m.act) return true;
    // A game that started while this phone was away: taken unchecked, just after (re)connecting.
    return m.seq > o.seq + 1 && Date.now() - (o.freshAt ?? 0) < 15000 && unchecked();
  }
  if (!sameGame(prev, m.game)) return false;
  // Two phones can send the same number at once (see beats): the one that wins is checked against the state before.
  const from = m.seq === o.seq ? o.before : m.seq === o.seq + 1 ? prev : null;
  // After a gap the steps in between can't be checked, so a gap is only taken just after (re)connecting.
  if (!from) return Date.now() - (o.freshAt ?? 0) < 15000 && unchecked();
  if (!m.act || from.id !== m.game.id) return false;
  return legalMove(from, m, o);
}

function legalMove(prev, m, o) {
  const a = m.act;
  const turn = prev.players[prev.turn];
  if (a.t === 'roll' && (m.by !== turn.id || prev.pending !== null)) return false;
  if (a.t === 'pick' && (m.by !== turn.id || prev.pending === null || prev.chips[a.i].gone)) return false;
  if (a.t === 'leave' && m.by !== prev.players[a.who].id) return false;
  if (a.t === 'skip' && (a.who !== prev.turn || m.by === turn.id || Date.now() - (o.heardAt ?? 0) < (turn.skips ? AWAY_AGAIN_MS : AWAY_MS) - 5000)) return false;
  return JSON.stringify(applyAction(prev, a)) === JSON.stringify(m.game);
}

function roomMessage(a = null, g = game, o = online) {
  const { seq, status, host, lobby, bet, me } = o;
  Object.assign(o, { act: a, by: me });
  return { seq, status, host, lobby, bet, game: g, act: a, by: me };
}

// Two phones can send the same number at once, say a skip just as the slow player moves.
// Every phone keeps the same one of the two: a move beats a goodbye beats a skip, then the lower account id.
const weight = (a) => (!a ? 3 : a.t === 'leave' ? 1 : a.t === 'skip' ? 0 : 2);
function beats(msg, o) {
  if (msg.seq !== o.seq || msg.status !== 'play' || o.status !== 'play') return false;
  const d = weight(msg.act) - weight(o.act);
  return d ? d > 0 : String(msg.by ?? '') < String(o.by ?? '');
}

// The room only knows the balances players came in with, so everyone says when theirs has changed.
function tellBalance() {
  const mine = online.lobby.find((p) => p.id === online.me);
  if (!mine || !Account.signedIn) return;
  if (online.host !== online.me) return online.room?.ask({ t: 'join', ...seat(), at: Date.now() });
  if (mine.balance === Account.balance) return;
  mine.balance = Account.balance;
  online.bet = Math.min(online.bet, maxBet());
  if (online.status !== 'lobby') return; // goes out with the next round
  online.seq++;
  online.room.state(roomMessage());
  renderLobby();
}

function openOnline(code = '', error = '') {
  if (!Account.signedIn) return withAccount(() => openOnline(code, error), code);
  leaveRoom();
  $('#online-who').innerHTML = `<b>${safe(Account.name)}</b> ${money(Account.balance)}`;
  $('#join-code').value = code;
  $('#online-error').textContent = error;
  setOnlineBusy(false);
  show('online');
}

function setOnlineBusy(busy) {
  $('#create-room').disabled = busy;
  $('#join-room').disabled = busy;
}

function leaveRoom() {
  if (!online) return;
  clearTimeout(online.joinTimeout);
  clearTimeout(online.idle);
  clearInterval(online.joining);
  clearInterval(online.resend);
  online.room?.close();
  online = null;
  $('#net').hidden = true;
}

function forgetRoom() {
  store.del(ROOM_KEY);
  leaveRoom();
}

function failJoin(message, { keep = false } = {}) {
  session++; // a move that is still playing stops here
  const code = online?.code || '';
  if (keep) leaveRoom();
  else forgetRoom();
  openOnline(code, message);
}

async function connectRoom(code, secret, sig) {
  online = { code, secret, me: Account.id, host: null, seq: 0, status: 'joining', lobby: [], bet: MIN_BET, room: null, staked: new Set() };
  const mine = online;
  const room = await Net.open(secret, {
    onStatus: (up) => { mine.up = up; if (up) mine.freshAt = Date.now(); if (online === mine) showNet(up); },
    onState: (msg) => { if (online === mine) return onRoomState(msg); mine.leaving?.(msg); return false; },
    onAsk: (msg) => { if (online === mine) onRoomAsk(msg); },
  }, sig);
  if (online !== mine) { room.close(); return false; }
  online.room = room;
  // Anyone on the relay can wipe the room's saved state, so while the room is open the host sends it again now and then.
  // Leaving the room stops it (see leaveRoom); it also stops itself once this room is no longer the one in use.
  mine.resend = setInterval(() => {
    if (online !== mine) clearInterval(mine.resend);
    else if (mine.host === mine.me && mine.status !== 'closed') mine.room?.republish();
  }, 15000);
  return true;
}

let netTimer = 0;
function showNet(up) {
  clearTimeout(netTimer);
  if (up) $('#net').hidden = true;
  else netTimer = setTimeout(() => { if (online) $('#net').hidden = false; }, 1200);
}

async function createRoom() {
  if (!enoughMoney()) return openPurse();
  setOnlineBusy(true);
  try {
    let code = '';
    const sig = await Net.signer(null, () => Account.roomKeys(code));
    const made = await Account.openRoom(sig.pub);
    code = made.code;
    sig.keep(`${Account.id}:${code}`);
    if (!await connectRoom(code, made.secret, sig)) return;
    Object.assign(online, { host: online.me, status: 'lobby', seq: 1, lobby: [seat()], agreed: MIN_BET, heardAt: Date.now() });
    online.room.state(roomMessage());
    store.set(ROOM_KEY, { code });
    renderLobby();
  } catch (e) {
    failJoin(e.status ? e.message : "Couldn't connect. Check your internet and try again.");
  }
}

async function joinRoom(code = cleanCode($('#join-code').value)) {
  if (code.length !== CODE_LENGTH) {
    $('#online-error').textContent = `Room codes have ${CODE_LENGTH} characters.`;
    return;
  }
  // Going back to a game you're already in is always allowed, even with an empty purse.
  if (!enoughMoney() && store.get(ROOM_KEY)?.code !== code) return openPurse();
  setOnlineBusy(true);
  $('#online-error').textContent = 'Looking for the room…';
  try {
    // Every visit gets a fresh signing key, which the server writes down for the others to check.
    const sig = await Net.signer(`${Account.id}:${code}`, () => Account.roomKeys(code));
    const { secret } = await Account.joinRoom(code, sig.pub);
    sig.keep(`${Account.id}:${code}`);
    if (!await connectRoom(code, secret, sig)) return;
    // Asks at once instead of waiting for the relay's saved state, which anyone can wipe: the host answers with the room.
    askToJoin();
    online.joinTimeout = setTimeout(() => {
      if (online?.status === 'joining') failJoin("We couldn't find that room. Check the code.");
    }, 9000);
  } catch (e) {
    if (e.status === 404) return failJoin(e.message);
    failJoin(e.status ? e.message : "Couldn't connect. Check your internet and try again.", { keep: !e.status });
  }
}

function rejoinRoom() {
  const room = store.get(ROOM_KEY);
  if (!room) return;
  withAccount(() => {
    openOnline(room.code, 'Looking for the room…');
    joinRoom(room.code);
  }, room.code);
}

function askToJoin() {
  if (online.joining) return;
  const ask = () => online?.room?.ask({ t: 'join', ...seat(), at: Date.now() });
  ask();
  // The host may be away for a moment sharing the code, and asks aren't stored, so keep asking.
  online.joining = setInterval(ask, 1500);
}

function onRoomAsk(msg) {
  if (!askShape(msg)) return;
  if (online.host !== online.me) {
    // The host itself coming back (after a reload, say) gets the room from the next player.
    if (msg.t === 'join' && msg.id === online.host && online.lobby.find((p) => p.id !== online.host)?.id === online.me) online.room?.republish();
    return;
  }
  // Each player's asks count only when newer than the last one the host took, so an old one can't be sent again
  // to put someone in or out of the lobby.
  online.askAt ??= new Map();
  if (msg.at <= (online.askAt.get(msg.id) ?? 0)) return;
  online.askAt.set(msg.id, msg.at);
  const inLobby = online.status === 'lobby';
  const known = online.lobby.find((p) => p.id === msg.id);
  let changed = true;
  if (msg.t === 'join' && known) {
    const balance = Number(msg.balance) || 0;
    changed = balance !== known.balance;
    if (changed) {
      known.balance = balance;
      online.bet = Math.min(online.bet, maxBet());
    }
  } else if (msg.t === 'leave' && known) {
    online.lobby = online.lobby.filter((p) => p.id !== msg.id);
  } else if (msg.t === 'join' && inLobby && online.lobby.length < MAX_PLAYERS) {
    online.lobby.push({ id: msg.id, name: String(msg.name).slice(0, 10), balance: Number(msg.balance) || 0, device: msg.device });
    online.bet = Math.min(online.bet, maxBet());
  } else {
    changed = false;
  }
  if (changed && inLobby) { // out of the lobby, a change goes out with the next round
    online.seq++;
    online.room.state(roomMessage());
    renderLobby();
  } else if (msg.t === 'join') {
    // Nothing new to send, but the phone asking may not have the room: the relay's saved copy can be wiped by anyone.
    online.room?.republish();
  }
}

// Gives false when the message isn't taken, so the relay code doesn't send it on as the room's state.
function onRoomState(msg) {
  if (!roomShape(msg)) return false;
  if (msg.seq <= online.seq && online.status !== 'joining' && !beats(msg, online)) return false;
  if (!trusted(msg, online)) { console.warn('Ignored a room message that breaks the rules.'); return false; }
  const firstLook = online.status === 'joining';
  const next = msg.seq === online.seq + 1;
  const wasPlaying = online.status === 'play';
  // A move seen live restarts the clock for skipping; a state caught up on after a gap doesn't.
  const live = !firstLook && msg.seq === online.seq + 1;
  const before = msg.seq === online.seq ? online.before : online.game;
  Object.assign(online, { seq: msg.seq, status: msg.status, host: msg.host, lobby: msg.lobby, bet: msg.bet, game: msg.game, act: msg.act, by: msg.by, before, heardAt: live ? Date.now() : firstLook ? 0 : online.heardAt });
  if (msg.status === 'lobby') online.agreed = msg.bet; // the bet this player saw, and the only one their phone will bet
  clearTimeout(online.joinTimeout);

  if (msg.status === 'closed') {
    const mine = online;
    const me = session;
    // The last chip may still be flying here while the host has seen the result and left.
    chain.then(() => {
      if (online !== mine || me !== session) return;
      if ($('#end-sheet').hidden) return failJoin('The host closed the room.');
      forgetRoom(); // the result stays up
      $('#waiting-host').textContent = 'The host left the room.';
    });
    return;
  }

  const member = msg.lobby.find((p) => p.id === online.me);
  if (member && firstLook && msg.status === 'lobby' && member.device && member.device !== device) {
    return failJoin('This account is already in that room. Another player needs their own account.');
  }
  const current = member?.balance === Account.balance;
  if (member) {
    if (current || msg.status !== 'lobby' || msg.host === online.me) { // the host tells its balance itself (see tellBalance)
      clearInterval(online.joining);
      online.joining = null;
    }
    store.set(ROOM_KEY, { code: online.code });
  }

  if (msg.status === 'lobby') {
    if (wasPlaying) session++; // a last animation still running mustn't open the end screen over the lobby
    if (member) {
      renderLobby();
      if (!current && msg.host === online.me) tellBalance();
      else if (!current) askToJoin(); // with the new balance
    } else if (msg.lobby.length >= MAX_PLAYERS) failJoin('That room is full.');
    else { renderWaitingToJoin(); askToJoin(); }
    return;
  }

  if (!member) return failJoin(game && !enoughMoney() ? 'They started without you. Get more coins for the next room.' : 'That game has already started.');

  // The next action in line can be animated; after any gap, just redraw from the latest state.
  if (next && !firstLook && msg.act && game) {
    play(msg.act, msg.game);
  } else {
    game = msg.game;
    startBoard();
  }
}

function renderWaitingToJoin() {
  $('#online-error').textContent = 'Joining…';
}

// Nobody can be asked to bet more than the poorest player in the round has. Without coins you sit it out.
function maxBet() {
  const payers = online.lobby.filter(canPay);
  if (!payers.length) return MIN_BET;
  const poorest = Math.min(...payers.map((p) => p.balance));
  return Math.max(MIN_BET, Math.floor(poorest / BET_STEP) * BET_STEP);
}

function changeBet(by) {
  const bet = online.bet + by;
  if (online.host !== online.me || bet < MIN_BET || bet > maxBet()) return;
  online.bet = bet;
  online.agreed = bet;
  renderLobby();
  // Quick taps go out as one message; the relay stops delivering when it gets too many.
  const mine = online;
  clearTimeout(mine.betTimer);
  mine.betTimer = setTimeout(() => {
    if (online !== mine || mine.status !== 'lobby') return;
    mine.seq++;
    mine.room.state(roomMessage());
  }, 250);
}

function renderLobby() {
  $('#end-sheet').hidden = true;
  $('#room-code').textContent = online.code;
  const isHost = online.host === online.me;
  $('#lobby-list').innerHTML = '';
  online.lobby.forEach((p, i) => {
    const li = document.createElement('li');
    li.innerHTML = `${Art.buddy(BUDDIES[i], 50 + i)}<span></span>`;
    li.querySelector('span').textContent = p.name;
    li.classList.toggle('me', p.id === online.me);
    if (p.id === online.me) li.insertAdjacentHTML('beforeend', sr(' (you)'));
    if (!canPay(p)) li.insertAdjacentHTML('beforeend', `<small>${pic('purse-empty')}${sr('no coins')}</small>`);
    $('#lobby-list').append(li);
  });
  // Free seats show as sleeping places, so it's clear that friends can still join.
  for (let i = online.lobby.length; i < MAX_PLAYERS; i++) $('#lobby-list').insertAdjacentHTML('beforeend', `<li class="free" aria-hidden="true">${Art.buddy(BUDDIES[i], 50 + i)}</li>`);
  $('#bet-amount').innerHTML = money(online.bet);
  $('#bet-down').hidden = $('#bet-up').hidden = !isHost;
  $('#bet-down').disabled = online.bet <= MIN_BET;
  $('#bet-up').disabled = online.bet >= maxBet();
  $('#start-room').hidden = !isHost;
  // Whoever is out of coins doesn't hold up the others: with two who can pay, the round starts without them.
  const payers = online.lobby.filter(canPay);
  const hostPays = payers.some((p) => p.id === online.host);
  const broke = online.lobby.find((p) => !canPay(p));
  $('#start-room').disabled = payers.length < 2 || !hostPays;
  $('#start-room').innerHTML = online.lobby.length < 2 ? `${pic('wait')}${sr('Waiting for a friend…')}`
    : !hostPays ? `${pic('purse-empty')}${sr('You need coins')}`
      : payers.length < 2 ? `${pic('purse-empty')}${sr(`${safe(broke.name)} needs coins`)}<span aria-hidden="true">${safe(broke.name)}</span>` : `${pic('dice')}Start`;
  $('#lobby-refill').hidden = enoughMoney();
  const host = online.lobby.find((p) => p.id === online.host);
  $('#lobby-wait').hidden = isHost;
  $('#lobby-wait').innerHTML = `${pic('wait')}${sr(`Waiting for ${safe(host?.name || 'the host')} to start…`)}`;
  show('lobby');
}

// Straight into the next round if everyone is still there and can pay the same bet. Otherwise back to the lobby first.
function playAgainOnline() {
  // Straight into the next game only when the bet is the one everyone agreed to; a changed bet goes through the lobby.
  if (online.lobby.length > 1 && online.bet === online.agreed && online.lobby.every((p) => p.balance >= online.bet)) return startRoomGame();
  online.status = 'lobby';
  online.bet = Math.min(online.bet, maxBet());
  online.seq++;
  online.room.state(roomMessage(null, null));
  renderLobby();
}

// The server writes down who plays and for how much first, so nobody else can bet on the game or change the bet.
async function startRoomGame() {
  const mine = online;
  if (mine.starting) return;
  mine.starting = true;
  $('#start-room').disabled = true;
  const lobby = mine.lobby.filter(canPay);
  const players = lobby.map((p, i) => ({ id: p.id, name: p.name, buddy: i, score: 0 }));
  const next = { id: makeCode().toLowerCase() + Date.now().toString(36), bet: mine.bet, players, chips: dealChips(), turn: 0, pending: null, again: false };
  try {
    await Account.startGame(mine.code, next.id, next.bet, players.map((p) => p.id));
  } catch (e) {
    mine.starting = false;
    if (online !== mine) return;
    renderLobby();
    $('#lobby-wait').hidden = false;
    $('#lobby-wait').textContent = e.status === 400 ? 'Someone in this room is not who they say. Open a new room.' : e.message;
    if (!$('#end-sheet').hidden) $('#bet-result').textContent = e.message;
    return;
  }
  mine.starting = false;
  if (online !== mine || mine.status === 'closed') return;
  online.lobby = lobby;
  game = next;
  online.agreed = next.bet;
  online.heardAt = Date.now();
  online.status = 'play';
  online.seq++;
  online.game = game;
  online.room.state(roomMessage());
  startBoard();
}

// Home during a running online game leaves it for good. The others play on and the bet counts as lost.
function leaveGame() {
  if (!confirm(`Leave this game? You can't come back to it${(online.game || game).bet ? ', and your bet counts as lost' : ''}.`)) return;
  const mine = online;
  clearTimeout(mine.idle);
  clearInterval(mine.joining);
  clearInterval(mine.resend);
  store.del(ROOM_KEY);
  online = null;
  openMenu();
  // Moves that came in while the question was open are only read now, so the goodbye waits for them.
  // It goes out again on top of anything newer until the room shows this player gone.
  let tries = 0;
  const done = () => { mine.leaving = null; setTimeout(() => mine.room?.close(), 400); };
  mine.leaving = (msg) => {
    if (!roomShape(msg) || !trusted(msg, mine)) return;
    if (msg.seq > mine.seq || beats(msg, mine)) Object.assign(mine, { seq: msg.seq, status: msg.status, host: msg.host, lobby: msg.lobby, bet: msg.bet, game: msg.game, act: msg.act, by: msg.by });
  };
  const send = () => {
    const g = mine.game;
    const i = g ? g.players.findIndex((p) => p.id === mine.me) : -1;
    if (mine.status !== 'play' || i < 0 || g.players[i].left || ended(g) || tries++ >= 4) return done();
    const a = { t: 'leave', who: i };
    const next = applyAction(g, a);
    // If the host leaves, the next player still in the game takes over the room.
    if (mine.host === mine.me) mine.host = next.players.find((p) => !p.left)?.id ?? mine.host;
    mine.lobby = mine.lobby.filter((p) => p.id !== mine.me);
    mine.seq++;
    mine.game = next;
    mine.room.state(roomMessage(a, next, mine));
    // Leaving gives up the bet. Saying so to the server lets the others be paid as soon as they finish.
    if (next.bet && !mine.reported) {
      mine.reported = true;
      Account.forfeit(next.id).catch(() => {});
    }
    setTimeout(send, 2000);
  };
  setTimeout(send, 600);
}

async function shareRoom() {
  // Inside the iPhone app the page isn't on the web, so invites point to the website.
  const home = location.protocol === 'https:' ? `${location.origin}${location.pathname}` : Config.site;
  const url = `${home}#room=${online.code}`; // after #, so it never reaches a server or a link preview
  const text = `Play Memochie with me! Room code: ${online.code}`;
  try {
    if (navigator.share) await navigator.share({ title: 'Memochie', text, url });
    else {
      await navigator.clipboard.writeText(`${text}\n${url}`);
      $('#share-room span').textContent = 'Copied!';
      setTimeout(() => { $('#share-room span').textContent = 'Invite'; }, 1800);
    }
  } catch {} // closing the share sheet counts as an error; nothing to do
}

function leaveLobby() {
  clearInterval(online.joining);
  clearInterval(online.resend);
  clearTimeout(online.joinTimeout);
  clearTimeout(online.idle);
  if (online.host === online.me) {
    online.status = 'closed';
    online.seq++;
    online.room.state(roomMessage());
  } else {
    online.room.ask({ t: 'leave', id: online.me, at: Date.now() });
  }
  const left = online;
  // Give the goodbye a moment to go out before the connection closes.
  store.del(ROOM_KEY);
  setTimeout(() => left.room?.close(), 400);
  online = null;
  $('#net').hidden = true;
  openMenu();
}

/* ---------- How to play ---------- */

// Little looping scenes, drawn from the same pieces as the game.
function howArt(kind) {
  const [pink, yellow, green, , purple] = COLORS;
  const die = (f, withFace) => `<span class="mini-face" style="background:${f.fill};border-color:${f.edge}">${withFace ? Art.svg(100, Art.face(f.face, 50, 50, 56)) : ''}</span>`;
  const chip = (c, seed) => `<span class="mini-chip"><span class="mini-side back">${Art.chipBack(seed)}</span><span class="mini-side front">${Art.chipFront(c, seed + 1, false)}</span></span>`;
  switch (kind) {
    case 'roll': return `<span class="mini-dice">${die(pink, true)}${die(green, true)}${die(yellow, true)}</span>`;
    case 'match': return `<span class="mini-tag">${die(green)}</span>${chip(green, 70)}<b class="plus">+1</b>`;
    case 'miss': return `<span class="mini-tag">${die(green)}</span>${chip(purple, 80)}<span class="mini-think">${pic('think')}</span>`;
    case 'black': return `<span class="mini-dice still">${die(BLACK)}</span><span class="mini-poop">${Art.poop()}</span>`;
    case 'win': return `<span class="mini-winner">${pic('trophy')}</span>`;
    default: return `<span class="mini-treasure">${pic('treasure')}</span>`;
  }
}

// Sheets bloom open, and fold away again before they disappear.
function openSheet(sheet) {
  sheet.classList.remove('leaving');
  sheet.hidden = false;
  sheet.querySelector('h2')?.focus({ preventScroll: true }); // VoiceOver starts reading here
}

function closeSheet(sheet) {
  if (sheet.hidden || sheet.classList.contains('leaving')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { sheet.hidden = true; return; }
  sheet.classList.add('leaving');
  setTimeout(() => {
    if (!sheet.classList.contains('leaving')) return; // opened again meanwhile
    sheet.classList.remove('leaving');
    sheet.hidden = true;
  }, 340);
}

/* ---------- Wiring ---------- */

function init() {
  $('#hero').innerHTML = Art.hero();
  $('#name-art').innerHTML = Art.buddy(BUDDIES[0], 1, true);
  $('#board-art').innerHTML = Art.board(slots);
  $('#cube').innerHTML = DICE_FACES.map((f, i) => {
    const ink = f === BLACK ? '#fff4f7' : Art.INK;
    const art = Art.svg(100, Art.face(f === BLACK ? 'sleep' : f.face, 50, 50, 56, ink));
    return `<div class="dice-face" style="--side:${CUBE[i].side};background:${f.fill};border-color:${f.edge}">${art}</div>`;
  }).join('');

  document.querySelectorAll('.plus-coin').forEach((el) => { el.innerHTML = `+${Art.coin()}`; });
  countSlider();
  $('#play').addEventListener('click', newGame);
  $('#continue').addEventListener('click', () => {
    game = store.get(SAVE_KEY);
    if (game) startBoard();
  });
  $('#rejoin').addEventListener('click', rejoinRoom);
  $('#play-online').addEventListener('click', () => openOnline());
  $('#account-form').addEventListener('submit', (e) => { e.preventDefault(); enterAccount('login'); });
  $('#sign-up').addEventListener('click', () => enterAccount('register'));
  $('#account-back').addEventListener('click', openMenu);
  $('#use-password').addEventListener('click', () => { usePassword(true); accountMessage(''); $('#username').focus(); });
  $('#name-form').addEventListener('submit', (e) => { e.preventDefault(); saveName(); });
  $('#email-form').addEventListener('submit', (e) => { e.preventDefault(); sendCode(); });
  $('#resend-code').addEventListener('click', sendCode);
  $('#code-form').addEventListener('submit', (e) => { e.preventDefault(); checkCode(); });
  $('#email-code').addEventListener('input', () => { if ($('#email-code').value.replace(/\D/g, '').length === 6) checkCode(); });
  $('#email-back').addEventListener('click', leaveEmail);
  $('#name-back').addEventListener('click', openMenu);
  $('#watch-ad').addEventListener('click', watchAd);
  $('#purse-back').addEventListener('click', openMenu);
  $('#refill').addEventListener('click', openPurse);
  $('#lobby-refill').addEventListener('click', openPurse);
  $('#ad-privacy').addEventListener('click', () => Native.call('showAdPrivacy').catch(() => {}));
  renderProviders($('#account .providers'), SignIn.providers, 'Continue with');
  document.querySelectorAll('[data-money]').forEach((el) => { el.innerHTML = money(+el.dataset.money); });
  $('#sign-out').addEventListener('click', () => { Account.signOut(); leaveAccount(); });
  $('#delete-form').addEventListener('submit', (e) => { e.preventDefault(); deleteAccount(); });
  $('#sign-out-others').addEventListener('click', signOutOthers);
  $('#password-form').addEventListener('submit', (e) => { e.preventDefault(); changePassword(); });
  $('#me-back').addEventListener('click', openMenu);
  $('#bet-down').addEventListener('click', () => changeBet(-BET_STEP));
  $('#bet-up').addEventListener('click', () => changeBet(BET_STEP));
  $('#online-back').addEventListener('click', openMenu);
  $('#create-room').addEventListener('click', createRoom);
  $('#join-room').addEventListener('click', () => joinRoom());
  $('#join-code').addEventListener('input', (e) => { e.target.value = cleanCode(e.target.value); });
  $('#share-room').addEventListener('click', shareRoom);
  $('#start-room').addEventListener('click', startRoomGame);
  $('#leave-room').addEventListener('click', leaveLobby);
  document.querySelectorAll('.how-art').forEach((el) => { el.innerHTML = howArt(el.dataset.art); });
  $('#how-sheet').insertAdjacentHTML('afterbegin', `<div class="how-petals" aria-hidden="true">${Array.from({ length: 10 }, (_, i) =>
    `<span style="--a:${i * 36 + 8}deg;--i:${i}">${Art.curtainPetal(i % 2 ? { edge: '#ee7ba1', fill: '#fba6c0', light: '#ffc6d8' } : { edge: '#f58fb0', fill: '#ffc0d3', light: '#ffdce7' })}</span>`).join('')}</div>`);
  $('#how').addEventListener('click', () => openSheet($('#how-sheet')));
  $('[data-close]').addEventListener('click', () => closeSheet($('#how-sheet')));
  $('#how-sheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSheet(e.currentTarget); });
  $('#home').addEventListener('click', () => {
    const g = online?.game || game; // the room may be further along than the animation here
    if (online?.status === 'play' && g && !ended(g)) leaveGame();
    else openMenu();
  });
  $('#dice').addEventListener('click', roll);
  $('#chips').addEventListener('click', (e) => {
    const el = e.target.closest('.slot');
    if (el && !el.classList.contains('up')) pick(el);
  });
  $('#again').addEventListener('click', () => {
    if (online) playAgainOnline();
    else { setCount(game.players.length); newGame(); }
  });
  $('#to-menu').addEventListener('click', () => {
    if (online) leaveLobby();
    else openMenu();
  });

  openMenu();
  const back = SignIn.resume();
  if (back) finishSignIn(back);
  const invite = cleanCode(new URLSearchParams(location.hash.slice(1)).get('room') || new URLSearchParams(location.search).get('room') || '');
  if (invite) {
    history.replaceState(null, '', location.pathname);
    openOnline(invite);
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
}

init();
