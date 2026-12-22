# App Store checklist

What is left before the game can go live, and what to answer in App Store Connect.

## Before the first upload

1. **Google sign-in.** In Google Cloud, make a project called Memory Chiess (its name shows on Google's sign-in page), then two OAuth clients with the scope `openid`:
   - Web application, with the redirect URI `https://marlonsteiner.github.io/memory-chiess/`
   - iOS, with the bundle ID below

   Put both IDs in `config.js` (`googleWeb`, `googleIos`) and in `server/lib/identity.js` (`audience` of google). Until then the Google button stays hidden.
2. **Email sign-in.** Make a free account at resend.com, add and verify a domain you own, and make an API key. Add `RESEND_API_KEY` and `MAIL_FROM` (for example `Memory Chiess <code@yourdomain>`) to the Vercel project `memory-chiess-accounts`, deploy, then set `email: true` in `config.js`. Until then the email button stays hidden.
3. **Apple sign-in.** Xcode adds the capability to the app when it signs it. For the website, make a Services ID (domain `marlonsteiner.github.io`, return URL as above) and put it in `config.js` (`appleWeb`) and `identity.js` (`audience` of apple).
4. **Apple key.** Apple requires that deleting an account also ends its Apple sign-in. In the developer account, make a key for Sign in with Apple and add `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_KEY` (the .p8 text) to the Vercel project `memory-chiess-accounts`. Do this before anyone signs in with Apple on the live server, TestFlight included. Then sign in with Apple once, delete that account, and check that the game is gone from Settings, Apple Account, Sign in with Apple, and that the Vercel logs show no `apple` error.
5. **Ads (required).** In AdMob, add the app and a Rewarded ad unit. Put their IDs in Xcode: App target, Build Settings, `ADMOB_APP_ID` and `ADMOB_REWARDED_UNIT`, **Release only**. Right now Release still has Google's sample app ID and no unit, and the app then turns ads off, so a player out of coins could never refill. Debug keeps Google's test ads, so never tap real ads on your own phone. Under Privacy & messaging, publish the European consent message. After archiving, open the archive's Info.plist and check that `GADApplicationIdentifier` doesn't start with `ca-app-pub-3940256099942544` and `RewardedAdUnit` isn't empty.
6. **Contact address (done).** contact@flowton.io is set in `config.js` (`support`). Make sure mail to it arrives. It shows on the privacy page (questions, deleting an account without the password) and as **Report an ad** on the refill screen, which Apple asks for (guideline 2.5.18). Use the same address on the support page.
7. **Database and cleanup.** Accounts live in the Supabase project `memory-chiess` (Singapore), schema `memory_chiess`, table `files`. Vercel Blob on the Hobby plan allowed about 2'000 writes a month and then locked the store for 30 days, which happened on 2026-12-16. The server logs in as `mc_server` through the session pooler (`DATABASE_URL` in the Vercel project). `CRON_SECRET` (any long random text) in the project lets the daily cleanup in `vercel.json` run; it also keeps the free database from pausing after a week without use.
   **Old accounts:** the accounts made before the move (about 60 files) are locked in the old Blob store `memory-chiess-accounts` until it unlocks around 2027-01-15. They were not copied: those players sign up again. Once it unlocks, empty it (`vercel blob empty-store store_7MOacZjElfbgcedr`) or delete it, since it still holds their names and old bet records.
8. **Server and website.** Deploy `server/`, then push.
9. **Bundle ID:** `io.github.marlonsteiner.memorychiess`. It can't change after the first upload.
10. In `app/`: `npm run sync`, `npm run open`, then Product, Archive, Distribute App. Every later upload needs a higher build number.

## Listing

- **Name:** Memory Chiess
- **Subtitle:** A cute color memory game
- **Category:** Games, Board (second: Casual)
- **Description:** Roll the dice, find a chip of that color, and remember where the others hide. Play with 2 to 4 friends on one iPhone or iPad at the table, or online from your own phones with a room code. Black skips your turn, a match blooms into flowers, and the most chips wins.
- **Keywords:** colors,dice,friends,party,cute,flower,chips,multiplayer,online,2 player,couples,pastel
- **Privacy policy URL:** https://marlonsteiner.github.io/memory-chiess/privacy.html
- **Support URL:** https://marlonsteiner.github.io/memory-chiess/privacy.html (it shows the contact address from step 6; Apple wants an easy way to reach you, and a GitHub page needs an account)
- **Screenshots:** `store-screenshots/` (iphone-* for the 6.9" iPhone slot, ipad-* for the 13" iPad slot)

## App privacy

**Linked to the user**, for **App Functionality**, not for tracking:

- Contact Info, Email Address (only for players who sign in with email; the server keeps it scrambled, Resend sends the code)
- Identifiers, User ID (the player name, and the scrambled Google or Apple ID)
- User Content, Gameplay Content (coins and bets)

**Google AdMob and its consent form** (taken from the privacy manifests of the Google Mobile Ads SDK 13.13 and UMP 3.1 that ship in the app; none of it is used for tracking, and the app never asks to track):

Linked to the user, for Third-Party Advertising, Developer's Advertising and Analytics:

- Identifiers, Device ID
- Location, Coarse Location (also App Functionality)
- Usage Data, Advertising Data
- Usage Data, Product Interaction (also App Functionality)

Not linked to the user:

- Diagnostics, Performance Data (Third-Party Advertising, Developer's Advertising, Analytics, App Functionality)
- Diagnostics, Other Diagnostic Data (Third-Party Advertising, Developer's Advertising, Analytics)
- Diagnostics, Crash Data (Analytics)

After archiving, open Xcode's Organizer, right-click the archive, Generate Privacy Report, and compare once. If Google updates the SDK, check again: https://developers.google.com/admob/ios/privacy/data-disclosure

The app doesn't ask to track, so there is no tracking pop-up.

## Age rating

- **Simulated Gambling: Frequent.** Every online game has a bet, even though the coins are play money. That makes the app **18+**. Answering "Infrequent" would give 13+, but wouldn't be true while every online game has one.
- **Advertising: Yes.** Everything else: None.

## Review notes

Record a short video on a real iPhone first (HochMund was rejected without one): start, a local game, sign in, an online game, the ad refill with all three ads, deleting the account. Create three reviewer accounts on the website. Bring the third one to 0 coins (lose a game at the highest bet against one of the others), so the reviewer can reach the refill. Then paste:

> Local games need no account: tap Local. Online play needs two players with different accounts: sign in with the first account below on this device, tap Online, then New room, then open https://marlonsteiner.github.io/memory-chiess/ in a browser, sign in with the second account and join with the room code. The coins are play money and can't be bought, paid out or traded. When a player has fewer than 1'000 coins, three optional rewarded ads (Google AdMob) refill them. To see the refill, sign in with the third account, which has no coins, and tap its coin count on the start screen. AdMob only serves real ads once the app is live and linked in AdMob, so during review an ad may not load; the attached video shows the refill working. Ads can be reported with Report an ad on that screen or with the ad's own info button. The app doesn't track and doesn't ask to. Account deletion: tap your name on the start screen.
>
> First account: … Password: …
> Second account: … Password: …
> Third account (0 coins): … Password: …

## Encryption question

The app only uses standard encryption (HTTPS, and AES through the system's WebCrypto), which is exempt. `ITSAppUsesNonExemptEncryption` is set to false, so App Store Connect won't ask.

## After approval

1. Put the App Store link in `config.js` (`appStore`) and push, so the website's refill screen points to the app.
2. Link the app in AdMob (Apps, App settings, Add store), so ads fill fully. Optionally publish `app-ads.txt` on your website.
3. Later: online rooms run on HiveMQ's free public relay, which has no uptime promise. A free private one (HiveMQ Cloud or EMQX Serverless) only needs the address in `net.js`.
