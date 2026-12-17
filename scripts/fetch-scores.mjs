// Fetches scorecards from the CricketData.org API (api.cricapi.com) for the
// matches in matches.json and saves the raw stats to scores.json.
// The web page works out the fantasy points itself.
//
// Run: CRICKETDATA_API_KEY=xxxx node scripts/fetch-scores.mjs
// Env: REFETCH_ALL=true  -> also re-fetch matches that have already finished

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MATCHES_FILE = path.join(ROOT, "matches.json");
const SCORES_FILE = path.join(ROOT, "scores.json");
const API = process.env.CRICKETDATA_BASE || "https://api.cricapi.com/v1";
const KEY = process.env.CRICKETDATA_API_KEY || "";
const REFETCH_ALL = String(process.env.REFETCH_ALL || "").toLowerCase() === "true";
const SCORECARD_COST = 10; // scorecard calls cost 10 hits on the free plan

const TEAM_CODES = { "england": "ENG", "south africa": "SA" };
const ORD = ["", "1st", "2nd", "3rd", "4th"];
const teamCode = (name) => TEAM_CODES[String(name || "").toLowerCase().trim()] || String(name || "").slice(0, 3).toUpperCase();

let hits = { today: 0, limit: 100 };

async function call(endpoint, params) {
  const qs = new URLSearchParams({ apikey: KEY, offset: "0", ...params });
  const res = await fetch(`${API}/${endpoint}?${qs}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} from CricketData (${endpoint})`);
  const json = await res.json();
  if (json.info) hits = { today: json.info.hitsToday ?? hits.today, limit: json.info.hitsLimit ?? hits.limit };
  if (json.status !== "success") {
    throw new Error(`CricketData said "${json.status}" for ${endpoint}: ${json.reason || json.message || JSON.stringify(json.info || {})}`);
  }
  return json.data;
}

// Find CricketData's ids for our fixtures (done once, then kept in scores.json)
const dayDiff = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);
function isOurMatch(m, fx) {
  const teams = (m.teams || []).join(" ") + " " + (m.name || "");
  if (/women|\bxi\b|invitation|under-?19|\bu19\b|\blions\b|\b'a'\b/i.test(teams)) return false;
  if (!/england/i.test(teams) || !/south africa/i.test(teams)) return false;
  // matchType isn't always filled in, so fall back to the match name ("1st Test", "2nd ODI")
  const type = String(m.matchType || (/\btest\b/i.test(m.name || "") ? "test" : /\bodi\b/i.test(m.name || "") ? "odi" : "")).toLowerCase();
  if (type !== fx.format.toLowerCase()) return false;
  const date = m.date || String(m.dateTimeGMT || "").slice(0, 10);
  return !!date && dayDiff(date, fx.start) <= 1;
}
async function lookupIds(fixtures, wanted) {
  const found = {};
  const seen = [];
  const take = (list) => {
    for (const m of list || []) {
      seen.push(`${m.date || m.dateTimeGMT} ${m.matchType} ${m.name}`);
      const fx = wanted.find((f) => !found[f.id] && isOurMatch(m, f));
      if (fx) found[fx.id] = m.id;
    }
  };
  // 1) Matches in progress (cheap: 1 hit a page)
  for (let offset = 0; offset < 75 && wanted.some((f) => !found[f.id]); offset += 25) {
    const qs = { offset: String(offset) };
    const list = await call("currentMatches", qs);
    take(list);
    if (!list || list.length < 25) break;
  }
  // 2) The series' fixture list
  if (wanted.some((f) => !found[f.id])) {
    for (const search of ["England tour of South Africa", "South Africa vs England", "England in South Africa"]) {
      const series = (await call("series", { search })) || [];
      const hit = series.find((s) => /england/i.test(s.name) && /south africa/i.test(s.name) && !/women|lions|u19|under/i.test(s.name) && /2026|2027|26|27/.test(s.name));
      if (!hit) continue;
      const info = await call("series_info", { id: hit.id });
      take(info?.matchList);
      // While we're here, also pick up ids for later fixtures
      for (const m of info?.matchList || []) {
        const fx = fixtures.find((f) => !found[f.id] && isOurMatch(m, f));
        if (fx) found[fx.id] = m.id;
      }
      break;
    }
  }
  if (wanted.some((f) => !found[f.id])) {
    const rel = seen.filter((s) => /england|south africa/i.test(s)).slice(0, 40);
    console.log("Matches CricketData listed (for checking):\n  " + (rel.length ? rel.join("\n  ") : "(none mentioning England or South Africa)"));
  }
  return found;
}

function isFinished(d) {
  if (d.matchEnded === true) return true;
  return /\bwon by\b|match drawn|\bdrawn\b|match tied|no result|abandoned/i.test(d.status || "");
}

