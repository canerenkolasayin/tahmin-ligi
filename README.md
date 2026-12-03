# Tahmin Ligi

A Süper Lig 2026–27 score-prediction league for four friends.

- **Page:** `index.html`, served by GitHub Pages from the repository root. Players pick their name and enter a 4-digit PIN.
  A signed-in player can choose a new PIN with "PIN'i değiştir" next to their name (current PIN, then the new one
  twice). A forgotten PIN can only be reset in Supabase.
- **Data:** Supabase. `schema.sql` creates the tables and the four functions the page calls
  (`get_state`, `login`, `save_picks`, `change_pin`). PINs are checked in the database. Each match day
  (Istanbul date) locks at that day's first kickoff, so a week played over 2–4 days locks day by day:
  no prediction for that day's matches can be changed after that, and only then are other players'
  predictions for them returned (`_match_locked` in `schema.sql`).
- **Scores:** `.github/workflows/sync.yml` runs `sync.mjs` every 10 minutes (09:00–22:59 UTC).
  It reads ESPN's public Süper Lig and Champions League scoreboards (plus the Champions League table)
  and upserts them into Supabase. It needs the repository secret `SUPABASE_SECRET_KEY`.
- **Live scores:** `live-sync.sql` sets up Supabase Cron to call ESPN every 30 seconds while a match
  is on and update scores in the database. GitHub's schedule is too unreliable for live scores, so the
  GitHub sync is only used for fixtures and week numbers.
- **Champions League:** the "Şampiyonlar Ligi Tahmin" tab shows every match. "Canlı tablo" and
  "Liglerin Puan Tablosu" each have a Süper Lig / Şampiyonlar Ligi toggle: Canlı tablo shows everyone's
  picks and points in the same table for both (a Süper Lig week or a Champions League matchday), and
  Liglerin Puan Tablosu the league tables.
  Every match is predicted; they score like Süper Lig matches and count in the main Puan Tablosu.
  Each day (Istanbul date) locks at that day's first kickoff. Turkish teams' matches are highlighted.

- **Phone app:** the site is a home-screen web app. On an iPhone, open it in Safari, tap Share, then
  "Add to Home Screen" (Turkish: "Ana Ekrana Ekle"). `manifest.webmanifest` and `icons/` give it its name,
  icon and colours; `sw.js` lets it open instantly and offline (the page is always fetched fresh when
  online, Supabase data is never cached). The page also keeps the last loaded data on the phone, so it
  shows the latest known scores straight away. The icon (a football under a floodlight with a cyan "?")
  was drawn as SVG and exported to PNG; to change it, replace the PNGs in `icons/` (180, 192 and 512 px,
  a 512 px maskable version with the artwork at 80% size, and a 32 px favicon).

- **Maç Öncesi Bildirimler:** a signed-in player can turn reminders on or off with the
  "Maç Öncesi Bildirimler" button next to their name (on an iPhone this only works in the home-screen app).
  When a match day (Süper Lig or Champions League) locks within 2 hours and the player still has matches
  on it without a prediction, their phone gets one notification (so up to one per match day). Signing out turns it off on that phone.
  Pieces: `push.sql` (tables, functions and a Supabase Cron job every 5 minutes),
  `supabase/functions/push-reminders/index.ts` (the Edge Function that sends them) and `sw.js`
  (shows the notification). The push key pair (VAPID) is kept outside the repository; the public half
  is in `index.html` and the Edge Function, the private half only in the Edge Function secret
  `VAPID_PRIVATE_KEY`.

  One-time setup in Supabase:
  1. SQL Editor: run `push.sql`.
  2. Edge Functions > Deploy a new function > Via Editor: name it `push-reminders`, paste
     `supabase/functions/push-reminders/index.ts`, deploy. In its settings turn **off** "Verify JWT"
     (Supabase Cron calls it without a login; it only ever sends reminders that are due).
     The dashboard may give it a different web address than its name (here `quick-processor`);
     `push_tick()` in `push.sql` must use the address shown on the function's Overview page.
  3. Edge Functions > Secrets: add `VAPID_PRIVATE_KEY` (and `BZZOIRO_KEY` for the team and match pages).

- **Team logos:** `sync.mjs` saves each team's ESPN id (`meta` key `team_ids`, returned by `get_state`).
  The page loads the logo from ESPN's image service at 64 px (white-on-dark version first, then the
  normal one); the browser's own cache keeps them (`sw.js` must not: on iPhone Safari a logo served
  from the service worker cache fails to display). A team without a logo shows its initials. The logo
  files are not stored in this repository (club crests are the clubs' trademarks).

- **Joker maç** (from week 14): each player picks one Süper Lig match a week as their own joker
  (`vote_joker`); only that player's points from it count double. The pick can be changed until the
  picked match's day locks and stays hidden from the others until then; no pick, no joker.
  `get_state` returns each joker once it is fixed (`jokers`) and, before that, only who has picked
  (`joker_voted`). The weekly summary's copy of the scoring applies the same rule.
- **Weekly summary:** when every match of a Süper Lig week is over, players with notifications on get
  their result (rank, points, and the period winner after the second week of a period).
  `push.sql` says which week is due; the Edge Function works out the points with a copy of the
  page's scoring (keep the two in step).
- **Puan Tablosu extras:** a season points chart, season awards (so far) and, in Senin analizin,
  achievements. **While predicting:** each team's last five results (G/B/M); in Canlı tablo, once a
  week locks, how the group called each match (Ev / Ber / Dep).

- **Team pages:** tapping a team name or logo opens `#team/<name>`: league positions, injuries and
  suspensions, this season's record (home/away), next matches, last 10 results and our group's points
  from the team. Match rows show "N eksik" when a team has known absentees. The injury lists
  (`meta` key `unavailable`) are "known absentees" only: they can miss players.
- **Match pages:** tapping a match anywhere except a team name or a score box opens `#match/<id>`:
  - both XIs on a pitch by formation (Bzzoiro's predicted XI, then the official one about an hour
    before kickoff), with the bench. Each player has a rating badge (before the match his Bzzoiro
    rating, 0–100; once it has started his BSD match rating, 0–10) and his market value, plus the
    XI's total value;
  - Bzzoiro's prediction (win/draw/loss, over 2.5, both teams to score, expected goals, most likely
    score) next to the odds. Hidden until the match's day locks, so nobody just copies them; after
    the match the outcomes that happened are ticked;
  - momentum (minute by minute) and team stats, live and after the match.

  All of it comes from [Bzzoiro](https://sports.bzzoiro.com) through the Edge Function, stored per
  match in the `match_extras` table (`push.sql`) and read by the page with `get_match_extra`.
  `team_extras_claim()` decides when: every 6 hours for every match in the next 10 days, and every
  5 minutes for matches kicking off within 2 hours, being played, or just finished until their final
  stats are in. This runs from Supabase Cron because GitHub's schedule can skip an hour. It needs the
  Edge Function secret `BZZOIRO_KEY` (a free account key: 7,500 requests a day; a full refresh uses
  about 100, a 5-minute one a few per match).

## Scoring

Each match has pools split equally between the players who got that category right
(judged from the predicted score). From Süper Lig week 13 (and Champions League matches played
after week 12): exact score 250, winner (home/away/draw) 200, both teams to score (yes or no) 100,
over/under 2.5 goals 100. Weeks 1–12 used exact 250, winner 200, both teams to score 150.

Puan Tablosu shows the two weeks of the selected week's two-week period (12–13, 14–15, …), ranked by
their sum, plus a table of every period's totals. Champions League matches count in the Süper Lig week
that follows them.
