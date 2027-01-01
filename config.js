// Public settings. The IDs are public by design; a button stays hidden until its ID is filled in.
// The same IDs go into server/lib/identity.js. app/STORE.md says where each one comes from.
const Config = {
  api: 'https://memory-chiess-accounts.vercel.app/api/account',
  site: 'https://marlonsteiner.github.io/memory-chiess/',
  appStore: '', // the App Store link, once the app is live
  support: 'contact@flowton.io', // the email address players can write to (ad reports, deleting an account without the password)
  googleWeb: '', // Google Cloud, OAuth client of type "Web application"
  googleIos: '', // Google Cloud, OAuth client of type "iOS"
  appleWeb: '', // Apple Developer, a Services ID
  email: true, // the server sends sign-in codes (RESEND_API_KEY, MAIL_FROM and FINGERPRINT_KEY on Vercel)
  native: !!window.Capacitor?.isNativePlatform?.(), // true inside the iPhone and iPad app
};

// The app's own Swift code (app/native): Apple and Google sign-in, and the ads.
const Native = { call: (method, options = {}) => window.Capacitor.nativePromise('ChiessNative', method, options) };
