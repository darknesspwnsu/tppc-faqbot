// rpg/leaderboard.js
//
// Cached leaderboards for TPPC RPG challenges.

import { parse } from "node-html-parser";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

import { findPokedexEntry, parsePokemonQuery } from "./pokedex.js";
import { createRpgClientFactory } from "./client_factory.js";
import { captureGauntletDay } from "./winners_circle.js";
import { tppcTime, rankingSnapshotMs, TRAINING_CHALLENGE_RESET_HOUR } from "./ranking_time.js";
import { normalizeKey } from "../shared/pokename_utils.js";
import {
  buildDidYouMeanButtons,
  buildDidYouMeanCustomId,
  splitDidYouMeanCustomId,
  enforceDidYouMeanUser,
} from "../shared/did_you_mean.js";
import {
  getLeaderboard, upsertLeaderboard, incrementLeaderboardHistory,
  getLeaderboardHistoryTop, recordTrainingChallengeWeek,
} from "./storage.js";
import { logger } from "../shared/logger.js";
import { metrics } from "../shared/metrics.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { hasRpgCredentials, requireRpgCredentials } from "./credentials.js";
import {
  fetchCustomLeaderboardForGuild,
  fetchCustomLeaderboardEntries,
  fetchCustomLeaderboardEntry,
} from "../contests/custom_leaderboard.js";
import { isAdminOrPrivileged } from "../auth.js";
import { buildLeaderboardReplies } from "../shared/leaderboard_embed.js";

const USER_MENTION_ONLY = { allowedMentions: { parse: ["users"] } };

function replyWithUserMentions(message, payload) {
  if (typeof payload === "string") {
    return message.reply({ content: payload, ...USER_MENTION_ONLY });
  }
  return message.reply({ ...payload, ...USER_MENTION_ONLY });
}

const RANKING_HOUR = 5;
const CHALLENGES = {
  gauntlet: {
    key: "gauntlet",
    name: "Battle Gauntlet",
    emptyText: "No one has completed the Battle Gauntlet today.",
    url: "https://www.tppcrpg.net/gauntlet.php",
    ttlMs: 5 * 60_000,
  },
  tc: {
    key: "tc",
    name: "Training Challenge",
    snapshotHour: 7,
    url: "https://www.tppcrpg.net/ranks_training.php",
    ttlMs: 24 * 60 * 60_000,
  },
  safarizone: {
    key: "safarizone",
    name: "Safari Zone",
    period: "daily",
    emptyText: "No Pokémon have been submitted to the Catching Contest today.",
    url: "https://www.tppcrpg.net/safari_zone.php",
    ttlMs: 5 * 60_000,
  },
  safarizone_weekly: {
    key: "safarizone_weekly",
    name: "Safari Zone (Weekly)",
    period: "weekly",
    emptyText: "No Pokémon have been submitted to the Catching Contest this week.",
    url: "https://www.tppcrpg.net/safari_zone.php",
    ttlMs: 5 * 60_000,
  },
  speedtower: {
    key: "speedtower",
    name: "Speed Tower",
    url: "https://www.tppcrpg.net/speed_tower.php",
    ttlMs: 5 * 60_000,
  },
  speed_hof: {
    key: "speed_hof",
    name: "Speed Tower Hall of Fame",
    url: "https://www.tppcrpg.net/speed_tower.php",
    ttlMs: 5 * 60_000,
  },
  roulette: {
    key: "roulette",
    name: "Battle Roulette",
    period: "daily",
    url: "https://www.tppcrpg.net/roulette.php",
    ttlMs: 5 * 60_000,
  },
  roulette_weekly: {
    key: "roulette_weekly",
    name: "Battle Roulette (Weekly)",
    period: "weekly",
    url: "https://www.tppcrpg.net/roulette.php",
    ttlMs: 5 * 60_000,
  },
  roulette_monthly: {
    key: "roulette_monthly",
    name: "Battle Roulette (Monthly)",
    period: "monthly",
    url: "https://www.tppcrpg.net/roulette.php",
    ttlMs: 5 * 60_000,
  },
  trainers: {
    key: "trainers",
    name: "Top Trainers",
    snapshotHour: RANKING_HOUR,
    maxRows: 20,
    url: "https://www.tppcrpg.net/ranks_team.php",
    ttlMs: 5 * 60_000,
  },
  faction: {
    key: "faction",
    name: "Top Trainers by Faction",
    maxRows: 5,
    url: "https://www.tppcrpg.net/top_trainers.php",
    ttlMs: 5 * 60_000,
  },
  factionpoints: {
    key: "factionpoints",
    name: "Top Trainers by Faction Points",
    snapshotHour: RANKING_HOUR,
    maxRows: 20,
    url: "https://www.tppcrpg.net/ranks_faction.php",
    ttlMs: 5 * 60_000,
  },
  pokemon_overall: {
    key: "pokemon_overall",
    name: "Top Pokemon",
    snapshotHour: RANKING_HOUR,
    url: "https://www.tppcrpg.net/ranks_individual.php",
    ttlMs: 5 * 60_000,
  },
};

const HISTORY_CAPTURE_WINDOW_MINUTES = 10;

const pokemonCache = new Map(); // Pokédex key -> { entry, rows, updatedAt }

const ALIASES = new Map([
  ["gauntlet", "gauntlet"],
  ["tc", "tc"],
  ["training", "tc"],
  ["trainingchallenge", "tc"],
  ["safarizone", "safarizone"],
  ["safari", "safarizone"],
  ["sz", "safarizone"],
  ["speedtower", "speedtower"],
  ["speed", "speedtower"],
  ["roulette", "roulette"],
  ["battleroulette", "roulette"],
  ["br", "roulette"],
  ["swarm", "swarm"],
]);