// Turn CricketData's scorecard into the compact shape the app reads.
export function transform(d) {
  const countByTeam = {};
  const innings = (d.scorecard || []).map((inn) => {
    const teamName = String(inn.inning || "").replace(/\s+inning.*$/i, "").trim().replace(/\b\w/g, (c) => c.toUpperCase());
    const code = teamCode(teamName);
    countByTeam[code] = (countByTeam[code] || 0) + 1;
    // Totals: from the innings, or else from the match's score summary
    let t = inn.totals || {};
    if (t.R === undefined) {
      const sc = (d.score || []).find((x) => String(x.inning || "").toLowerCase() === String(inn.inning || "").toLowerCase());
      if (sc) t = { R: sc.r, W: sc.w, O: sc.o };
    }
    const score = t.R !== undefined ? `${t.R}${t.W >= 10 ? "" : "/" + (t.W ?? 0)} (${t.O ?? 0} ov)` : "";
    const batting = (inn.batting || []).filter((b) => b.batsman).map((b) => {
      const how = String(b["dismissal-text"] || b.dismissal || "").trim();
      const notOut = !how || /not out|batting|retired hurt|absent/i.test(how);
      return { p: b.batsman.name, r: +b.r || 0, b: +b.b || 0, f: +b["4s"] || 0, s: +b["6s"] || 0, out: !notOut, how: how || "not out" };
    });
    const bowling = (inn.bowling || []).filter((b) => b.bowler).map((b) => ({
      p: b.bowler.name, o: String(b.o ?? 0), m: +b.m || 0, r: +b.r || 0, w: +b.w || 0,
    }));
    const fielding = (inn.catching || []).filter((c) => c.catcher?.name).map((c) => ({
      p: c.catcher.name.replace(/^sub\s*\(?|\)$/gi, "").trim(),
      catch: (+c.catch || 0) + (+c.cb || 0), stumping: +c.stumped || 0, runout: +c.runout || 0,
    })).filter((f) => f.catch || f.stumping || f.runout);
    return { team: code, label: `${teamName || code} ${ORD[countByTeam[code]] || ""} innings`, score, batting, bowling, fielding };
  });
  const status = isFinished(d) ? "result" : (innings.length || d.matchStarted ? "live" : "upcoming");
  return { status, statusText: d.status || "", innings };
}

// How far through the match a scorecard is: innings played, then balls bowled
function progress(m) {
  const inns = m?.innings || [];
  let balls = 0;
  for (const inn of inns) for (const b of inn.bowling || []) {
    const [o, x] = String(b.o || "0").split(".");
    balls += (+o || 0) * 6 + (+x || 0);
  }
  return inns.length * 1e6 + balls;
}

async function main() {
  if (!KEY) { console.error("No API key. Add CRICKETDATA_API_KEY as a repository secret."); process.exit(1); }
  const fixtures = JSON.parse(await readFile(MATCHES_FILE, "utf8"));
  let saved = { updated: null, matches: {} };
  try { saved = JSON.parse(await readFile(SCORES_FILE, "utf8")); } catch { /* first run */ }
  saved.ids = saved.ids || {};

  const today = new Date().toISOString().slice(0, 10);
  const due = fixtures.filter((fx) => {
    if (fx.start && fx.start > today) return false;
    const prev = saved.matches[fx.id];
    if (prev && prev.status === "result" && prev.source === "cricketdata" && !REFETCH_ALL) return false;
    return true;
  });
  if (!due.length) { console.log("Nothing in play today."); return; }

  const errors = [];
  let changed = false;

  if (due.some((fx) => !saved.ids[fx.id])) {
    try {
      const ids = await lookupIds(fixtures, due.filter((fx) => !saved.ids[fx.id]));
      if (Object.keys(ids).length) { Object.assign(saved.ids, ids); changed = true; }
      console.log("Match ids:", JSON.stringify(saved.ids));
    } catch (e) { errors.push(`Finding the matches: ${e.message}`); }
  }

  for (const fx of due) {
    const id = saved.ids[fx.id];
    if (!id) { errors.push(`${fx.name}: not found on CricketData yet`); continue; }
    if (hits.today && hits.today + SCORECARD_COST > hits.limit) {
      console.log(`${fx.name}: skipped, today's free API allowance is used up (${hits.today}/${hits.limit})`);
      continue;
    }
    try {
      const d = await call("match_scorecard", { id });
      const next = { ...transform(d), source: "cricketdata" };
      const prev = saved.matches[fx.id];
      if (prev && prev.status !== "result" && progress(next) < progress(prev)) {
        console.log(`${fx.name}: CricketData is behind the saved scores, keeping those`);
        continue;
      }
      const strip = (x) => x && JSON.stringify({ ...x, fetchedAt: undefined });
      if (strip(prev) !== strip(next)) {
        saved.matches[fx.id] = { ...next, fetchedAt: new Date().toISOString() };
        changed = true;
        console.log(`${fx.name}: updated (${next.statusText})`);
      } else console.log(`${fx.name}: no change`);
    } catch (e) {
      errors.push(`${fx.name}: ${e.message}`);
    }
  }
  console.log(`API hits used today: ${hits.today}/${hits.limit}`);

  if (changed) {
    saved.updated = new Date().toISOString();
    await writeFile(SCORES_FILE, JSON.stringify(saved, null, 1) + "\n");
  }
  if (errors.length) {
    console.error("Problems:\n" + errors.join("\n"));
    process.exit(1); // makes the GitHub run fail, so GitHub emails you
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
