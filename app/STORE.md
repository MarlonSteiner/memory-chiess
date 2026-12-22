# App Store checklist

What is left before the game can go live, and what to answer in App Store Connect.

## Before the first upload

1. **Google sign-in.** In Google Cloud, make a project called Memory Chiess (its name shows on Google's sign-in page), then two OAuth clients with the scope `openid`:
   - Web application, with the redirect URI `https://marlonsteiner.github.io/memory-chiess/`
   - iOS, with the bundle ID below

   Put both IDs in `config.js` (`googleWeb`, `googleIos`) and in `server/lib/identity.js` (`audience` of google). Until then the Google button stays hidden.
2. **Email sign-in.** Make a free account at resend.com, add and verify a domain you own, and make an API key. Add `RESEND_API_KEY` and `MAIL_FROM` (for example `Memory Chiess <code@yourdomain>`) to the Vercel project `memory-chiess-accounts`, deploy, then set `email: true` in `config.js`. Until then the email button stays hidden.
3. **Apple sign-in.** Xcode adds the capability to the app when it signs it. For the website, make a Services ID (domain `marlonsteiner.github.io`, return URL as above) and put it in `config.js` (`appleWeb`) and `identity.js` (`audience` of apple).
4. **Apple key.** Apple requires that deleting an account also ends its Apple sign-in. In the developer account, make a key for Sign in with Apple and add `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_KEY` (the .p8 text) to the Vercel project `memory-chiess-accounts`.
5. **Ads.** In AdMob, add the app and a Rewarded ad unit. Put their IDs in Xcode: App target, Build Settings, `ADMOB_APP_ID` and `ADMOB_REWARDED_UNIT`, **Release only**. Debug keeps Google's test ads, so never tap real ads on your own phone. Without a real ad unit a release build has no ads. Under Privacy & messaging, publish the European consent message.
6. **Server and website.** Deploy `server/`, then push. A day later, clear `stakes/` and `games/` from before the deploy in the Blob store: those old bet records still carry player names.
7. **Bundle ID:** `io.github.marlonsteiner.memorychiess`. It can't change after the first upload.
8. In `app/`: `npm run sync`, `npm run open`, then Product, Archive, Distribute App. Every later upload needs a higher build number.

## Listing

- **Name:** Memory Chiess
- **Subtitle:** A cute color memory game
- **Category:** Games, Board (second: Casual)
- **Description:** Roll the dice, find a chip of that color, and remember where the others hide. Play with 2 to 4 friends on one iPhone or iPad at the table, or online from your own phones with a room code. Black skips your turn, a match blooms into flowers, and the most chips wins.
- **Keywords:** colors,dice,friends,party,cute,flower,chips,multiplayer,online,2 player,couples,pastel
- **Privacy policy URL:** https://marlonsteiner.github.io/memory-chiess/privacy.html
- **Support URL:** https://github.com/MarlonSteiner/memory-chiess/issues
- **Screenshots:** `store-screenshots/` (iphone-* for the 6.9" iPhone slot, ipad-* for the 13" iPad slot)

## App privacy

**Linked to the user**, for **App Functionality**, not for tracking:

- Contact Info, Email Address (only for players who sign in with email; the server keeps it scrambled, Resend sends the code)
- Identifiers, User ID (the player name, and the scrambled Google or Apple ID)
- User Content, Gameplay Content (coins and bets)

**Not linked to the user**, for **Third-Party Advertising**, not for tracking (AdMob, non-personalized ads only):

- Identifiers, Device ID
- Usage Data, Product Interaction and Advertising Data
- Diagnostics, Crash Data and Performance Data
- Location, Coarse Location (from the IP address)

Compare with Google's current list for the Mobile Ads SDK before sending: https://developers.google.com/admob/ios/privacy/data-disclosure

The app doesn't ask to track, so there is no tracking pop-up.

## Age rating

- **Simulated Gambling: Frequent.** Every online game has a bet, even though the coins are play money. That makes the app **18+**. Answering "Infrequent" would give 13+, but wouldn't be true while every online game has one.
- **Advertising: Yes.** Everything else: None.

## Review notes

Record a short video on a real iPhone first (HochMund was rejected without one): start, a local game, sign in, an online game, the ad refill, deleting the account. Create two reviewer accounts on the website, then paste:

> Local games need no account: tap Local. Online play needs two players with different accounts: sign in with the first account below on this device and tap Create a room, then open https://marlonsteiner.github.io/memory-chiess/ in a browser, sign in with the second account and join with the room code. The coins are play money and can't be bought, paid out or traded. When a player has fewer than 1'000 coins, three optional rewarded ads (Google AdMob) refill them. Account deletion: tap your name on the start screen.
>
> First account: … Password: …
> Second account: … Password: …

## Encryption question

The app only uses standard encryption (HTTPS, and AES through the system's WebCrypto), which is exempt. `ITSAppUsesNonExemptEncryption` is set to false, so App Store Connect won't ask.