const SPEED_HOF_TOKENS = new Set(["halloffame", "hof", "overall", "roundup"]);

function resolveChallengeKey(sub, args) {
  const base = ALIASES.get(sub);
  if (!CHALLENGES[base]) return null;
  if (!args.length) return base;
  if (args.length !== 1 || !CHALLENGES[base].period) return null;
  const period = args[0].toLowerCase();
  const key = period === "daily" ? base : `${base}_${period}`;
  return CHALLENGES[key]?.period === period ? key : null;
}

function getText(node) {
  if (!node) return "";
  return String(node.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeHtml(html) {
  return String(html || "").replace(/<a\s+[^>]*>[^<]*?(?=<\/td>)/gi, (m) => `${m}</a>`);
}

function isHeaderRank(rankText) {
  const value = String(rankText || "").trim().toLowerCase();
  return value === "standing" || value === "rank";
}

function isHeaderRow(row) {
  const rank = String(row?.rank || "").trim().toLowerCase();
  const trainer = String(row?.trainer || "").trim().toLowerCase();
  const faction = String(row?.faction || "").trim().toLowerCase();
  const pokemon = String(row?.pokemon || "").trim().toLowerCase();
  if (isHeaderRank(rank)) return true;
  if (trainer === "trainer name") return true;
  if (faction === "faction") return true;
  if (pokemon === "pokémon" || pokemon === "pokemon") return true;
  return false;
}

function parseTrainerCell(cell) {
  const link = cell?.querySelector?.("a");
  const name = getText(link || cell);
  const href = link?.getAttribute?.("href") || "";
  const m = /profile\.php\?id=(\d+)/i.exec(href);
  return { trainerId: m?.[1] || null, name };
}

function parseRanksTable(html, { minCells, parseRow }) {
  const root = parse(normalizeHtml(html));
  const table = root.querySelector("table.ranks");
  if (!table) return [];
  const rows = table.querySelectorAll("tr");
  const out = [];
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (cells.length < minCells) continue;
    const rank = getText(cells[0]);
    if (isHeaderRank(rank)) continue;
    const parsed = parseRow(cells);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseSpeedTower(html) {
  const root = parse(normalizeHtml(html));
  const rows = root.querySelectorAll("tr");
  const out = [];
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (cells.length < 5) continue;
    const rankText = getText(cells[0]);
    if (!rankText.toLowerCase().includes("today")) continue;
    const { trainerId, name } = parseTrainerCell(cells[1]);
    out.push({
      rank: rankText,
      trainer: name,
      trainerId,
      faction: getText(cells[2]),
      moves: getText(cells[3]),
      time: getText(cells[4]),
    });
  }
  return out;
}

// Each event page has several tables with the same CSS class. On Roulette
// even the columns are identical for weekly and monthly results.
function eventTableRows(html, heading, columns) {
  const root = parse(normalizeHtml(html));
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

function parseSpeedHallOfFame(html) {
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

function parseGauntlet(html) {
  const root = parse(normalizeHtml(html));
  const table = root.querySelectorAll("table.content-table").find((candidate) => {
    const headers = candidate.querySelectorAll("th").map(cell => getText(cell).toLowerCase());
    return headers.join("|") === "rank|trainer name|faction|wins";
  });
  // A login page or changed layout must never overwrite the last good result.
  if (!table) throw new Error("Battle Gauntlet standings table missing.");
  const rows = [];
  for (const row of table.querySelectorAll("tr")) {
    const cells = row.querySelectorAll("td");
    if (!cells.length) continue;
    if (cells.length === 1 && /no one has completed the battle gauntlet today/i.test(getText(row))) {
      return [];
    }
    const rank = getText(cells[0]);
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const wins = getText(cells[3]);
    if (cells.length !== 4 || !rank || !name || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(wins)) {
      throw new Error("Invalid Battle Gauntlet standings row.");
    }
    rows.push({ rank, trainer: name, trainerId, faction: getText(cells[2]), wins });
  }
  if (!rows.length) throw new Error("Battle Gauntlet standings missing.");
  return rows;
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

function parseSafariZone(html, period = "daily") {
  const heading = period === "weekly" ? /^This Week's Standings$/i : /^Today's Standings$/i;
  return parseScoreTable(html, heading, "points");
}

const ROULETTE_HEADINGS = {
  daily: /^Standings for [a-z]+ \d{1,2}, \d{4}$/i,
  weekly: /^Standings for [a-z]+ \d{1,2}, \d{4} through [a-z]+ \d{1,2}, \d{4}$/i,
  monthly: /^Standings for [a-z]+ \d{4}$/i,
};

function parseRoulette(html, period = "daily") {
  return parseScoreTable(html, ROULETTE_HEADINGS[period], "wins", period !== "daily");
}

// v9 uses the same five-column layout for several rankings. Match both
// variable columns so points can never be displayed as Pokémon levels.
function parseRankings(html, detail, metric) {
  const rows = eventTableRows(html, null, `rank|trainer name|${detail}|${metric}|number`);
  if (rows.length === 1 && rows[0].length === 1 &&
      /^(no (?:pok[eé]mon|trainers?|entries|rankings?|results|one)\b|nobody\b)/i.test(getText(rows[0][0]))) {
    return [];
  }
  return rows.map(cells => {
    // The site appends movement, e.g. "24 (Up 1)", to some rank cells.
    const position = /^#?([\d,]+)(?:\s*\([^)]*\))?$/.exec(getText(cells[0]));
    const rank = position?.[1].replace(/,/g, "");
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const label = getText(cells[2]);
    const rawScore = getText(cells[3]);
    const points = metric === "points" && /^([\d,]+)(?:\s*\(([^)]+)\))?$/.exec(rawScore);
    const score = points ? points[1] : rawScore;
    const number = getText(cells[4]).replace(/^#/, "").replace(/,/g, "");
    if (cells.length !== 5 || !/^[1-9]\d*$/.test(rank) || !name || !label ||
        !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(score) || !/^\d+$/.test(number)) {
      throw new Error("Invalid TPPC rankings row.");
    }
    return {
      rank, trainer: name, trainerId: trainerId || number, [detail]: label, [metric]: score, number,
      ...(points?.[2] ? { factionRank: points[2] } : {}),
    };
  });
}

function parsePokemonRanks(html) {
  return parseRankings(html, "pokemon", "level");
}

function parseTrainerRanks(html) {
  return parseRankings(html, "faction", "level");
}

function parseFactionPoints(html) {
  return parseRankings(html, "faction", "points");
}

function parseSwarm(html) {
  return parseRanksTable(html, {
    minCells: 3,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        spotted: getText(cells[2]),
      };
    },
  });
}

function parsePokemonPager(html) {
  const root = parse(String(html || ""));
  const pager = root.querySelector(".legacy-pager, .pagination");
  const match = /Page\s+(\d+)\s+of\s+([\d,]+)/i.exec(getText(pager || root));
  if (!match) {
    if (pager) throw new Error("Unreadable Pokémon rankings pagination.");
    return null;
  }
  const page = Number(match[1]);
  const total = Number(match[2].replace(/,/g, ""));
  if (!Number.isSafeInteger(total) || page < 1 || page > total) {
    throw new Error("Invalid Pokémon rankings pagination.");
  }
  return { page, total };
}

function parsePokemonPageCount(html) {
  return parsePokemonPager(html)?.total ?? 1;
}

function formatVariantLabel(variant) {
  if (!variant) return "";
  return variant[0].toUpperCase() + variant.slice(1);
}

function formatVariantName(variant, name) {
  if (!variant) return name;
  return `${formatVariantLabel(variant)}${name}`;
}

function rankingNames(entry, variant) {
  const names = [normalizeKey(entry.name)];
  // Form zero may appear as either "Arceus" or "Arceus (Normal)".
  if (entry.key.endsWith("-0") && entry.name.includes(" (")) {
    names.push(normalizeKey(entry.name.split(" (")[0]));
  }
  const variants = variant ? [variant] : ["", "golden", "shiny", "dark"];
  return new Set(variants.flatMap(prefix => names.map(name => prefix + name)));
}

function buildPokemonSuggestions(suggestions, variant) {
  return suggestions.map((name) => {
    if (!variant) {
      return { label: name, query: name };
    }
    return {
      label: formatVariantName(variant, name),
      query: `${variant}${name}`,
    };
  });
}

function buildLeaderboardDidYouMeanButtons(suggestions, count, userId) {
  const enc = (s) => encodeURIComponent(String(s ?? "").slice(0, 80));
  return buildDidYouMeanButtons(suggestions, ({ label, query }) => {
    const rest = `pokemon ${query}${count ? ` ${count}` : ""}`;
    return { label, customId: buildDidYouMeanCustomId("lb_retry", userId, enc(rest)) };
  });
}

async function disableInteractionButtons(interaction) {
  const rows = interaction.message?.components || [];
  if (!rows.length) {
    await interaction.deferUpdate().catch(() => {});
    return;
  }

  const disabledRows = rows.map((row) => {
    const newRow = new ActionRowBuilder();
    for (const component of row.components || []) {
      const button = ButtonBuilder.from(component).setDisabled(true);
      newRow.addComponents(button);
    }
    return newRow;
  });

  await interaction.update({ components: disabledRows }).catch(async () => {
    await interaction.deferUpdate().catch(() => {});
  });
}

function formatRouletteDate(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const match = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/.exec(text);
  if (!match) return text;
  const monthMap = {
    January: "Jan",
    February: "Feb",
    March: "Mar",
    April: "Apr",
    May: "May",
    June: "Jun",
    July: "Jul",
    August: "Aug",
    September: "Sep",
    October: "Oct",
    November: "Nov",
    December: "Dec",
  };
  const shortMonth = monthMap[match[1]] || match[1].slice(0, 3);
  return `${shortMonth} ${match[2]}, ${match[3]}`;
}

function numericValue(raw) {
  if (raw == null || String(raw).trim() === "") return "?";
  const value = Number(String(raw ?? "").replace(/,/g, ""));
  return Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 20 }) : String(raw || "?");
}

function formatMoves(raw) {
  const moves = numericValue(raw);
  return `${moves} move${moves === "1" ? "" : "s"}`;
}

function standingsRows(challengeKey, rows, limit = 5) {
  const entries = rows.filter(row => !isHeaderRow(row));
  // The v9 score tables can have more than five trainers in the top five places.
  const shown = CHALLENGES[challengeKey]?.period || challengeKey === "tc"
    ? entries.filter(row => Number(String(row.rank).replace(/^#/, "")) <= limit)
    : entries.slice(0, limit);
  return shown.map(row => {
    const entry = { rank: row.rank, name: row.trainer };
    const faction = row.faction ? `(${row.faction})` : "";
    if (challengeKey === "speedtower") {
      return { ...entry, valueText: formatMoves(row.moves ?? row.floor), detail: [faction, row.time].filter(Boolean).join(" • ") };
    }
    if (challengeKey === "gauntlet" || challengeKey.startsWith("roulette")) {
      const wins = Number(String(row.wins ?? "").replace(/,/g, ""));
      const date = row.battleDate ? formatRouletteDate(row.battleDate) : "";
      return { ...entry, valueText: `${numericValue(row.wins)} win${wins === 1 ? "" : "s"}`, detail: [faction, date].filter(Boolean).join(" • ") };
    }
    if (challengeKey === "safarizone" || challengeKey === "safarizone_weekly") {
      return { ...entry, valueText: `${numericValue(row.points)} points`, detail: faction || row.pokemon };
    }
    if (challengeKey === "factionpoints") {
      return {
        ...entry, valueText: `${numericValue(row.points)} points`,
        detail: [faction, row.factionRank, `ID ${row.number}`].filter(Boolean).join(" • "),
      };
    }
    if (["tc", "pokemon", "trainers", "faction"].includes(challengeKey)) {
      return { ...entry, valueText: `Lv ${numericValue(row.level)}`, detail: [row.pokemon, faction, row.number ? `ID ${row.number}` : ""].filter(Boolean).join(" • ") };
    }
    if (challengeKey === "swarm") {
      return { ...entry, valueText: `${numericValue(row.spotted)} spotted` };
    }
    return entry;
  });
}

async function replyLeaderboard(message, options) {
  for (const payload of buildLeaderboardReplies(options)) await message.reply(payload);
}

async function replyStandings(message, { title, key, rows, count = 5, updatedAt, emptyText }) {
  const shown = standingsRows(key, rows || [], count);
  const hour = CHALLENGES[key === "pokemon" ? "pokemon_overall" : key]?.snapshotHour;
  await replyLeaderboard(message, {
    title,
    leaderboardType: key,
    subtitle: shown.length ? `Top ${Math.min(count, shown.length)}` : undefined,
    rows: shown,
    emptyText: emptyText || `No leaderboard entries found for ${title}.`,
    footer: [
      hour ? `Rankings updated daily around ${hour} AM TPPC time` : "TPPC RPG",
      formatCacheAge(updatedAt),
    ].filter(Boolean).join(" · "),
  });
}

async function replyRanking(message, client, key, count, entry = null, variant = "") {
  const source = key === "pokemon" ? "pokemon_overall" : key;
  const title = entry ? formatVariantName(variant, entry.name) : CHALLENGES[source].name;
  let result;
  try {
    result = entry
      ? await getCachedPokemon({ entry, client })
      : await getCachedOrFetch(source, client);
  } catch (err) {
    logger.warn("leaderboard.fetch.failed", { challenge: key, error: logger.serializeError(err) });
    await message.reply(`❌ Unable to load ${title} rankings right now.`);
    return;
  }
  const selected = variant && rankingNames(entry, variant);
  const rows = selected
    ? result.rows.filter(row => selected.has(normalizeKey(row.pokemon)))
    : result.rows;
  await replyStandings(message, { title, key, rows, count, updatedAt: result.updatedAt });
}

function hallOfFameRows(rows) {
  const byKind = {};
  for (const row of rows || []) {
    if (row?.kind && !byKind[row.kind]) byKind[row.kind] = row;
  }
  return [
    ["ever", "Fastest Ever"],
    ["month", byKind.month?.standing || getEtMonthLabel()],
    ["yesterday", "Yesterday's Fastest"],
  ].map(([kind, name]) => {
    const row = byKind[kind];
    if (!row) return { rank: false, name, valueText: "not set" };
    return {
      rank: false,
      name,
      valueText: row.trainer,
      detail: [row.faction ? `(${row.faction})` : "", formatMoves(row.moves), row.time || "time ?"].filter(Boolean).join(" • "),
    };
  });
}

function getEtMonthLabel() {
  const month = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "long",
  }).format(new Date());
  return `${month}'s Fastest`;
}

function formatCacheAge(updatedAtMs) {
  if (!updatedAtMs) return "";
  const diffMs = Date.now() - updatedAtMs;
  if (!Number.isFinite(diffMs) || diffMs < 0) return "";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "cached just now";
  if (mins < 60) return `cached ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `cached ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `cached ${days}d ago`;
}

function normalizeCommandToken(token) {
  return String(token ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function consumeQuotedToken(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { token: "", rest: "", quoted: false };
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    if (end === -1) return { error: "missing_quote" };
    const token = text.slice(1, end);
    const rest = text.slice(end + 1).trim();
    return { token, rest, quoted: true };
  }
  const match = text.match(/^(\S+)([\s\S]*)$/);
  if (!match) return { token: "", rest: "", quoted: false };
  return { token: match[1], rest: (match[2] || "").trim(), quoted: false };
}

async function fetchAndStore(challenge, client) {
  const html = await client.fetchPage(challenge.url);
  let rows = [];
  if (challenge.key === "speedtower") rows = parseSpeedTower(html);
  else if (challenge.key === "speed_hof") rows = parseSpeedHallOfFame(html);
  else if (challenge.key === "gauntlet") rows = parseGauntlet(html);
  else if (challenge.key.startsWith("safarizone")) rows = parseSafariZone(html, challenge.period);
  else if (challenge.key.startsWith("roulette")) rows = parseRoulette(html, challenge.period);
  else if (challenge.key === "tc" || challenge.key === "pokemon_overall") rows = parsePokemonRanks(html);
  else if (challenge.key === "trainers" || challenge.key === "faction") rows = parseTrainerRanks(html);
  else if (challenge.key === "factionpoints") rows = parseFactionPoints(html);
  await upsertLeaderboard({ challenge: challenge.key, payload: { rows } });
  return rows;
}

async function recordChallengeWinner({ challengeKey, rows }) {
  if (!rows?.length || challengeKey === "gauntlet") return false;
  const trainerId = String(rows[0].trainerId || "").trim();
  const trainerName = String(rows[0].trainer || "").trim();
  if (!trainerId && !trainerName) return false;
  await incrementLeaderboardHistory({ challenge: challengeKey, trainerId, trainerName });
  return true;
}

function getEtDayOfWeek() {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
  }).format(new Date());
  const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[short] ?? null;
}

function isHistoryScheduleDue({ hour, minute }, schedule, windowMinutes = 0) {
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
  const scheduleHour = Number(schedule?.hour);
  const scheduleMinute = Number(schedule?.minute);
  if (!Number.isFinite(scheduleHour) || !Number.isFinite(scheduleMinute)) return false;
  if (hour < scheduleHour) return false;
  const safeWindow = Math.max(0, Number(windowMinutes) || 0);
  const minuteWindow = Math.min(safeWindow, Math.max(0, scheduleMinute));
  const minMinute = Math.max(0, scheduleMinute - minuteWindow);
  if (hour === scheduleHour && minute < minMinute) return false;
  return true;
}

function scheduleHistoryCapture(client) {
  const schedules = [
    { key: "speedtower", hour: 23, minute: 58 },
    { key: "roulette", hour: 23, minute: 58 },
    // The existing Safari history records Saturday's weekly contest.
    { key: "safarizone_weekly", historyKey: "safarizone", hour: 22, minute: 0, days: [6] },
    { key: "roulette_weekly", hour: 23, minute: 58, days: [6] },
  ];

  const lastRunByKey = new Map();
  let nextGauntletCheck = 0;

  function getEtTimeParts() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    const minute = Number(parts.find((p) => p.type === "minute")?.value);
    return { hour, minute };
  }

  function getEtDateKey() {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }

  async function tick() {
    const { hour, minute } = getEtTimeParts();
    if (Number.isNaN(hour) || Number.isNaN(minute)) return;
    const day = getEtDayOfWeek();
    const dateKey = getEtDateKey();

    for (const schedule of schedules) {
      if (schedule.days && !schedule.days.includes(day)) continue;
      if (!isHistoryScheduleDue({ hour, minute }, schedule, HISTORY_CAPTURE_WINDOW_MINUTES)) {
        continue;
      }

      const lastKey = lastRunByKey.get(schedule.key);
      if (lastKey === dateKey) continue;
      lastRunByKey.set(schedule.key, dateKey);

      try {
        const rows = await fetchAndStore(CHALLENGES[schedule.key], client);
        const recorded = await recordChallengeWinner({ challengeKey: schedule.historyKey || schedule.key, rows });
        logger.info("leaderboard.history.refresh.ok", {
          challenge: schedule.key,
          rows: rows?.length || 0,
          recorded,
        });
        if (!rows?.length) {
          logger.warn("leaderboard.history.refresh.empty", { challenge: schedule.key });
        }
      } catch (err) {
        logger.error("leaderboard.history.refresh.error", {
          challenge: schedule.key,
          error: logger.serializeError(err),
        });
        console.error(`[rpg] failed to refresh ${schedule.key} history:`, err);
      }
    }

    // Winner’s Circle publishes the completed day after the standings reset.
    // Check on startup and after midnight, then hourly if results are delayed.
    if (lastRunByKey.get("gauntlet") === dateKey || Date.now() < nextGauntletCheck) return;
    nextGauntletCheck = Date.now() + 60 * 60_000;
    try {
      if (await captureGauntletDay(client)) {
        lastRunByKey.set("gauntlet", dateKey);
        nextGauntletCheck = 0;
      }
    } catch (err) {
      logger.error("leaderboard.history.refresh.error", {
        challenge: "gauntlet",
        error: logger.serializeError(err),
      });
    }
  }

  tick();
  setInterval(tick, 10 * 60_000);
}

