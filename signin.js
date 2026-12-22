// Continue with Google or Apple. The app opens the phone's own sign-in sheet. The website sends the player
// to Google or Apple and back again, so no outside script ever runs in the game.
const SignIn = (() => {
  const KEY = 'memory-chiess:signin';
  const WEB = {
    google: { url: 'https://accounts.google.com/o/oauth2/v2/auth', client: Config.googleWeb, type: 'id_token', extra: { scope: 'openid', prompt: 'select_account' } },
    apple: { url: 'https://appleid.apple.com/auth/authorize', client: Config.appleWeb, type: 'code id_token', extra: { response_mode: 'fragment' } },
  };
  const FAILED = "That sign-in didn't work. Try again.";
  const home = () => new URL('./', location.href.split(/[?#]/)[0]).href;
  const random = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const claims = (token) => JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));

  // Email works the same everywhere: the server sends a code (see emailCode in game.js).
  const providers = [...(Config.native
    ? ['apple', ...(Config.googleIos ? ['google'] : [])]
    : ['google', 'apple'].filter((p) => WEB[p].client)), ...(Config.email ? ['email'] : [])];

  // In the app this gives { provider, idToken, code }, or null if the player closed the sheet.
  // On the website the page leaves, and resume() picks up from here when it comes back.
  async function start(provider, then) {
    if (Config.native) {
      const got = await Native.call(provider === 'apple' ? 'signInWithApple' : 'signInWithGoogle', { clientId: Config.googleIos })
        .catch(() => { throw new Error(FAILED); });
      return got?.idToken ? { provider, ...got } : null;
    }
    const p = WEB[provider];
    const trip = { provider, state: random(), nonce: random(), then };
    sessionStorage.setItem(KEY, JSON.stringify(trip));
    location.assign(`${p.url}?${new URLSearchParams({ client_id: p.client, redirect_uri: home(), response_type: p.type, state: trip.state, nonce: trip.nonce, ...p.extra })}`);
    return null;
  }

  // Back from Google or Apple? Gives { then, proof } or { then, error }; null on a normal visit.
  function resume() {
    const back = new URLSearchParams(location.hash.slice(1));
    if (!back.has('state')) return null;
    history.replaceState(null, '', location.pathname);
    let trip = null;
    try { trip = JSON.parse(sessionStorage.getItem(KEY)); } catch {}
    sessionStorage.removeItem(KEY);
    if (!trip || trip.state !== back.get('state')) return null; // not a sign-in this page started
    const idToken = back.get('id_token');
    if (!idToken) return { then: trip.then, error: /denied|cancel/.test(back.get('error')) ? '' : FAILED };
    try {
      if (claims(idToken).nonce !== trip.nonce) throw new Error();
    } catch {
      return { then: trip.then, error: FAILED };
    }
    return { then: trip.then, proof: { provider: trip.provider, idToken, code: back.get('code') || undefined, redirect: home() } };
  }

  return { providers, start, resume };
})();
