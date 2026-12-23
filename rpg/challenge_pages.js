// Public results from TPPC pages that serve multiple challenge tabs.
import { parse } from "node-html-parser";
import { loadChallengeView } from "./challenge_cache.js";

export function getText(node) {
  if (!node) return "";
  return String(node.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeHtml(html) {
  return String(html || "").replace(/<a\s+[^>]*>[^<]*?(?=<\/td>)/gi, (m) => `${m}</a>`);
}

function tableRoot(source) {
  return source?.querySelectorAll ? source : parse(normalizeHtml(source));
}

export function parseTrainerCell(cell) {
  const link = cell?.querySelector?.("a");
  const name = getText(link || cell);
  const href = link?.getAttribute?.("href") || "";
  const m = /profile\.php\?id=(\d+)/i.exec(href);
  return { trainerId: m?.[1] || null, name };
}

const SPEED_COLUMNS = "standing|trainer name|faction|total moves|total time";
const SCORE = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;

export class ChallengeTableError extends Error {}

export function parseSpeedTower(html) {
  const rows = eventTableRows(html, /^Today's Fastest$/i, SPEED_COLUMNS, "today's speed tower standings");
  if (rows.length === 1 && rows[0].length === 1 &&
      /^Set today['’]s fastest time and get a special prize!$/i.test(getText(rows[0][0]))) return [];
  return rows.map(cells => {
    const rank = /^Today['’]s #(\d+)$/i.exec(getText(cells[0]))?.[1];
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const moves = getText(cells[3]);
    const time = getText(cells[4]);
    if (cells.length !== 5 || !rank || !name || !SCORE.test(moves) || !time) {
      throw new ChallengeTableError("Invalid Speed Tower standings row.");
    }
    return { rank, trainer: name, trainerId, faction: getText(cells[2]), moves, time };
  });
}

// Each event page has several tables with the same CSS class. On Roulette
// even the columns are identical for weekly and monthly results.
export function eventTableRows(html, heading, columns, label) {
  const root = tableRoot(html);
  const tables = root.querySelectorAll(label ? "table" : "table.content-table, table.ranks");
  // Speed Tower labels identify each table even when a notice sits between
  // it and its heading. Older pages only have the heading.
  const tableLabel = node => node.getAttribute("aria-label")?.replace(/’/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
  const labeled = label && tables.find(node => tableLabel(node) === label);
  const hasColumns = table => table.querySelectorAll("th")
    .map(cell => getText(cell).toLowerCase().replace("pokémon", "pokemon")).join("|") === columns;
  const table = labeled || tables.find(candidate => {
    if (label && tableLabel(candidate)) return false;
    let previous = candidate.previousElementSibling;
    if (label && previous?.classList.contains("content-intro")) previous = previous.previousElementSibling;
    return (!heading || heading.test(getText(previous).replace(/’/g, "'"))) && hasColumns(candidate);
  });
  if (!table || (labeled && !hasColumns(labeled))) throw new ChallengeTableError("Missing challenge standings table.");
  const rows = table.querySelectorAll("tr").map(row => row.querySelectorAll("td")).filter(cells => cells.length);
  if (!rows.length) throw new ChallengeTableError("Missing challenge standings rows.");
  return rows;
}

export function parseSpeedHallOfFame(html) {
  const rows = eventTableRows(html, /^Records$/i, SPEED_COLUMNS, "speed tower records");
  const out = [];
  let foundRecord = false;
  for (const cells of rows) {
    const standing = getText(cells[0]).replace(/’/g, "'");
    let kind;
    if (/^Fastest Ever$/i.test(standing)) kind = "ever";
    else if (/^Yesterday's Fastest$/i.test(standing)) kind = "yesterday";
    else if (/^(January|February|March|April|May|June|July|August|September|October|November|December|This Month)'s Fastest$/i.test(standing)) kind = "month";
    else continue; // Never include the signed-in trainer's personal record.

    foundRecord = true;
    if (cells.length === 2 && cells[1].getAttribute("colspan") === "4") continue;
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const moves = getText(cells[3]);
    const time = getText(cells[4]);
    if (cells.length !== 5 || !name || !SCORE.test(moves) || !time) {
      throw new Error("Invalid Speed Tower record.");
    }
    out.push({ standing, kind, trainer: name, trainerId, faction: getText(cells[2]), moves, time });
  }
  if (!foundRecord) throw new Error("Missing public Speed Tower records.");
  return out;
}

function validSpeedTiers(tiers) {
  return Array.isArray(tiers) && tiers.length >= 3
    && tiers.every(row => /^.+ Tier$/i.test(row?.tier) && /^\d[\d,]* moves? or fewer$/i.test(row?.limit))
    && new Set(tiers.map(row => row.tier.toLowerCase())).size === tiers.length;
}

function parseSpeedTiers(html) {
  const rows = eventTableRows(html, /^This Month's Tiers$/i, "tier|best run of the month", "this month's speed tower tiers");
  const tiers = rows.map(cells => {
    if (cells.length !== 2) throw new Error("Invalid Speed Tower tier row.");
    return { tier: getText(cells[0]), limit: getText(cells[1]) };
  });
  if (!validSpeedTiers(tiers)) throw new Error("Incomplete Speed Tower tiers.");
  return tiers;
}

function parseScoreTable(html, heading, scoreKey, dated = false) {
  const columns = "standing|trainer name|faction|" + (dated ? "battle date|" : "") + scoreKey;
  const rows = eventTableRows(html, heading, columns);
  if (rows.length === 1 && rows[0].length === 1) {
    const notice = getText(rows[0][0]);
    if (/^(?:no (?:pok[eé]mon|one|trainers?|scores?|battles?|entries|results|standings|winners?|runs?)\b|nobody\b)/i.test(notice)) {
      return [];
    }
  }
  return rows.map(cells => {
    const rank = getText(cells[0]);
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const score = getText(cells.at(-1));
    if (cells.length !== (dated ? 5 : 4) || !/^#?\d+$/.test(rank) || !name ||
        !SCORE.test(score)) {
      throw new Error("Invalid challenge standings row.");
    }
    return {
      rank, trainer: name, trainerId, faction: getText(cells[2]),
      ...(dated ? { battleDate: getText(cells[3]) } : {}),
      [scoreKey]: score,
    };
  });
}

export function parseSafariZone(html, period = "daily") {
  const heading = period === "weekly" ? /^This Week's Standings$/i : /^Today's Standings$/i;
  return parseScoreTable(html, heading, "points");
}

const ROULETTE_HEADINGS = {
  daily: /^Standings for [a-z]+ \d{1,2}, \d{4}$/i,
  weekly: /^Standings for [a-z]+ \d{1,2}, \d{4} through [a-z]+ \d{1,2}, \d{4}$/i,
  monthly: /^Standings for [a-z]+ \d{4}$/i,
};

export function parseRoulette(html, period = "daily") {
  return parseScoreTable(html, ROULETTE_HEADINGS[period], "wins", period !== "daily");
}

const TIERS = "rpginfo:speed_tiers";
export const SPEED_PAGE = {
  prepare: tableRoot,
  url: "https://www.tppcrpg.net/speed_tower.php",
  fetchOptions: { retryGatewayErrors: true },
  parsers: {
    speedtower: html => ({ rows: parseSpeedTower(html) }),
    speed_hof: html => ({ rows: parseSpeedHallOfFame(html) }),
    [TIERS]: html => ({ tiers: parseSpeedTiers(html) }),
  },
};

export const SAFARI_PAGE = {
  prepare: tableRoot,
  url: "https://www.tppcrpg.net/safari_zone.php",
  parsers: {
    safarizone: html => ({ rows: parseSafariZone(html) }),
    safarizone_weekly: html => ({ rows: parseSafariZone(html, "weekly") }),
  },
};

export const ROULETTE_PAGE = {
  prepare: tableRoot,
  url: "https://www.tppcrpg.net/roulette.php",
  parsers: {
    roulette: html => ({ rows: parseRoulette(html) }),
    roulette_weekly: html => ({ rows: parseRoulette(html, "weekly") }),
    roulette_monthly: html => ({ rows: parseRoulette(html, "monthly") }),
  },
};

export async function getSpeedTiers(client) {
  const { payload } = await loadChallengeView(client, SPEED_PAGE, TIERS, data => validSpeedTiers(data?.tiers));
  return payload.tiers;
}