async function getCachedOrFetch(challengeKey, client) {
  const challenge = CHALLENGES[challengeKey];
  if (!challenge) return null;

  const cached = await getLeaderboard({ challenge: challenge.key });
  const now = Date.now();
  const stale =
    !cached?.updatedAt || (challenge.ttlMs && now - cached.updatedAt > challenge.ttlMs) ||
    (challenge.snapshotHour && cached.updatedAt < rankingSnapshotMs(challenge.snapshotHour, now));
  // These parsers distinguish a confirmed empty period from a failed page read.
  const validated = Boolean(challenge.period) || challenge.key === "gauntlet" || challenge.key === "speed_hof";
  const newDay = validated && !stale &&
    new Date(cached.updatedAt).toLocaleDateString("en-US", { timeZone: "America/New_York" }) !==
    new Date(now).toLocaleDateString("en-US", { timeZone: "America/New_York" });
  const cachedRows = cached?.payload?.rows;
  if (stale || newDay || !Array.isArray(cachedRows) || (!validated && !cachedRows.length)) {
    const rows = await fetchAndStore(challenge, client);
    return { challenge, rows, updatedAt: Date.now() };
  }

  return {
    challenge,
    rows: cachedRows,
    updatedAt: cached.updatedAt || null,
  };
}

async function getCachedPokemon({ entry, client }) {
  const snapshot = rankingSnapshotMs(RANKING_HOUR);
  const memory = pokemonCache.get(entry.key);
  if (memory?.updatedAt >= snapshot) return memory;

  const cached = await getLeaderboard({ challenge: `pokemon:${entry.key}` });
  const { rows, pageCount } = cached?.payload || {};
  if (cached?.updatedAt >= snapshot && pageCount && Array.isArray(rows) && rows.length) {
    const result = { entry, rows, updatedAt: cached.updatedAt };
    pokemonCache.set(entry.key, result);
    return result;
  }
  return refreshPokemon(entry, client);
}

