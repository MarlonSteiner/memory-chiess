# Memochie

Fun color memory game for 2 to 4 players that you can play with friends at the table or long distance.

[![Play Memochie](https://img.shields.io/badge/%E2%96%B6%20Play-Memochie-f0729c?style=for-the-badge)](https://marlonsteiner.github.io/memory-chiess/)

<p align="center">
  <img src="https://raw.githubusercontent.com/MarlonSteiner/memory-chiess/main/docs/gameplay.gif" width="380" alt="Rolling the dice, finding a matching chip and scoring a point">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/MarlonSteiner/memory-chiess/main/docs/home-screen.png" width="390" alt="Menu with player count, Local and Online">
  <img src="https://raw.githubusercontent.com/MarlonSteiner/memory-chiess/main/docs/online.png" width="270" alt="Online: create a room or join with a code">
</p>

Play on one iPhone or iPad passed around the table, or online from separate phones. To install it, open the link in Safari, tap Share, then Add to Home Screen. It works offline after the first visit.

## Rules

1. Roll the dice: five colors, and a sixth black side that ends your turn.
2. Tap one hidden chip on the round board. If it matches the dice, you keep it for one point and roll again.
3. If it doesn't match, it hides again in the same spot and your turn ends.
4. When all 20 chips are gone, the most points wins.

A color with no chips left is rolled again.

## Online

Tap Online, create a room and share the 5-letter code or invite link. Up to 4 players join from their own phones, and the host starts the game. If a phone locks or the app closes, tap Rejoin room on the menu.

Online play needs an account: continue with Google, Apple or email (a six-digit code), or use a name and password. New players get 100'000 coins of play money. The host picks the bet in the lobby, from 1'000 up in steps of 500, and never above what the poorest player has. Winners share all the bets. A game that isn't finished costs nobody anything. Out of coins? In the iPhone app, three short ads fill the purse again.

Phones connect through HiveMQ's free public MQTT relay, so there is no server to run. Room data is encrypted with a long secret that the accounts server gives only to signed-in players with the room code, and rooms disappear from the relay after a day. The relay has no uptime guarantee; swapping it means changing `net.js`.

## Accounts server

`server/` is a small Vercel function that keeps accounts and balances in a Postgres table at Supabase, reachable only by the server's own database login (`DATABASE_URL`). Passwords are stored as scrypt hashes, Google and Apple sign-ins as a keyed scramble (HMAC with `FINGERPRINT_KEY`) of the ID number, and email sign-ins as a keyed scramble of the address, never the address itself. The codes go out through Resend. A daily cleanup (`api/cleanup.js`) removes old counters, codes, rooms and bets, and accounts nobody used for two years. `npm test` checks the rules; `npm run local` runs the whole game on your computer with pretend sign-ins and nothing saved (with `DATABASE_URL` set it uses the database's test table instead, and `node --test test/store.test.js` checks the store there). The result of a game is reported by the players' phones, so a player could fake a win against the people in their own game, but nobody can be charged for a game they didn't join.

## iPhone app

`app/` wraps the same web files in an iOS app with Capacitor, so the website and the app share one codebase. Edit the web files at the top level, then:

```bash
cd app && npm install && ./build-sim.sh
```

That copies the web files into the app, builds it and opens it in the iPhone Simulator. `app/native` holds the few Swift parts: Apple and Google sign-in, and the ads. `npm run open` opens the project in Xcode. [app/STORE.md](app/STORE.md) lists what to fill in on App Store Connect. Updates to the website go live on push; the App Store version only changes when a new build is submitted.

## Run locally

```bash
python3 -m http.server 4180
```

Plain HTML, CSS and JavaScript, no build step. All the art is SVG, in `art.js` and `drawings.js` (the characters, from `docs/art`).

## Privacy, terms and licenses

[privacy.html](privacy.html) is the privacy policy, [terms.html](terms.html) the terms of use, and [licenses.html](licenses.html) lists the third-party code the website and app bundle (MQTT.js in `vendor/`, Capacitor and the Google ads SDKs in the app). Update them when the game starts handling data differently or bundles new code.
