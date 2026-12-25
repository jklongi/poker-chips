# Poker chip tracker

Simple web app for tracking chips and bets at a home poker game (like pokerchips.io).
No database: all rooms live in server memory and vanish on restart (or after 6h idle).

## Run locally
    npm install
    npm start            # http://localhost:3000   (PORT env var to change)

Open it on a phone on the same Wi‑Fi using the "on your network" URL printed at startup.
Note: the Screen Wake Lock API needs HTTPS (or localhost); over plain http the app falls back to a
hidden-video trick which works on most phones. Deployed over HTTPS it just works.

## How it works
- Host creates a table → gets a 4-letter code; others join with code + nickname. Refreshing rejoins automatically.
- Blinds are posted automatically; the dealer button rotates each hand.
- Buttons: Fold / Call (default when facing a bet) / Check, preset raises, slider + number input.
- Betting rounds advance automatically; side pots are computed. At showdown the host taps the winner(s).
- Host-only: deal, undo last step (↩), edit blinds/stacks/seat order, remove players, new game.

## Deploy (Aiven Apps / any Docker host)
Uses the included `Dockerfile`. The server listens on `$PORT` (default 3000) on 0.0.0.0, serves `/healthz`,
and uses WebSockets on the same port. Run a **single instance** – rooms are in memory.

## Tests
    npm test
