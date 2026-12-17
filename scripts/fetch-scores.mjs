// Fetches ESPNcricinfo scorecards for the matches in matches.json and saves
// the raw stats to scores.json. The web page works out fantasy points itself.
//
// Run: node scripts/fetch-scores.mjs
// Env: REFETCH_ALL=true  -> also re-fetch matches that have already finished

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MATCHES_FILE = path.join(ROOT, "matches.json");
const SCORES_FILE = path.join(ROOT, "scores.json");
const REFETCH_ALL = String(process.env.REFETCH_ALL || "").toLowerCase() === "true";

const ORD = ["", "1st", "2nd", "3rd", "4th"];
const STATE = { PRE: "upcoming", LIVE: "live", POST: "result" };

function fielderKind(shortText) {
  const s = String(shortText || "").toLowerCase();
  if (s.includes("stump")) return "stumping";
  if (s.includes("run out")) return "runout";
  if (s.includes("caught")) return "catch";
  return null;
}

// Turn Cricinfo's page data into the compact shape the app reads.
export function transform(data) {
  const m = data.match;
  const c = data.content || {};
  const xi = {};
  for (const tp of c.matchPlayers?.teamPlayers || []) {
    if (tp.type && tp.type !== "PLAYING") continue;
    xi[tp.team.abbreviation] = (tp.players || []).map((p) => p.player?.longName).filter(Boolean);
  }
  const countByTeam = {};
  const innings = (c.innings || []).map((inn) => {
    const abbr = inn.team?.abbreviation;
    countByTeam[abbr] = (countByTeam[abbr] || 0) + 1;
    const allOut = inn.wickets >= 10;
    const score = `${inn.runs ?? 0}${allOut ? "" : "/" + (inn.wickets ?? 0)} (${inn.overs ?? 0} ov)`;
    const batting = (inn.inningBatsmen || [])
      .filter((b) => b.battedType === "yes" && b.player)
      .map((b) => {
        const row = {
          p: b.player.longName, id: b.player.id,
          r: b.runs ?? 0, b: b.balls ?? 0, f: b.fours ?? 0, s: b.sixes ?? 0,
          out: !!b.isOut, how: (b.dismissalText?.long || b.dismissalText?.short || "").trim(),
        };
        const kind = b.isOut ? fielderKind(b.dismissalText?.short) : null;
        if (kind) {
          let fielders = (b.dismissalFielders || []).map((f) => f.player?.longName).filter(Boolean);
          if (!fielders.length && kind === "catch" && b.dismissalBowler) fielders = [b.dismissalBowler.longName]; // caught & bowled
          if (fielders.length) { row.kind = kind; row.fielders = fielders; }
        }
        return row;
      });
    const bowling = (inn.inningBowlers || [])
      .filter((b) => b.player && (b.bowledType === "yes" || b.overs > 0))
      .map((b) => ({ p: b.player.longName, id: b.player.id, o: String(b.overs ?? 0), m: b.maidens ?? 0, r: b.conceded ?? 0, w: b.wickets ?? 0 }));
    return { team: abbr, label: `${inn.team?.longName || abbr} ${ORD[countByTeam[abbr]] || ""} innings`, score, batting, bowling };
  });
  return { status: STATE[m.state] || "live", statusText: m.statusText || m.status || "", xi, innings };
}

async function fetchMatch(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "en-GB,en;q=0.9",
    },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const html = await res.text();
  const hit = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!hit) throw new Error(`No scorecard data found on ${url} (Cricinfo may have changed its page)`);
  const data = JSON.parse(hit[1])?.props?.appPageProps?.data;
  if (!data?.match) throw new Error(`Scorecard data on ${url} is not in the expected shape`);
  return transform(data);
}

async function main() {
  const fixtures = JSON.parse(await readFile(MATCHES_FILE, "utf8"));
  let saved = { updated: null, matches: {} };
  try { saved = JSON.parse(await readFile(SCORES_FILE, "utf8")); } catch { /* first run */ }

  const today = new Date().toISOString().slice(0, 10);
  const errors = [];
  let changed = false;

  for (const fx of fixtures) {
    if (!fx.url) continue;
    if (fx.start && fx.start > today) { console.log(`${fx.name}: not started yet`); continue; }
    const prev = saved.matches[fx.id];
    if (prev && prev.status === "result" && !REFETCH_ALL) { console.log(`${fx.name}: finished, skipping`); continue; }
    try {
      const next = await fetchMatch(fx.url);
      const before = JSON.stringify(prev ? { ...prev, fetchedAt: undefined } : null);
      if (before !== JSON.stringify({ ...next, fetchedAt: undefined })) {
        saved.matches[fx.id] = { ...next, fetchedAt: new Date().toISOString() };
        changed = true;
        console.log(`${fx.name}: updated (${next.statusText})`);
      } else {
        console.log(`${fx.name}: no change`);
      }
    } catch (e) {
      errors.push(`${fx.name}: ${e.message}`);
    }
  }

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
