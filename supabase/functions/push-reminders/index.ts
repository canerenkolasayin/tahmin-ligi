// Tahmin Ligi: sends the app's notifications (Supabase Edge Function "push-reminders").
// Supabase Cron calls it through push_tick() (push.sql) only when something is due:
//   * pre-match reminders: push_claim() hands out the due ones (and one-off test messages);
//   * the weekly summary: when a Süper Lig week has finished, push_summary_claim() hands out that
//     week once, and this function works out everyone's points (same scoring as the page) and
//     sends each player their own result.
//   * team and match pages: when team_extras_claim() says so (every 6 hours for every match in the
//     next 10 days; every 5 minutes for matches about to start, being played or just finished), it
//     fetches from Bzzoiro the injuries/suspensions, lineups, player ratings and market values, the
//     model's prediction, odds, and live stats and momentum, and saves them with team_extras_save().
// Phones whose push address no longer works are forgotten. Calling it when nothing is due does nothing.
//
// Secrets (Edge Functions > Secrets): VAPID_PRIVATE_KEY, and BZZOIRO_KEY for the team pages.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
import webpush from "npm:web-push@3.6.7";

const VAPID_PUBLIC_KEY = "BHPi08kaKgWymktDdstovFRaq1BXfGfurNC1n7jcE0FzivFn_AP2uB7oYX9sSrd0hb2U1K5JB5pcMv38XP6KKgg";
const SITE = "https://canerenkolasayin.github.io/tahmin-ligi/";

const DB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const DB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

