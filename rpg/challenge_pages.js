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

export function parseSpeedTower(html) {
  const rows = eventTableRows(html, /^Today's Fastest$/i, "standing|trainer name|faction|total moves|total time");
  if (rows.length === 1 && rows[0].length === 1 &&
      /^Set today['’]s fastest time and get a special prize!$/i.test(getText(rows[0][0]))) return [];
  return rows.map(cells => {
    const rank = /^Today['’]s #(\d+)$/i.exec(getText(cells[0]))?.[1];
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const moves = getText(cells[3]);
    const time = getText(cells[4]);
    if (cells.length !== 5 || !rank || !name || !/^\d+$/.test(moves) || !time) {
      throw new Error("Invalid Speed Tower standings row.");
    }
    return { rank, trainer: name, trainerId, faction: getText(cells[2]), moves, time };
  });
}

// Each event page has several tables with the same CSS class. On Roulette
// even the columns are identical for weekly and monthly results.
export function eventTableRows(html, heading, columns) {
  const root = tableRoot(html);
  const table = root.querySelectorAll("table.content-table, table.ranks").find(candidate => {
    if (heading && !heading.test(getText(candidate.previousElementSibling).replace(/’/g, "'"))) return false;
    const headers = candidate.querySelectorAll("th").map(cell => getText(cell).toLowerCase().replace("pokémon", "pokemon"));
    return headers.join("|") === columns;
  });
  if (!table) throw new Error("Missing challenge standings table.");
  const rows = table.querySelectorAll("tr").map(row => row.querySelectorAll("td")).filter(cells => cells.length);
  if (!rows.length) throw new Error("Missing challenge standings rows.");
  return rows;
}

export function parseSpeedHallOfFame(html) {
  const rows = eventTableRows(html, /^Records$/i, "standing|trainer name|faction|total moves|total time");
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
    if (cells.length !== 5 || !name || !/^\d+$/.test(moves) || !time) {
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
  const root = tableRoot(html);
  const heading = root.querySelectorAll("h2").find(node => /^This Month['’]s Tiers$/i.test(getText(node)));
  let table = heading?.nextElementSibling;
  if (table?.classList.contains("content-intro")) table = table.nextElementSibling;
  if (table?.tagName !== "TABLE" ||
      table.querySelectorAll("th").map(getText).join("|").toLowerCase() !== "tier|best run of the month") {
    throw new Error("Missing Speed Tower tier table.");
  }
  const tiers = table.querySelectorAll("tr").filter(row => !row.querySelector("th")).map(row => {
    const cells = row.querySelectorAll("td");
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
        !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(score)) {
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