async function refreshPokemon(entry, client) {
  const rows = [];
  let pageCount = 1;
  const species = rankingNames(entry);
  for (let page = 1; page <= pageCount; page++) {
    const url = `${CHALLENGES.pokemon_overall.url}?p=${page}&f=${encodeURIComponent(entry.key)}`;
    const html = await client.fetchPage(url);
    const pager = parsePokemonPager(html);
    if (page === 1) pageCount = pager?.total ?? 1;
    if ((pager?.page ?? 1) !== page || (pager?.total ?? 1) !== pageCount) {
      throw new Error("Unexpected Pokémon rankings page.");
    }
    const entries = parsePokemonRanks(html);
    // An ignored filter would otherwise download the entire overall leaderboard.
    if ((pageCount > 1 && !entries.length) ||
        entries.some(row => !species.has(normalizeKey(row.pokemon)))) {
      throw new Error("Unexpected Pokémon rankings results.");
    }
    rows.push(...entries);
  }

  // Only publish a complete set. All variants use the same species pages.
  await upsertLeaderboard({ challenge: `pokemon:${entry.key}`, payload: { rows, pageCount } });
  const result = { entry, rows, updatedAt: Date.now() };
  pokemonCache.set(entry.key, result);
  return result;
}

function schedulePokemonCacheRefresh(client) {
  let lastRefreshKey = null;
  async function tick() {
    const now = tppcTime();
    if (now.hour < RANKING_HOUR || (now.hour === RANKING_HOUR && now.minute < 5)) return;
    if (lastRefreshKey === now.toISODate()) return;
    lastRefreshKey = now.toISODate();
    for (const { entry } of pokemonCache.values()) {
      try {
        await refreshPokemon(entry, client);
        void metrics.increment("leaderboard.refresh", { kind: "pokemon", status: "ok" });
      } catch (err) {
        logger.error("leaderboard.pokemon.refresh.error", {
          lookupKey: entry.key,
          error: logger.serializeError(err),
        });
        void metrics.increment("leaderboard.refresh", { kind: "pokemon", status: "error" });
      }
    }
  }

  tick();
  setInterval(tick, 10 * 60_000);
}

