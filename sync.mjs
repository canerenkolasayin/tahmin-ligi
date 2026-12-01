// Tahmin Ligi score sync.
// Fetches the 2026-27 Süper Lig (ESPN league tur.1) and Champions League (uefa.champions)
// fixtures and scores from ESPN's public scoreboard feed, plus the Champions League table,
// and upserts them into Supabase. Runs on GitHub Actions; needs SUPABASE_URL and SUPABASE_SECRET_KEY.

const SUPABASE_URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SECRET_KEY;
if (!SUPABASE_URL || !KEY) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");

const ESPN = "https://site.api.espn.com/apis";
const TSL_MONTHS = ["202608", "202609", "202610", "202611", "202612", "202701", "202702", "202703", "202704", "202705"];
const UCL_MONTHS = ["202609", "202610", "202611", "202612", "202701", "202702", "202703", "202704", "202705", "202706"];
const NAMES = {
  "Amed SFK": "Amedspor", "Basaksehir": "Başakşehir", "Istanbul Basaksehir": "Başakşehir",
  "Besiktas": "Beşiktaş", "Caykur Rizespor": "Çaykur Rizespor", "Corum FK": "Çorum FK", "Corum": "Çorum FK",
  "Erzurumspor": "Erzurumspor FK", "Erzurum BB": "Erzurumspor FK", "Eyupspor": "Eyüpspor",
  "Fenerbahce": "Fenerbahçe", "Genclerbirligi": "Gençlerbirliği", "Goztepe": "Göztepe", "Kasimpasa": "Kasımpaşa",
};
const teamName = t => NAMES[t.displayName] || t.displayName;

async function getJson(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await fetch(url);
    if (r.ok) return r.json();
    if (attempt === 3) throw new Error(`ESPN ${url}: HTTP ${r.status}`);
    await new Promise(res => setTimeout(res, 2000 * attempt));
  }
}
const fetchEvents = async (league, months) =>
  (await Promise.all(months.map(m => getJson(`${ESPN}/site/v2/sports/soccer/${league}/scoreboard?dates=${m}&limit=300`))))
    .flatMap(j => j.events || []);

function toMatch(e, comp) {
  const c = e.competitions[0];
  const h = c.competitors.find(x => x.homeAway === "home");
  const a = c.competitors.find(x => x.homeAway === "away");
  const st = e.status.type;
  const started = st.state !== "pre";
  return {
    id: String(e.id),
    comp,
    stage: comp === "ucl" ? String((e.season && e.season.slug) || "") : "",
    kickoff: new Date(e.date).toISOString(),
    home: teamName(h.team),
    away: teamName(a.team),
    homeId: String(h.team.id),
    awayId: String(a.team.id),
    hs: started ? Number(h.score) : null,
    as_: started ? Number(a.score) : null,
    state: st.state,
    done: Boolean(st.completed),
    clock: st.state === "in" ? String(e.status.displayClock || "") : "",
    detail: String(st.shortDetail || ""),
  };
}
const dedupe = list => [...new Map(list.map(m => [m.id, m])).values()]
  .sort((x, y) => x.kickoff.localeCompare(y.kickoff) || x.id.localeCompare(y.id));

// Weeks: a 40h+ gap between kickoffs starts a new cluster. With minSize > 1, smaller
// clusters (rescheduled games) join the round before them.
function assignWeeks(all, minSize) {
  let week = 0, prev = null, cluster = [];
  const clusters = [];
  for (const m of all) {
    const t = Date.parse(m.kickoff);
    if (prev === null || t - prev >= 40 * 3600e3) { cluster = []; clusters.push(cluster); }
    cluster.push(m); prev = t;
  }
  for (const g of clusters) {
    if (g.length >= minSize || week === 0) week++;
    for (const m of g) m.week = week;
  }
  return week;
}

const DRY_RUN = process.env.DRY_RUN === "1"; // for local testing: print instead of writing
async function upsert(table, body) {
  if (DRY_RUN) { console.log(`[dry run] ${table}: ${body.length} rows, e.g.`, JSON.stringify(body[0]).slice(0, 300)); return; }
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${table === "meta" ? "key" : "id"}`, {
    method: "POST",
    headers: { apikey: KEY, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Supabase ${table}: HTTP ${r.status} ${await r.text()}`);
}
const now = new Date().toISOString();
const row = ({ homeId, awayId, ...m }, predictable) => ({ ...m, predictable, updated_at: now });

