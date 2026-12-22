import { parse } from "node-html-parser";
import { tppcTime } from "./ranking_time.js";
import { getLeaderboard, upsertLeaderboard } from "./storage.js";

export const RADIO_DRIVE_URL = "https://www.tppcrpg.net/radio_tower.php";
const CACHE_KEY = "radio:drive";
const CACHE_MS = 5 * 60_000;

function text(node) {
  return (node?.text || "").replace(/\s+/g, " ").trim();
}

function points(value) {
  const count = /^(\d+|\d{1,3}(?:,\d{3})+)(?: points?)?$/i.exec(value)?.[1];
  return Number(count?.replace(/,/g, ""));
}

function requests(root, heading) {
  const section = root.querySelectorAll(".tower-section").find(node => heading.test(text(node.querySelector("h2"))));
  // Only the public cards describe requests. The donation forms list the signed-in trainer's inventory.
  return (section?.querySelectorAll(".tower-requests .tower-request") || []).map(card => ({
    label: text(card.querySelector(".tower-request-label")),
    name: text(card.querySelector(".tower-request-info strong")),
    multiplier: Number(/^[×x]\s*(\d+) points?$/i.exec(text(card.querySelector(".tower-request-points")))?.[1]),
  }));
}

// Only pass through the public rule. Other messages here can describe the trainer's own progress.
const publicLimit = /^Pok[eé]mon that aren['’]t requested today are accepted until you['’]ve earned [\d,]+ points; requested Pok[eé]mon and items are always accepted\.$/i;

function antennaProgress(root) {
  const progress = text(root.querySelector(".tower-section .mission-progress em"));
  const match = /^Antenna:\s*([\d,]+)\s*\/\s*([\d,]+) points?(?:\s*\((.+)\))?$/i.exec(progress);
  if (!match) throw new Error("Missing Radio Tower antenna progress.");
  const current = points(match[1]);
  const goal = points(match[2]);
  return { points: current, goal, status: match[3] || (current >= goal ? "Full strength!" : "In progress") };
}

function tableRows(root, label, headers) {
  const table = root.querySelectorAll("table.content-table").find(node =>
    node.getAttribute("aria-label")?.replace(/’/g, "'") === label);
  if (table?.querySelectorAll("th").map(text).join("|") !== headers) {
    throw new Error("Missing Radio Tower table " + label);
  }
  const rows = table.querySelectorAll("tr").map(tr => tr.querySelectorAll("td")).filter(cells => cells.length);
  if (!rows.length) throw new Error("Missing Radio Tower rows for " + label);
  return rows;
}

function standings(root, teams) {
  const rows = teams
    ? tableRows(root, "This Week's Team Race", "Standing|Team|Points")
    : tableRows(root, "This Week's Standings", "Standing|Trainer Name|Faction|Points");
  if (rows.length === 1 && rows[0].length === 1 &&
      /^(?:no (?:one|teams?|trainers?|listeners?|donations?|donors?|points?|entries|standings|results)|nobody)\b/i.test(text(rows[0][0]))) {
    return [];
  }
  return rows.map(cells => {
    if (cells.length !== (teams ? 3 : 4)) throw new Error("Invalid Radio Tower standings row.");
    const rank = text(cells[0]).replace(/^#/, "");
    const name = text(cells[1]);
    const score = points(text(cells.at(-1)));
    if (teams) return { rank, name, points: score };
    const href = cells[1].querySelector("a")?.getAttribute("href") || "";
    const trainerId = /profile\.php\?id=(\d+)/i.exec(href)?.[1] || null;
    return { rank, name, trainerId, faction: text(cells[2]), points: score };
  });
}

const isCount = n => Number.isSafeInteger(n) && n >= 0;
const hasText = value => typeof value === "string" && value.length > 0;
const validRequest = row => hasText(row?.label) && hasText(row.name) && isCount(row.multiplier) && row.multiplier > 0;
const validStanding = row => /^[1-9]\d*$/.test(row?.rank) && hasText(row.name) && isCount(row.points);

function validDrive(data) {
  const { pokemon, items, limit, antenna, teams, lastWeek, trainers } = data || {};
  return [pokemon, items].every(rows => Array.isArray(rows) && rows.length && rows.every(validRequest))
    && (!limit || publicLimit.test(limit))
    && isCount(antenna?.points) && isCount(antenna.goal) && antenna.goal > 0 && hasText(antenna.status)
    && Array.isArray(teams) && teams.every(validStanding)
    && Array.isArray(lastWeek) && lastWeek.length > 0 && lastWeek.every(row => hasText(row?.label) && hasText(row.value))
    && Array.isArray(trainers) && trainers.every(row => validStanding(row) && hasText(row.faction));
}

export function parseRadioDrive(html) {
  const root = parse(String(html || ""));
  const limit = text(root.querySelector(".tower-section .tower-limit"));
  const data = {
    pokemon: requests(root, /^Donate a Pok[eé]mon$/i),
    items: requests(root, /^Donate an Item$/i),
    limit: publicLimit.test(limit) ? limit : null,
    antenna: antennaProgress(root),
    teams: standings(root, true),
    lastWeek: tableRows(root, "Last Week", "Last Week").map(cells => {
      if (cells.length !== 2) throw new Error("Invalid Radio Tower summary row.");
      return { label: text(cells[0]), value: text(cells[1]) };
    }),
    trainers: standings(root, false),
  };
  if (!validDrive(data)) throw new Error("Invalid Radio Tower drive data.");
  return data;
}

export async function getRadioDrive(client) {
  const cached = await getLeaderboard({ challenge: CACHE_KEY });
  const now = tppcTime();
  if (cached?.updatedAt >= now.startOf("day").toMillis() && cached.updatedAt <= now.toMillis() &&
      now.toMillis() - cached.updatedAt < CACHE_MS && validDrive(cached.payload)) {
    return { data: cached.payload, updatedAt: cached.updatedAt };
  }
  const data = parseRadioDrive(await client.fetchPage(RADIO_DRIVE_URL));
  const updatedAt = Date.now();
  if (!now.hasSame(tppcTime(updatedAt), "day")) throw new Error("TPPC day changed while fetching Radio Tower.");
  await upsertLeaderboard({ challenge: CACHE_KEY, payload: data });
  return { data, updatedAt };
}
