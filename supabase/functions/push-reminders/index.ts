// Tahmin Ligi: sends the app's notifications (Supabase Edge Function "push-reminders").
// Supabase Cron calls it through push_tick() (push.sql) only when something is due:
//   * pre-match reminders: push_claim() hands out the due ones (and one-off test messages);
//   * the weekly summary: when a Süper Lig week has finished, push_summary_claim() hands out that
//     week once, and this function works out everyone's points (same scoring as the page) and
//     sends each player their own result.
// Phones whose push address no longer works are forgotten. Calling it when nothing is due does nothing.
//
// Needs one secret (Edge Functions > Secrets): VAPID_PRIVATE_KEY.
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

Deno.serve(async () => {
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
    return Response.json({ sent, gone: gone.length, failed, summaryWeek: sum?.week ?? null });
  } catch (e) {
    console.error(e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