// ---------- Süper Lig ----------
const tsl = dedupe((await fetchEvents("tur.1", TSL_MONTHS)).map(e => toMatch(e, "tsl")));
if (tsl.length < 100) throw new Error(`Only ${tsl.length} Süper Lig matches returned; refusing to write`);
const tslWeeks = assignWeeks(tsl, 5);
await upsert("matches", tsl.map(m => row(m, true)));
const turkishIds = new Set(tsl.flatMap(m => [m.homeId, m.awayId]));
// Team name (as the app shows it) -> ESPN team id; the page builds each team's logo address from it.
const teamIds = {};
const addIds = list => list.forEach(m => { teamIds[m.home] = m.homeId; teamIds[m.away] = m.awayId; });
addIds(tsl);
console.log(`Süper Lig: ${tsl.length} matches in ${tslWeeks} weeks (${tsl.filter(m => m.done).length} finished, ${tsl.filter(m => m.state === "in").length} live).`);

// ---------- Champions League ----------
let uclMatches = [];
// A failure here is logged but does not stop the Süper Lig sync.
try {
  // From September only, so summer qualifying rounds are left out.
  const ucl = dedupe((await fetchEvents("uefa.champions", UCL_MONTHS)).map(e => toMatch(e, "ucl")))
    .filter(m => !/qualif/i.test(m.stage));
  if (ucl.length < 100) throw new Error(`only ${ucl.length} matches returned; not writing`);
  const days = assignWeeks(ucl, 1);
  // Every Champions League match is predicted (Turkish teams are only highlighted on the page).
  const predicted = ucl.filter(m => turkishIds.has(m.homeId) || turkishIds.has(m.awayId));
  await upsert("matches", ucl.map(m => row(m, true)));
  addIds(ucl);
  uclMatches = ucl; // for the injury lookup further down

  const st = await getJson(`${ESPN}/v2/sports/soccer/uefa.champions/standings`);
  const entries = ((st.children || [])[0] || {}).standings?.entries || [];
  const stat = (e, n) => Number((e.stats.find(s => s.name === n) || {}).value || 0);
  entries.forEach(e => { teamIds[teamName(e.team)] = String(e.team.id); });
  const table = entries.map(e => ({
    rank: stat(e, "rank"), team: teamName(e.team), tr: turkishIds.has(String(e.team.id)),
    o: stat(e, "gamesPlayed"), g: stat(e, "wins"), b: stat(e, "ties"), m: stat(e, "losses"),
    a: stat(e, "pointsFor"), y: stat(e, "pointsAgainst"), av: stat(e, "pointDifferential"), p: stat(e, "points"),
  })).sort((x, y) => x.rank - y.rank);
  if (table.length) await upsert("meta", [{ key: "ucl_standings", value: JSON.stringify(table) }]);
  console.log(`Champions League: ${ucl.length} matches in ${days} matchdays, ${predicted.length} with Turkish teams (all predicted); table ${table.length} teams.`);
} catch (err) {
  console.warn(`Champions League sync skipped: ${err.message}`);
}