async function rpc(fn: string, args: Record<string, unknown> = {}) {
  const headers: Record<string, string> = { apikey: DB_KEY, "Content-Type": "application/json" };
  if (DB_KEY.startsWith("eyJ")) headers.Authorization = `Bearer ${DB_KEY}`; // legacy JWT key
  const r = await fetch(`${DB_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers, body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`${fn}: HTTP ${r.status} ${await r.text()}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}

// endpoint/p256dh/auth address the phone; everything else (title, body, url, tag, badge, ...) is
// passed to the phone as is.
type Msg = { endpoint: string; p256dh: string; auth: string; [field: string]: unknown };

// ---------- scoring: a copy of the page's (index.html: matchPoints, weekBucket, pointsBook) ----------
type Match = { id: string; week: number; kickoff: string; home: string; away: string; hs: number | null;
  as: number | null; state: string; done: boolean; comp: string; predictable: boolean };
type State = { players: { id: string; short: string }[]; matches: Match[];
  picks: { p: string; m: string; h: number; a: number }[]; jokers: { p: string; w: number; m: string }[] };
const NEW_RULES_WEEK = 13;
const POOLS_OLD: [string, number][] = [["exact", 250], ["winner", 200], ["btts", 150]];
const POOLS: [string, number][] = [["exact", 250], ["winner", 200], ["ou", 100], ["btts", 100]];
const sign = (a: number, b: number) => Math.sign(a - b);
const hits = (p: { h: number; a: number }, hs: number, as: number): Record<string, boolean> => ({
  exact: p.h === hs && p.a === as, winner: sign(p.h, p.a) === sign(hs, as),
  btts: (p.h > 0 && p.a > 0) === (hs > 0 && as > 0), ou: (p.h + p.a > 2.5) === (hs + as > 2.5) });
const fmtPts = (x: number) => { const r = Math.round(x * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };

/** Final points per player per Süper Lig week (Champions League matches count in the next week). */
function weekTotals(st: State) {
  const ms = st.matches.map((m) => ({ ...m, hs: m.hs == null ? null : Number(m.hs), as: m.as == null ? null : Number(m.as) }));
  const tsl = ms.filter((m) => m.comp !== "ucl"), ucl = ms.filter((m) => m.comp === "ucl" && m.predictable !== false);
  const kick = (m: Match) => Date.parse(m.kickoff);
  const weeks = [...new Set(tsl.map((m) => m.week))].sort((a, b) => a - b);
  const ends = weeks.map((w) => ({ w, end: Math.max(...tsl.filter((m) => m.week === w).map(kick)) }));
  const bucket = (m: Match) => m.comp !== "ucl" ? m.week
    : (ends.find((e) => e.end >= kick(m)) ?? ends[ends.length - 1] ?? { w: 0 }).w;
  const picks: Record<string, Record<string, { h: number; a: number }>> = {};
  st.picks.forEach((x) => { (picks[x.p] = picks[x.p] || {})[x.m] = { h: x.h, a: x.a }; });
  // Personal jokers: a player's own share on their joker match counts double.
  const jokers = new Set<string>();
  (st.jokers || []).forEach((j) => { if (j.p) jokers.add(j.p + "|" + j.m); });
  const out: Record<number, Record<string, number>> = {};
  for (const m of [...tsl, ...ucl]) {
    if (!(m.state === "post" && m.done && Number.isFinite(m.hs) && Number.isFinite(m.as))) continue;
    const w = bucket(m);
    const mult = (pid: string) => m.comp !== "ucl" && m.week >= 14 && jokers.has(pid + "|" + m.id) ? 2 : 1;
    const entrants = st.players.filter((p) => picks[p.id]?.[m.id]);
    const hit = Object.fromEntries(entrants.map((p) => [p.id, hits(picks[p.id][m.id], m.hs!, m.as!)]));
    for (const [k, pool] of w >= NEW_RULES_WEEK ? POOLS : POOLS_OLD) {
      const winners = entrants.filter((p) => hit[p.id][k]);
      for (const p of winners) {
        const row = out[w] = out[w] || {};
        row[p.id] = (row[p.id] || 0) + pool * mult(p.id) / winners.length;
      }
    }
  }
  return out;
}

/** Each player's summary message for a finished week. */
function summaries(st: State, week: number): Record<string, { title: string; body: string }> {
  const tot = weekTotals(st);
  const short = (id: string) => st.players.find((p) => p.id === id)?.short ?? id;
  const rank = (row: Record<string, number>) => {
    const list = st.players.map((p) => ({ id: p.id, pts: row[p.id] || 0 })).sort((a, b) => b.pts - a.pts);
    return list.map((x) => ({ ...x, rank: 1 + list.filter((y) => y.pts > x.pts).length }));
  };
  const wk = rank(tot[week] || {});
  // The second week of a two-week period (13, 15, 17, ...) also closes the period.
  const period = week % 2 === 1 ? rank(Object.fromEntries(st.players.map((p) =>
    [p.id, (tot[week - 1]?.[p.id] || 0) + (tot[week]?.[p.id] || 0)]))) : null;
  const leaders = (r: typeof wk) => r.filter((x) => x.rank === 1);
  const out: Record<string, { title: string; body: string }> = {};
  for (const me of wk) {
    const top = leaders(wk);
    let body = me.rank === 1
      ? (top.length > 1 ? `Haftanın birincisi sen ve ${top.filter((x) => x.id !== me.id).map((x) => short(x.id)).join(", ")}: ` : "Haftanın birincisi sen oldun: ") + fmtPts(me.pts) + " puan."
      : `Birinci ${top.map((x) => short(x.id)).join(", ")} (${fmtPts(top[0].pts)}). Sen ${me.rank}. oldun, ${fmtPts(me.pts)} puan.`;
    if (period) {
      const pt = leaders(period), mine = period.find((x) => x.id === me.id)!;
      body += mine.rank === 1 ? ` ${week - 1}–${week}. hafta dönemini sen kazandın (${fmtPts(mine.pts)})!`
        : ` Dönemin birincisi ${pt.map((x) => short(x.id)).join(", ")} (${fmtPts(pt[0].pts)}), sen ${mine.rank}. oldun.`;
    }
    out[me.id] = { title: `${week}. hafta bitti`, body };
  }
  return out;
}

// ---------- team pages: injuries and lineups from Bzzoiro ----------
// Team names differ between sources ("Beşiktaş JK", "FC Bayern München", "Inter"): compare them
// without accents, club prefixes/suffixes and punctuation.
const STOP = new Set(["fc", "sk", "ssc", "kv", "rc", "losc", "jk", "cf", "sc", "ac", "as", "afc", "club", "sv", "bk"]);
const words = (s: string) => String(s).toLocaleLowerCase("tr").replace(/ı/g, "i").replace(/ø/g, "o").replace(/ß/g, "ss")
  .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t && !STOP.has(t));
const sameTeam = (a: string, b: string) => {
  const x = words(a), y = words(b); if (!x.length || !y.length) return false;
  const X = x.join(" "), Y = y.join(" ");
  return X.includes(Y) || Y.includes(X) || x.some((t) => t.length >= 4 && y.includes(t));
};
type Ours = { id: string; home: string; away: string; kickoff: string; state: string; comp: string; pat: string | null };
type BzEvent = { id: number; event_date: string; home_team: string; away_team: string; home_team_id: number;
  away_team_id: number; status: string };
type BzPlayer = { id: number; name: string; short_name: string; status?: string; reason?: string; position?: string;
  jersey_number?: number | null; captain?: boolean };

// The team stats the match page shows (Bzzoiro's names), home and away.
const STAT_KEYS = ["ball_possession", "expected_goals", "total_shots", "shots_on_target", "big_chances", "corner_kicks",
  "pass_accuracy_pct", "goalkeeper_saves", "fouls", "offsides", "yellow_cards", "red_cards"];
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

async function teamExtras(): Promise<string> {
  const key = Deno.env.get("BZZOIRO_KEY");
  if (!key) return "no BZZOIRO_KEY";
  const claim = await rpc("team_extras_claim");
  if (!claim) return "not due";
  const full = !!claim.full, ours: Ours[] = claim.matches || [];
  if (!ours.length) return `${full ? "full" : "near"}: no matches`;
  let calls = 0;
  const bz = async (path: string) => {
    calls++;
    const r = await fetch(`https://sports.bzzoiro.com/api/v2${path}`, { headers: { Authorization: `Token ${key}` } });
    if (!r.ok) throw new Error(`Bzzoiro ${path}: HTTP ${r.status}`);
    return r.json();
  };
  const soft = (path: string) => bz(path).catch((e) => { console.warn(String(e)); return null; });
  // Runs the matches three at a time (each makes 2-4 requests at once; Bzzoiro was tested with five
  // parallel requests, so this stays near that).
  const pool = async <T>(jobs: (() => Promise<T>)[]) => {
    const out: T[] = [];
    for (let i = 0; i < jobs.length; i += 3) out.push(...await Promise.all(jobs.slice(i, i + 3).map((j) => j())));
    return out;
  };
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const ks = ours.map((m) => Date.parse(m.kickoff));
  const from = day(Math.min(...ks) - 864e5), to = day(Math.max(...ks) + 864e5);
  const leagues = [...new Set(ours.map((m) => (m.comp === "ucl" ? 7 : 11)))]; // 11 = Süper Lig, 7 = Champions League
  const events: BzEvent[] = [];
  const preds = new Map<number, any>();
  for (const league of leagues) {
    const j = await bz(`/events/?league=${league}&date_from=${from}&date_to=${to}`);
    events.push(...(j.results || []));
    const p = await soft(`/predictions/?league=${league}&date_from=${from}&date_to=${to}`);
    for (const x of p?.results || []) if (x.event?.id) preds.set(x.event.id, x.markets);
  }
  const found = ours.map((m) => ({ m, e: events.find((x) => Math.abs(Date.parse(x.event_date) - Date.parse(m.kickoff)) <= 15 * 60e3
    && sameTeam(x.home_team, m.home) && sameTeam(x.away_team, m.away)) })).filter((x) => x.e) as { m: Ours; e: BzEvent }[];

  const nowIso = new Date().toISOString();
  const unavailable: Record<string, unknown> = {};
  const done = new Set<string>(); // teams whose next match has given their injuries
  const rows = await pool(found.map(({ m, e }) => async () => {
    const pre = m.state === "pre";
    const data: Record<string, unknown> = { e: e.id };
    const [l, odds, stats, ps] = await Promise.all([
      soft(`/events/${e.id}/lineups/`),
      pre ? soft(`/events/${e.id}/odds/`) : null,
      pre ? null : soft(`/events/${e.id}/stats/`),
      pre ? null : soft(`/events/${e.id}/player-stats/`),
    ]);
    // Before the match: players' Bzzoiro ratings (0-100) and market values, once a day per match.
    let pv: Record<string, [number | null, number | null]> | null = null;
    if (pre && (!m.pat || Date.now() - Date.parse(m.pat) > 20 * 3600e3)) {
      const lists = await Promise.all([e.home_team_id, e.away_team_id].map((t) => soft(`/players/?team_id=${t}&limit=100`)));
      if (lists.every(Boolean)) {
        pv = {};
        for (const p of lists.flatMap((x) => x.results || [])) {
          const r = num(p.rating), mv = num(p.market_value_eur);
          if (r != null || mv != null) pv[p.id] = [r, mv];
        }
        data.pv = pv; data.pat = nowIso;
      }
    }
    if (l) {
      const pl = (p: BzPlayer) => ({ id: p.id, n: p.name, k: p.short_name, no: p.jersey_number ?? null, pos: p.position || "",
        ...(p.captain ? { cap: true } : {}) });
      const side = (s: "home" | "away") => {
        const x = l.lineups?.[s];
        return x?.players?.length === 11 ? { f: x.formation || "", c: x.confidence ?? null, x: x.players.map(pl), b: (x.substitutes || []).map(pl) } : null;
      };
      const home = side("home"), away = side("away");
      if (home && away) data.lu = { st: l.lineup_status || "predicted", home, away };
    }
    const mk = preds.get(e.id);
    if (mk) {
      data.pred = { h: num(mk.match_result?.prob_home), d: num(mk.match_result?.prob_draw), a: num(mk.match_result?.prob_away),
        o25: num(mk.over_under?.prob_over_25), btts: num(mk.btts?.prob_yes), xh: num(mk.expected_goals?.home),
        xa: num(mk.expected_goals?.away), sc: mk.score?.most_likely || null };
    }
    if (odds?.odds) {
      const o = odds.odds;
      data.odds = { h: num(o.home_win), d: num(o.draw), a: num(o.away_win), o25: num(o.over_25_goals), u25: num(o.under_25_goals),
        by: num(o.btts_yes), bn: num(o.btts_no), at: odds.last_update_at || nowIso };
    }
    if (stats?.stats?.home) {
      const pick = (s: Record<string, unknown>) => Object.fromEntries(STAT_KEYS.map((k) => [k, num(s?.[k])]));
      if (STAT_KEYS.some((k) => num(stats.stats.home[k]) != null)) data.st = { home: pick(stats.stats.home), away: pick(stats.stats.away) };
      if (stats.momentum?.length) data.mom = stats.momentum.map((x: { m: number; v: number }) => [x.m, x.v]);
    }
    if (ps?.player_stats?.length) {
      // After/while the match: each player's BSD match rating (0-10), market value, goals, assists.
      data.ps = Object.fromEntries(ps.player_stats.map((p: any) =>
        [p.player_id, [num(p.bsd_rating) ?? num(p.rating), num(p.market_value_eur), num(p.goals) || 0, num(p.goal_assist) || 0, num(p.minutes_played)]]));
    }
    return { m, l, data, final: e.status === "finished" && !!data.st };
  }));
  // Injuries/suspensions: each team's next match not yet over (rows are earliest first).
  for (const { m, l } of rows) {
    if (!l || m.state === "post") continue;
    const u = l.unavailable_players || {};
    for (const [team, side] of [[m.home, "home"], [m.away, "away"]] as const) {
      if (done.has(team)) continue;
      done.add(team);
      unavailable[team] = { m: m.id, at: l.updated_at || nowIso,
        p: (u[side] || []).map((p: BzPlayer) => ({ n: p.name, k: p.short_name, s: p.status, r: p.reason })) };
    }
  }
  // Keep the last good data if Bzzoiro returned nothing usable this time.
  if (!rows.length) return `${full ? "full" : "near"}: no matches found (${events.length} Bzzoiro events)`;
  await rpc("team_extras_save", { p_unavailable: unavailable, p_matches: rows.map((r) => ({ id: r.m.id, data: r.data, final: r.final })),
    p_full: full && Object.keys(unavailable).length > 0 });
  return `${full ? "full" : "near"}: ${rows.length} matches, ${rows.filter((r) => r.data.lu).length} lineups, `
    + `${Object.keys(unavailable).length} teams, ${calls} Bzzoiro calls`;
}

Deno.serve(async () => {
  // Team pages first, on their own: a failure here never stops notifications.
  let extras = "";
  try { extras = await teamExtras(); } catch (e) { extras = "error: " + String(e); console.error("team extras", e); }
  try {
    const priv = Deno.env.get("VAPID_PRIVATE_KEY");
    if (!priv) throw new Error("VAPID_PRIVATE_KEY secret is missing");
    webpush.setVapidDetails(SITE, VAPID_PUBLIC_KEY, priv);

    const msgs: Msg[] = (await rpc("push_claim")) ?? [];

    // Weekly summary (at most one week per run).
    const sum = await rpc("push_summary_claim");
    if (sum && sum.week) {
      const st: State = await rpc("get_state");
      const text = summaries(st, sum.week);
      for (const s of sum.subs || []) {
        const t = text[s.player];
        if (t) msgs.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth, ...t, url: "#standings", tag: `sum:${sum.week}` });
      }
    }

    const gone: string[] = [];
    let sent = 0, failed = 0;
    await Promise.all(msgs.map(async (m) => {
      const { endpoint, p256dh, auth, ...payload } = m;
      try {
        await webpush.sendNotification(
          { endpoint, keys: { p256dh, auth } },
          JSON.stringify(payload),
          { TTL: 2 * 60 * 60, urgency: "high" },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) gone.push(m.endpoint);
        else { failed++; console.error("push failed", code, String(e)); }
      }
    }));
    if (gone.length) await rpc("push_gone", { p_endpoints: gone });
    return Response.json({ sent, gone: gone.length, failed, summaryWeek: sum?.week ?? null, extras });
  } catch (e) {
    console.error(e);
    return Response.json({ error: String(e), extras }, { status: 500 });
  }
});
