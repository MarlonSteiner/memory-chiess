# App Store checklist

What App Store Connect asks for, and what to answer.

## Before the first upload

1. Join the Apple Developer Program (developer.apple.com, as an individual).
2. In Xcode (`npm run open`), select the App target → Signing & Capabilities → pick your team.
3. Product → Archive, then Distribute App → App Store Connect.

## Listing

- **Name:** Memory Chiess
- **Subtitle:** A cute color memory game
- **Category:** Games → Board (second: Family)
- **Description:** Roll the dice, find a chip of that color, and remember where the others hide. Play with 2 to 4 friends on one iPhone or iPad at the table, or online from your own phones with a room code. Black skips your turn, a match blooms into flowers, and the most chips wins.
- **Keywords:** memory,colors,dice,board game,family,party,friends,kids,cute,multiplayer
- **Privacy policy URL:** https://marlonsteiner.github.io/memory-chiess/privacy.html
- **Support URL:** https://github.com/MarlonSteiner/memory-chiess/issues
- **Screenshots:** `store-screenshots/` (iphone-* for the 6.9" iPhone slot, ipad-* for the 13" iPad slot)

## App privacy

Data collected, all **linked to the user**, used for **App Functionality** only, **not** used for tracking:

- Identifiers → User ID (the username)
- User Content → Gameplay Content (play-money balance and bets)

## Age rating

Answer "Simulated Gambling" with how often it happens (every online game has a bet). Everything else is None. Apple works out the rating.

## Review notes

Create a reviewer account yourself on the website, then paste:

> Local games need no account: tap Local. Online play needs an account and a second player; use the account below on this device and the website (https://marlonsteiner.github.io/memory-chiess/) as the second player, or create a second account there. The money is play money and can't be bought or paid out. Account deletion: Account on the start screen.
>
> Username: … Password: …

## Encryption question

The app encrypts online room messages with standard AES through the system's WebCrypto. That counts as encryption, and it qualifies for the standard exemption. Answer accordingly when App Store Connect asks.