// ---------- Team extras: injuries/suspensions (Bzzoiro) and squads (ESPN) ----------
// Both are optional: a failure is logged and never stops the score sync.
const metaRow = async (key) => {
  if (DRY_RUN) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/meta?key=eq.${key}&select=value`, { headers: { apikey: KEY } });
  return r.ok ? ((await r.json())[0] || {}).value ?? null : null;
};
const olderThan = async (key, minutes) => { const v = await metaRow(key); return !v || Date.now() - Date.parse(v) > minutes * 60e3; };

// Team names differ between sources ("Beşiktaş JK", "FC Bayern München", "Inter"): compare them
// without accents, club prefixes/suffixes and punctuation.
const STOP = new Set(["fc", "sk", "ssc", "kv", "rc", "losc", "jk", "cf", "sc", "ac", "as", "afc", "club", "sv", "bk"]);
const words = (s) => String(s).toLocaleLowerCase("tr").replace(/ı/g, "i").replace(/ø/g, "o").replace(/ß/g, "ss")
  .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t && !STOP.has(t));
const sameTeam = (a, b) => {
  const x = words(a), y = words(b); if (!x.length || !y.length) return false;
  const X = x.join(" "), Y = y.join(" ");
  return X.includes(Y) || Y.includes(X) || x.some((t) => t.length >= 4 && y.includes(t));
};

// Injuries and suspensions: Bzzoiro lists "unavailable players" per match. For every team with a
// match in the next 8 days we keep the list from its next match. Refreshed at most once an hour,
// but on every run (every 10 minutes) while a match kicks off within 2 hours, so the official XI
// (published about an hour before kickoff, lineup_status "confirmed") replaces the prediction quickly.
const BZ_KEY = process.env.BZZOIRO_KEY;
const kickoffSoon = [...tsl, ...uclMatches].some((m) => m.state === "pre"
  && Date.parse(m.kickoff) - Date.now() < 2 * 3600e3 && Date.parse(m.kickoff) > Date.now() - 15 * 60e3);
if (BZ_KEY && (await olderThan("unavailable_at", kickoffSoon ? 8 : 50))) {
  try {
    const bz = async (path) => {
      const r = await fetch(`https://sports.bzzoiro.com/api/v2${path}`, { headers: { Authorization: `Token ${BZ_KEY}` } });
      if (!r.ok) throw new Error(`Bzzoiro ${path}: HTTP ${r.status}`);
      return r.json();
    };
    const day = (d) => new Date(d).toISOString().slice(0, 10);
    const from = day(Date.now() - 864e5), to = day(Date.now() + 8 * 864e5);
    const events = [];
    for (const league of [11, 7]) { // 11 = Trendyol Süper Lig, 7 = UEFA Champions League
      const j = await bz(`/events/?league=${league}&date_from=${from}&date_to=${to}`);
      events.push(...(j.results || []));
    }
    // Our upcoming matches (from this run's fixtures), earliest first.
    const ourAll = [...tsl, ...uclMatches];
    // Includes a match being played now, so its confirmed XI stays on the team page until the final whistle.
    const upcoming = ourAll.filter((m) => m.state !== "post" && Date.parse(m.kickoff) > Date.now() - 3 * 3600e3)
      .sort((a, b) => a.kickoff.localeCompare(b.kickoff));
    const out = {};
    const lineups = {}; // team -> predicted (or confirmed) XI for its next match, for the team page's pitch
    for (const m of upcoming) {
      if (out[m.home] && out[m.away]) continue; // both teams already have their next match
      const e = events.find((x) => Math.abs(Date.parse(x.event_date) - Date.parse(m.kickoff)) <= 15 * 60e3
        && sameTeam(x.home_team, m.home) && sameTeam(x.away_team, m.away));
      if (!e) continue;
      const l = await bz(`/events/${e.id}/lineups/`);
      const u = l.unavailable_players || {};
      const pack = (list) => (list || []).map((p) => ({ n: p.name, k: p.short_name, s: p.status, r: p.reason }));
      for (const [team, side] of [[m.home, "home"], [m.away, "away"]]) {
        if (!out[team]) out[team] = { m: m.id, at: l.updated_at || now, p: pack(u[side]) };
        const x = l.lineups?.[side];
        if (!lineups[team] && x?.players?.length === 11) {
          const pl = (p) => ({ n: p.name, k: p.short_name, no: p.jersey_number ?? null, pos: p.position || "", ...(p.captain ? { cap: true } : {}) });
          lineups[team] = { m: m.id, st: l.lineup_status || "predicted", f: x.formation || "", c: x.confidence ?? null,
            x: x.players.map(pl), b: (x.substitutes || []).map(pl) };
        }
      }
    }
    if (DRY_RUN) console.log("[dry run] unavailable:", JSON.stringify(out).slice(0, 600));
    else await upsert("meta", [{ key: "unavailable", value: JSON.stringify(out) }, { key: "unavailable_at", value: now },
      { key: "lineups", value: JSON.stringify(lineups) }]);
    console.log(`Lineups: ${Object.keys(lineups).length} teams.`);
    console.log(`Injuries: ${Object.keys(out).length} teams (${Object.values(out).reduce((n, t) => n + t.p.length, 0)} players) from ${events.length} Bzzoiro matches.`);
  } catch (err) {
    console.warn(`Injury sync skipped: ${err.message}`);
  }
}

// Squads: ESPN's roster for every team in the app. Refreshed once a day; the page asks for one
// team's squad at a time (get_team_extra), so this never weighs on the main data.
if (await olderThan("squads_at", 20 * 60)) {
  try {
    const tslIds = new Set(tsl.flatMap((m) => [m.homeId, m.awayId]));
    const squads = {};
    for (const [team, id] of Object.entries(teamIds)) {
      const league = tslIds.has(id) ? "tur.1" : "uefa.champions";
      try {
        const j = await getJson(`${ESPN}/site/v2/sports/soccer/${league}/teams/${id}/roster`);
        squads[team] = (j.athletes || []).map((a) => ({
          n: a.displayName, no: a.jersey || "", p: (a.position && (a.position.abbreviation || a.position.name)) || "",
          age: a.age || null, c: (a.citizenship || a.citizenshipCountry?.abbreviation || ""),
        }));
      } catch (e) { console.warn(`Squad ${team}: ${e.message}`); }
    }
    if (DRY_RUN) console.log("[dry run] squads:", Object.keys(squads).length, "teams");
    else await upsert("meta", [{ key: "squads", value: JSON.stringify(squads) }, { key: "squads_at", value: now }]);
    console.log(`Squads: ${Object.keys(squads).length} teams.`);
  } catch (err) {
    console.warn(`Squad sync skipped: ${err.message}`);
  }
}

await upsert("meta", [{ key: "team_ids", value: JSON.stringify(teamIds) }, { key: "synced_at", value: now }]);
