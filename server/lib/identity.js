// Sign in with Google and Apple. Phones send the ID token they got; this checks who really signed it.
import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify } from 'jose';

// Public by design. The game's own IDs: a token made for any other app is refused.
// Empty until they exist (see app/STORE.md). Google has one ID for the website and one for the app.
const PROVIDERS = {
  google: {
    keys: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')),
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: [],
  },
  apple: {
    keys: createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys')),
    issuer: ['https://appleid.apple.com'],
    audience: ['io.github.marlonsteiner.memorychiess'],
  },
};

const APPLE = 'https://appleid.apple.com';
const post = (path, fields) => fetch(APPLE + path, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(8000) });

// Apple wants its sign-ins ended when an account is deleted. That needs the key from the developer account.
async function appleSecret(client) {
  const { APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_KEY } = process.env;
  if (!APPLE_TEAM_ID || !APPLE_KEY_ID || !APPLE_KEY) {
    console.error('apple: APPLE_TEAM_ID, APPLE_KEY_ID or APPLE_KEY is missing, so Apple sign-ins can\'t be ended on delete');
    return null;
  }
  return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: APPLE_KEY_ID })
    .setIssuer(APPLE_TEAM_ID).setSubject(client).setAudience(APPLE).setIssuedAt().setExpirationTime('5m')
    .sign(await importPKCS8(APPLE_KEY.replace(/\\n/g, '\n'), 'ES256'));
}

export const identity = {
  // Returns { sub, client }, or null when the token isn't good.
  async verify(provider, token, providers = PROVIDERS) {
    const p = Object.hasOwn(providers, provider) ? providers[provider] : null;
    if (!p?.audience.length || typeof token !== 'string' || token.length > 4096) return null;
    try {
      const { payload } = await jwtVerify(token, p.keys, { issuer: p.issuer, audience: p.audience, algorithms: ['RS256'], requiredClaims: ['exp', 'sub'], clockTolerance: 60 });
      return { sub: payload.sub, client: payload.aud };
    } catch (e) {
      // Forged, expired, for another app, or not a token at all. Only a failure to reach the provider's keys is ours.
      if (e.code === 'ERR_JWKS_TIMEOUT' || !e.code?.startsWith('ERR_J')) throw e;
      return null;
    }
  },

  // Trades Apple's one-time code for the token that can end the sign-in later. Never blocks signing in.
  async keep(code, client, redirect) {
    try {
      const secret = typeof code === 'string' && await appleSecret(client);
      if (!secret) return null;
      const res = await post('/auth/token', { client_id: client, client_secret: secret, code, grant_type: 'authorization_code', ...(redirect && { redirect_uri: redirect }) });
      const { refresh_token: refresh, error } = await res.json().catch(() => ({}));
      if (!res.ok || !refresh) console.error('apple keep', res.status, error ?? 'no refresh token');
      return refresh ? { refresh, client } : null;
    } catch (e) {
      console.error('apple keep', e.message);
      return null;
    }
  },

  async revoke({ refresh, client }) {
    const secret = await appleSecret(client);
    if (!secret) return;
    const res = await post('/auth/revoke', { client_id: client, client_secret: secret, token: refresh, token_type_hint: 'refresh_token' });
    if (!res.ok) throw new Error(`revoke answered ${res.status}`);
  },
};