function scheduleTrainingChallenge(client) {
  let lastRunDate = null;

  async function tick() {
    const now = tppcTime();
    const dateKey = now.toISODate();
    if (now.hour < TRAINING_CHALLENGE_RESET_HOUR || lastRunDate === dateKey) return;
    try {
      const rows = await fetchAndStore(CHALLENGES.tc, client);
      // Keep using the Sunday rankings snapshot for history. Only the published
      // rank counts, as trainers on the same level can have different ranks.
      if (now.weekday === 7) {
        const winners = rows.filter(row => /^#?1$/.test(row.rank))
          .map(row => ({ trainerId: row.trainerId, trainerName: row.trainer }));
        if (winners.length) await recordTrainingChallengeWeek({ date: dateKey, winners });
      }
      lastRunDate = dateKey;
      void metrics.increment("leaderboard.refresh", { kind: "training", status: "ok" });
    } catch (err) {
      logger.error("leaderboard.training.refresh.error", {
        error: logger.serializeError(err),
      });
      console.error("[rpg] failed to refresh training challenge:", err);
      void metrics.increment("leaderboard.refresh", { kind: "training", status: "error" });
    }
  }

  tick();
  setInterval(tick, 10 * 60_000);
}

export function registerLeaderboard(register) {
  const primaryCmd = "!leaderboard";
  const aliasCmds = ["!ld", "!lb", "!leader"];
  const getClient = createRpgClientFactory();

  register(
    primaryCmd,
    async ({ message, rest }) => {
      if (!message.guildId) return;

      const raw = String(rest || "").trim();
      const firstToken = consumeQuotedToken(raw);
      if (firstToken.error) {
        await message.reply(
          "❌ Missing closing quote. If the leaderboard name has spaces, wrap it in quotes."
        );
        return;
      }

      const subRaw = String(firstToken.token || "");
      if (!subRaw) {
        await message.reply(
          "Use `!lb yap` for the message count leaderboard, or `!lb points` for the Spectreon Points leaderboard.\n" +
          "For the full list of leaderboard options (including how to check RPG leaderboards), run `!lb help`."
        );
        return;
      }
      if (subRaw.toLowerCase() === "help") {
        await message.reply(
          [
            "**Leaderboard options:**",
            "• `!lb points [1-25]` — Current Spectreon wallet balances (default: top 10)",
            "• `!lb trivia|pokeword|loot [limit]` — Game scores, identical to each game's leaderboard",
            "• `!lb yap [overall]` or `!lb count [overall]` — Message counts, identical to `!yap lb [overall]`",
            `• \`${primaryCmd} gauntlet\` — daily Battle Gauntlet standings`,
            `• \`${primaryCmd} gauntlet history\` — recorded daily Gauntlet wins`,
            "• `!lb safari [daily|weekly]` — Safari Zone standings, daily by default",
            "• `!lb tc` — top five Training Challenge ranks from the daily snapshot",
            "• `!lb roulette [daily|weekly|monthly]` or `!lb br` — Battle Roulette standings, daily by default",
            "• `!lb speed` or `!lb speedtower` — today’s Speed Tower standings with moves and time",
            "• `!lb speed hof` — all-time, this month and yesterday’s Speed Tower records",
            "• `!info speed tiers` — this month’s Speed Tower move limits",
            `• \`${primaryCmd} swarm [1-10]\` — Swarm standings (Saturdays only)`,
            "• `!lb trainers [1-20]` — trainers by combined team level",
            "• `!lb faction [1-5]` — top trainer in each faction by level",
            "• `!lb factionpoints [1-20]` — trainers by faction points",
            "• `!lb pokemon|poke [name] [1-20]` — overall, species or variant rankings",
            `• \`${primaryCmd} <customlb> [participant]\` — Custom leaderboard (top 5; quote names with spaces)`,
          ].join("\n")
        );
        return;
      }

      // Older guilds may have used a new RPG keyword as a custom board name.
      // Quoting it still selects that guild's custom board.
      const keyword = normalizeCommandToken(subRaw);
      const trainerLimit = CHALLENGES[keyword]?.maxRows;
      const useRpg = !firstToken.quoted && (trainerLimit || keyword === "gauntlet");
      const custom = useRpg ? null : await fetchCustomLeaderboardForGuild({
        guildId: message.guildId,
        name: subRaw,
      });
      if (custom) {
        const replyCustom = (payload) => replyWithUserMentions(message, payload);
        const restAfterName = firstToken.rest;
        const isAdmin = isAdminOrPrivileged(message);
        let limit = 5;
        let participantLookup = null;

        if (restAfterName) {
          const flagMatch = /^--(all|\d+)\b/i.exec(restAfterName);
          if (flagMatch && isAdmin) {
            if (flagMatch[1] === "all") {
              limit = null;
            } else {
              const parsed = Number(flagMatch[1]);
              limit = Number.isInteger(parsed) ? Math.min(parsed, 50) : 5;
            }
          } else {
            if (restAfterName.startsWith('"')) {
              const endIdx = restAfterName.indexOf('"', 1);
              if (endIdx === -1) {
                await replyCustom(
                  "❌ Missing closing quote. If the participant name has spaces, wrap it in quotes."
                );
                return;
              }
              const remainder = restAfterName.slice(endIdx + 1).trim();
              if (remainder) {
                await replyCustom(
                  "❌ Too many arguments. If the participant name has spaces, wrap it in quotes."
                );
                return;
              }
              participantLookup = restAfterName.slice(1, endIdx);
            } else {
              participantLookup = restAfterName;
            }
          }
        }

        if (participantLookup) {
          const entry = await fetchCustomLeaderboardEntry({
            leaderboardId: custom.id,
            participantInput: participantLookup,
          });
          if (!entry) {
            await replyCustom(`❌ No entry found for "${participantLookup}".`);
            return;
          }
          await replyLeaderboard(message, {
            title: custom.name,
            rows: [{ rank: false, userId: entry.participantType === "discord" ? entry.participantKey : undefined, name: entry.participantType === "discord" ? undefined : entry.name, value: entry.score }],
            unit: custom.metric,
            singularUnit: false,
            nameLimit: 128,
            footer: "Custom leaderboard · This server",
          });
          return;
        }

        const entries = await fetchCustomLeaderboardEntries({ leaderboardId: custom.id });
        const shown = limit ? entries.slice(0, limit) : entries;
        await replyLeaderboard(message, {
          title: custom.name,
          subtitle: shown.length ? `Top ${shown.length}` : undefined,
          rows: shown.map(row => ({ userId: row.participantType === "discord" ? row.participantKey : undefined, name: row.participantType === "discord" ? undefined : row.name, value: row.score })),
          unit: custom.metric,
          singularUnit: false,
          nameLimit: 128,
          emptyText: `No leaderboard entries found for ${custom.name}.`,
          footer: "Custom leaderboard · This server",
        });
        return;
      }

      if (firstToken.quoted) {
        await replyWithUserMentions(message, `❌ No custom leaderboard found for "${subRaw}".`);
        return;
      }

      const parts = raw.split(/\s+/).filter(Boolean);
      const wantsHistory = parts[parts.length - 1]?.toLowerCase() === "history";
      const historyParts = wantsHistory ? parts.slice(0, -1) : parts;
      let sub = normalizeCommandToken((historyParts[0] || "").toLowerCase());
      if (sub === "poke") sub = "pokemon";

      if (!requireRpgCredentials(primaryCmd)) {
        await message.reply("❌ RPG leaderboard credentials are not configured.");
        return;
      }

      if (wantsHistory) {
        if (trainerLimit || sub === "pokemon") {
          await message.reply("❌ History is not tracked for this challenge.");
          return;
        }

        const requested = resolveChallengeKey(sub, historyParts.slice(1));
        if (!requested) {
          await message.reply(
            `Usage: \`${primaryCmd} gauntlet|safari [weekly]|tc|roulette [weekly]|speedtower history\``
          );
          return;
        }
        if (requested === "roulette_monthly" || (requested === "safarizone" && historyParts.length > 1)) {
          await message.reply("❌ History is not tracked for this period.");
          return;
        }
        const safari = requested === "safarizone" || requested === "safarizone_weekly";
        const key = safari ? "safarizone" : requested;
        const historyName = CHALLENGES[safari ? "safarizone_weekly" : key].name;

        const rows = await getLeaderboardHistoryTop({ challenge: key, limit: 5 });
        await replyLeaderboard(message, {
          title: `${historyName} — History`,
          leaderboardType: key,
          rows: rows.map(row => ({ name: row.trainer_name || row.trainer_id, value: row.wins })),
          unit: "wins",
          emptyText: `No history recorded yet for ${historyName}.`,
          footer: "Recorded challenge wins · TPPC RPG",
        });
        return;
      }

      if (trainerLimit) {
        if (parts.length > 2) {
          await message.reply(`Usage: \`${primaryCmd} ${sub} [1-${trainerLimit}]\``);
          return;
        }
        const countRaw = parts[1] ?? "5";
        const count = Number(countRaw);
        if (!/^\d+$/.test(countRaw) || count < 1 || count > trainerLimit) {
          const parameter = sub === "trainers" ? "num_trainers" : "num_rows";
          await message.reply(`❌ \`${parameter}\` must be an integer between 1 and ${trainerLimit}.`);
          return;
        }
        await replyRanking(message, getClient(), sub, count);
        return;
      }

      if (sub === "pokemon") {
        const countRaw = parts.at(-1);
        const hasCount = /^-?\d+(?:\.\d+)?$/.test(countRaw);
        const count = hasCount ? Number(countRaw) : 5;
        if (!Number.isInteger(count) || count < 1 || count > 20) {
          await message.reply("❌ `max_number` must be an integer between 1 and 20.");
          return;
        }

        const nameRaw = parts.slice(1, hasCount ? -1 : undefined).join(" ");
        if (!nameRaw) {
          await replyRanking(message, getClient(), "pokemon", count);
          return;
        }

        const { base, variant } = parsePokemonQuery(nameRaw);
        let result = await findPokedexEntry(base || nameRaw);
        let filter = variant;
        // A full species name like Swoobat wins over an implied single-letter
        // shortcut. Explicit "s.woobat" and "s woobat" still mean ShinyWoobat.
        if (variant && (!result.entry || nameRaw.length === base.length + 1)) {
          const direct = await findPokedexEntry(nameRaw);
          if (direct.entry) {
            result = direct;
            filter = "";
          } else if (!result.entry && !result.suggestions.length) {
            result = direct;
          }
        }

        if (!result.entry) {
          const refined = buildPokemonSuggestions(result.suggestions, filter);
          if (refined.length) {
            await message.reply({
              content: `❌ Unknown Pokemon name: **${nameRaw}**.\nDid you mean:`,
              components: buildLeaderboardDidYouMeanButtons(
                refined, hasCount ? count : null, message?.author?.id
              ),
            });
          } else {
            await message.reply(`❌ Unknown Pokemon name: **${nameRaw}**.`);
          }
          return;
        }

        await replyRanking(message, getClient(), "pokemon", count, result.entry, filter);
        return;
      }

      if (sub === "swarm") {
        const day = getEtDayOfWeek();
        if (day !== 6) {
          await message.reply("❌ Swarm leaderboard is only available on Saturdays.");
          return;
        }

        const countRaw = parts[1] || "";
        const hasCount = countRaw !== "";
        if (parts.length > 2) {
          await message.reply(`Usage: \`${primaryCmd} swarm [1-10]\``);
          return;
        }
        if (hasCount && !/^\d+$/.test(countRaw)) {
          await message.reply("❌ `num_rows` must be an integer between 1 and 10.");
          return;
        }
        const count = hasCount ? Number(countRaw) : 5;
        if (!Number.isInteger(count) || count < 1 || count > 10) {
          await message.reply("❌ `num_rows` must be an integer between 1 and 10.");
          return;
        }

        const html = await getClient().fetchPage("https://www.tppcrpg.net/swarms.php");
        const rows = parseSwarm(html);
        await replyStandings(message, { title: "Swarm", key: "swarm", rows, count, emptyText: "There is currently no active swarm." });
        return;
      }

      const hof = ALIASES.get(sub) === "speedtower" &&
        SPEED_HOF_TOKENS.has(normalizeCommandToken((parts[1] || "").toLowerCase()));
      if (hof && parts.length > 2) {
        await message.reply(`Usage: \`${primaryCmd} speed halloffame|hof|overall|roundup\``);
        return;
      }
      const key = hof ? "speed_hof" : resolveChallengeKey(sub, parts.slice(1));
      if (!key) {
        await message.reply(
          `Usage: \`${primaryCmd} gauntlet|safari [daily|weekly]|tc|roulette [daily|weekly|monthly]|speedtower|speed hof|swarm [1-10]|trainers [1-20]|faction [1-5]|factionpoints [1-20]|pokemon|poke [name] [1-20]\`\nType \`!lb help\` for more info.`
        );
        return;
      }

      let res;
      try {
        res = await getCachedOrFetch(key, getClient());
      } catch (err) {
        logger.warn("leaderboard.fetch.failed", { challenge: key, error: logger.serializeError(err) });
        await message.reply(`❌ Unable to load ${CHALLENGES[key].name} standings right now.`);
        return;
      }
      if (!res) {
        await message.reply("❌ Unknown challenge.");
        return;
      }

      if (hof) {
        await replyLeaderboard(message, {
          title: res.challenge.name,
          leaderboardType: key,
          rows: hallOfFameRows(res.rows),
          footer: ["TPPC RPG", formatCacheAge(res.updatedAt)].filter(Boolean).join(" · "),
        });
        return;
      }
      await replyStandings(message, {
        title: res.challenge.name, key, rows: res.rows, updatedAt: res.updatedAt,
        emptyText: res.challenge.emptyText,
      });
    },
    `${primaryCmd} [option] — !lb yap for message counts, !lb points for wallet balances; !lb help for all options`,
    { aliases: aliasCmds }
  );
}

export function registerLeaderboardScheduler() {
  registerScheduler("leaderboard_refresh", () => {
    if (!hasRpgCredentials()) return;
    const initClient = createRpgClientFactory()();
    scheduleTrainingChallenge(initClient);
    schedulePokemonCacheRefresh(initClient);
    scheduleHistoryCapture(initClient);
  });
}

export async function handleLeaderboardInteraction(interaction) {
  if (!interaction?.isButton?.()) return false;

  const id = String(interaction.customId || "");
  const parsed = splitDidYouMeanCustomId("lb_retry", id);
  if (!parsed) return false;
  if (!(await enforceDidYouMeanUser(interaction, parsed.userId))) return false;

  const rest = decodeURIComponent(parsed.payload || "");
  await disableInteractionButtons(interaction);

  return { cmd: "!leaderboard", rest };
}

export const __testables = {
  parseGauntlet,
  parseSafariZone,
  parseSpeedTower,
  parseSpeedHallOfFame,
  parseRoulette,
  parseTrainingChallenge: parsePokemonRanks,
  parseTrainerRanks,
  parseFactionPoints,
  parseSwarm,
  parsePokemonRanks,
  parsePokemonPageCount,
  standingsRows,
  buildPokemonSuggestions,
  recordChallengeWinner,
  scheduleHistoryCapture,
  scheduleTrainingChallenge,
  isHistoryScheduleDue,
};
