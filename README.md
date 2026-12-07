# Tahmin Ligi

A Süper Lig 2026–27 and Champions League score-prediction league for four friends, as a phone-friendly
web app (Turkish). Players sign in with their name and a 4-digit PIN, predict scores, pick joker matches, and follow live tables, team pages and match pages.

## How it works

| Piece | Files | What it does |
| --- | --- | --- |
| Page | `index.html`, `sw.js`, `manifest.webmanifest`, `icons/` | The whole app, served by GitHub Pages from the repository root; installable on a phone's home screen. |
| Database | `schema.sql`, `push.sql`, `live-sync.sql` (Supabase) | Tables and the functions the page calls. PINs, prediction locks and hiding others' picks are enforced here. |
| Scores and fixtures | `sync.mjs`, `.github/workflows/sync.yml` | GitHub Actions, every 10 minutes 09:00–22:59 UTC: ESPN fixtures, scores, Champions League table, team ids. |
| Live scores | `live-sync.sql` | Supabase Cron, every 30 seconds while a match is on. |
| Notifications and Bzzoiro data | `push.sql`, `supabase/functions/push-reminders/index.ts` | Supabase Cron every 5 minutes calls the Edge Function when something is due: pre-match reminders, the weekly summary, and injuries, lineups, ratings, market values and stats from [Bzzoiro](https://sports.bzzoiro.com) (every 6 hours, every 5 minutes around kickoff). |

Predictions lock per match day (Istanbul date) at that day's first kickoff.

## Setup and secrets

1. **Supabase SQL Editor:** run `schema.sql`, `live-sync.sql` and `push.sql` (each can be run again
   safely after a change).
2. **Edge Function:** Edge Functions > Deploy a new function > Via Editor, name it `push-reminders`, paste
   `supabase/functions/push-reminders/index.ts`, deploy, and turn **off** "Verify JWT" in its settings.
3. **Secrets:**
   - GitHub repository secret `SUPABASE_SECRET_KEY` (for `sync.mjs`).
   - Edge Function secrets `VAPID_PRIVATE_KEY` (push notifications) and `BZZOIRO_KEY` (free Bzzoiro key).
   - The public halves (Supabase publishable key, VAPID public key) are in `index.html` and the Edge Function.
     Private keys and player PINs never go in this repository.

## Things to know

- Supabase gave the Edge Function the address `quick-processor`, not its name; `push_tick()` in
  `push.sql` must use the address shown on the function's Overview page.
- The weekly summary in the Edge Function has a copy of the page's scoring (including jokers): change
  both together.
- `sw.js` must not cache team logos (iPhone Safari then fails to show them) or Supabase data.
- Bzzoiro's free tier allows 7,500 requests a day; a full refresh uses about 100.
- Club logos are loaded from ESPN, not stored here (they are the clubs' trademarks).
- A forgotten PIN can only be reset in Supabase.

## Scoring

Each match has pools split equally between the players who got that category right (judged from the
predicted score). From Süper Lig week 13 (and Champions League matches played after week 12): exact score
250, winner (home/away/draw) 200, both teams to score (yes or no) 100, over/under 2.5 goals 100.
Weeks 1–12 used exact 250, winner 200, both teams to score 150.

From week 14 each player picks one Süper Lig match a week as their joker, and from December 2026 also one
match on each Champions League day; their own points from it count double. The pick stays hidden from the
others until that match's day locks.

Weeks are ranked in two-week periods (12–13, 14–15, …). Champions League matches count in the Süper Lig
week that follows them.
