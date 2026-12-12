// rpg/leaderboard.js
//
// Cached leaderboards for TPPC RPG challenges.

import { parse } from "node-html-parser";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

import { findPokedexEntry, parsePokemonQuery } from "./pokedex.js";
import { createRpgClientFactory } from "./client_factory.js";
import { fetchFindMyIdMatches } from "./findmyid.js";
import { normalizeKey } from "../shared/pokename_utils.js";
import {
  buildDidYouMeanButtons,
  buildDidYouMeanCustomId,
  splitDidYouMeanCustomId,
  enforceDidYouMeanUser,
} from "../shared/did_you_mean.js";
import { getLeaderboard, upsertLeaderboard, incrementLeaderboardHistory, getLeaderboardHistoryTop } from "./storage.js";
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

const USER_MENTION_ONLY = { allowedMentions: { parse: ["users"] } };

function replyWithUserMentions(message, payload) {
  if (typeof payload === "string") {
    return message.reply({ content: payload, ...USER_MENTION_ONLY });
  }
  return message.reply({ ...payload, ...USER_MENTION_ONLY });
}

const CHALLENGES = {
  ssanne: {
    key: "ssanne",
    name: "SS Anne",
    url: "https://www.tppcrpg.net/ss_anne.php",
    ttlMs: 5 * 60_000,
  },
  tc: {
    key: "tc",
    name: "Training Challenge",
    url: "https://www.tppcrpg.net/ranks_training.php",
    ttlMs: 24 * 60 * 60_000,
  },
  safarizone: {
    key: "safarizone",
    name: "Safari Zone",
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
    url: "https://www.tppcrpg.net/roulette.php",
    ttlMs: 5 * 60_000,
  },
  roulette_weekly: {
    key: "roulette_weekly",
    name: "Battle Roulette (Weekly)",
    url: "https://www.tppcrpg.net/roulette.php",
    ttlMs: 5 * 60_000,
  },
  trainers: {
    key: "trainers",
    name: "Top Trainers",
    url: "https://www.tppcrpg.net/ranks_team.php",
    ttlMs: 5 * 60_000,
  },
  faction: {
    key: "faction",
    name: "Top Trainers by Faction",
    url: "https://www.tppcrpg.net/top_trainers.php",
    ttlMs: 5 * 60_000,
  },
  pokemon_overall: {
    key: "pokemon_overall",
    name: "Top Pokemon",
    url: "https://www.tppcrpg.net/ranks_individual.php",
    ttlMs: 5 * 60_000,
  },
};

const POKEMON_TTL_MS = 24 * 60 * 60_000;
const POKEMON_REFRESH_ET = { hour: 6, minute: 5 };
const HISTORY_CAPTURE_WINDOW_MINUTES = 10;

const pokemonCache = new Map(); // lookupKey -> { rows, pageCount, updatedAtMs }

const ALIASES = new Map([
  ["ssanne", "ssanne"],
  ["ss", "ssanne"],
  ["anne", "ssanne"],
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
  ["faction", "faction"],
]);

const SPEED_HOF_TOKENS = new Set(["halloffame", "hof", "overall", "roundup"]);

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
      floor: getText(cells[3]),
      time: getText(cells[4]),
    });
  }
  return out;
}

function parseSpeedHallOfFame(html) {
  const root = parse(normalizeHtml(html));
  const table = root.querySelector("table.ranks");
  if (!table) return [];
  const rows = table.querySelectorAll("tr");
  const out = [];
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (cells.length < 5) continue;
    const standing = getText(cells[0]);
    if (!standing || isHeaderRank(standing)) continue;
    const lower = standing.toLowerCase();
    let kind = null;
    if (lower === "fastest ever") kind = "ever";
    else if (lower === "this week's fastest") kind = "week";
    else if (lower === "yesterday's fastest") kind = "yesterday";
    else if (/^[a-z]+'s fastest$/i.test(standing)) kind = "month";
    if (!kind) continue;

    const { trainerId, name } = parseTrainerCell(cells[1]);
    out.push({
      standing,
      kind,
      trainer: name,
      trainerId,
      faction: getText(cells[2]),
      moves: getText(cells[3]),
      time: getText(cells[4]),
    });
  }
  return out;
}

function parseSsAnne(html) {
  return parseRanksTable(html, {
    minCells: 4,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        faction: getText(cells[2]),
        wins: getText(cells[3]),
      };
    },
  });
}

function parseSafariZone(html) {
  return parseRanksTable(html, {
    minCells: 4,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        pokemon: getText(cells[2]),
        points: getText(cells[3]),
      };
    },
  });
}

function parseRouletteTable(table, { includeDate } = {}) {
  if (!table) return [];
  const rows = table.querySelectorAll("tr");
  const out = [];
  for (const row of rows) {
    const cells = row.querySelectorAll("td");
    if (includeDate && cells.length < 5) continue;
    if (!includeDate && cells.length < 4) continue;
    const rank = getText(cells[0]);
    if (isHeaderRank(rank)) continue;
    const { trainerId, name } = parseTrainerCell(cells[1]);
    const faction = getText(cells[2]);
    if (includeDate) {
      out.push({
        rank,
        trainer: name,
        trainerId,
        faction,
        battleDate: getText(cells[3]),
        wins: getText(cells[4]),
      });
    } else {
      out.push({
        rank,
        trainer: name,
        trainerId,
        faction,
        wins: getText(cells[3]),
      });
    }
  }
  return out;
}

function findRouletteTableAfterHeading(root, match) {
  const nodes = root.querySelectorAll("h3, table.ranks");
  let expectingTable = false;
  for (const node of nodes) {
    if (node.tagName === "H3") {
      const heading = getText(node).toLowerCase();
      expectingTable = match(heading);
      continue;
    }
    if (expectingTable && node.tagName === "TABLE") {
      return node;
    }
  }
  return null;
}

function parseRoulette(html) {
  const root = parse(normalizeHtml(html));
  const dailyTable =
    findRouletteTableAfterHeading(root, (heading) => heading.includes("standings for") && !heading.includes("through")) ||
    root.querySelectorAll("table.ranks")[0];
  const weeklyTable =
    findRouletteTableAfterHeading(root, (heading) => heading.includes("through")) ||
    root.querySelectorAll("table.ranks")[1];
  return {
    daily: parseRouletteTable(dailyTable, { includeDate: false }),
    weekly: parseRouletteTable(weeklyTable, { includeDate: true }),
  };
}

function parseTrainingChallenge(html) {
  return parseRanksTable(html, {
    minCells: 5,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        pokemon: getText(cells[2]),
        level: getText(cells[3]),
        number: getText(cells[4]),
      };
    },
  });
}

function parseTrainerRanks(html) {
  return parseRanksTable(html, {
    minCells: 5,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        faction: getText(cells[2]),
        level: getText(cells[3]),
        number: getText(cells[4]),
      };
    },
  });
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

function parsePokemonRanks(html) {
  return parseRanksTable(html, {
    minCells: 5,
    parseRow(cells) {
      const { trainerId, name } = parseTrainerCell(cells[1]);
      return {
        rank: getText(cells[0]),
        trainer: name,
        trainerId,
        pokemon: getText(cells[2]),
        level: getText(cells[3]),
        number: getText(cells[4]),
      };
    },
  });
}

function parsePokemonPageCount(html) {
  const root = parse(String(html || ""));
  const text = getText(root);
  const m = /Page\s+1\s+of\s+(\d+)/i.exec(text);
  if (!m) return 1;
  const count = Number(m[1]);
  return Number.isFinite(count) && count > 0 ? count : 1;
}

function formatVariantLabel(variant) {
  if (!variant) return "";
  return variant[0].toUpperCase() + variant.slice(1);
}

function formatVariantName(variant, name) {
  if (!variant) return name;
  return `${formatVariantLabel(variant)}${name}`;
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

function renderTopRows(challengeKey, rows, limit = 5) {
  const out = [];
  const top = rows.filter((row) => !isHeaderRow(row)).slice(0, limit);
  for (const row of top) {
    if (challengeKey === "speedtower") {
      out.push(
        `${row.rank} — ${row.trainer} (${row.faction}) • ${row.floor} • ${row.time}`
      );
    } else if (challengeKey === "ssanne") {
      out.push(`#${row.rank} — ${row.trainer} (${row.faction}) • ${row.wins}`);
    } else if (challengeKey === "roulette_weekly") {
      const dateText = row.battleDate ? formatRouletteDate(row.battleDate) : "";
      const dateSuffix = dateText ? ` • ${dateText}` : "";
      out.push(`#${row.rank} — ${row.trainer} (${row.faction})${dateSuffix} • ${row.wins}`);
    } else if (challengeKey === "roulette") {
      out.push(`#${row.rank} — ${row.trainer} (${row.faction}) • ${row.wins}`);
    } else if (challengeKey === "safarizone") {
      out.push(
        `#${row.rank} — ${row.trainer} • ${row.pokemon} • ${row.points} pts`
      );
    } else if (challengeKey === "tc") {
      out.push(
        `#${row.rank} — ${row.trainer} • ${row.pokemon} Lv${row.level} • ID ${row.number}`
      );
    } else if (challengeKey === "trainers") {
      out.push(
        `#${row.rank} — ${row.trainer} (${row.faction}) • Lv ${row.level} • ID ${row.number}`
      );
    } else if (challengeKey === "faction") {
      out.push(
        `#${row.rank} — ${row.trainer} (${row.faction}) • Lv ${row.level} • ID ${row.number}`
      );
    } else if (challengeKey === "pokemon") {
      out.push(
        `#${row.rank} — ${row.trainer} • ${row.pokemon} Lv${row.level} • ID ${row.number}`
      );
    } else if (challengeKey === "swarm") {
      out.push(`#${row.rank} — ${row.trainer} • ${row.spotted} spotted`);
    }
  }
  return out;
}

function getEtMonthLabel() {
  const month = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "long",
  }).format(new Date());
  return `${month}'s Fastest`;
}

function formatHofRow(label, row) {
  if (!row) return `${label} — not set`;
  const moveNum = Number(String(row.moves || "").replace(/,/g, ""));
  const moveLabel = Number.isFinite(moveNum)
    ? `${row.moves} move${moveNum === 1 ? "" : "s"}`
    : row.moves
      ? `${row.moves} moves`
      : "moves ?";
  const time = row.time || "time ?";
  return `${label} — ${row.trainer} (${row.faction}) • ${moveLabel} • ${time}`;
}

function renderSpeedHallOfFame(rows) {
  const byKind = { ever: null, month: null, week: null, yesterday: null };
  for (const row of rows || []) {
    if (!row?.kind || byKind[row.kind]) continue;
    byKind[row.kind] = row;
  }

  const monthLabel = byKind.month?.standing || getEtMonthLabel();
  return [
    formatHofRow("Fastest Ever", byKind.ever),
    formatHofRow(monthLabel, byKind.month),
    formatHofRow("This Week's Fastest", byKind.week),
    formatHofRow("Yesterday's Fastest", byKind.yesterday),
  ];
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

function appendCacheFootnote(text, updatedAtMs) {
  const note = formatCacheAge(updatedAtMs);
  return note ? `${text}\n_${note}_` : text;
}

async function fetchAndStore(challenge, client) {
  const html = await client.fetchPage(challenge.url);
  let rows = [];
  if (challenge.key === "speedtower") rows = parseSpeedTower(html);
  else if (challenge.key === "speed_hof") rows = parseSpeedHallOfFame(html);
  else if (challenge.key === "ssanne") rows = parseSsAnne(html);
  else if (challenge.key === "safarizone") rows = parseSafariZone(html);
  else if (challenge.key === "roulette") rows = parseRoulette(html).daily;
  else if (challenge.key === "roulette_weekly") rows = parseRoulette(html).weekly;
  else if (challenge.key === "tc") rows = parseTrainingChallenge(html);
  else if (challenge.key === "trainers") rows = parseTrainerRanks(html);
  else if (challenge.key === "faction") rows = parseTrainerRanks(html);
  else if (challenge.key === "pokemon_overall") rows = parsePokemonRanks(html);
  await upsertLeaderboard({ challenge: challenge.key, payload: { rows } });
  return rows;
}

async function recordChallengeWinner({ challengeKey, rows, client }) {
  if (!rows?.length) return false;
  const winner = rows[0];
  const trainerId = winner?.trainerId ? String(winner.trainerId) : "";
  const trainerName = winner?.trainer ? String(winner.trainer) : "";
  if (!trainerId && !trainerName) return false;

  if (!trainerId && challengeKey === "ssanne") {
    if (!trainerName || !client) return false;
    try {
      const matches = await fetchFindMyIdMatches(client, trainerName);
      const exact = matches.find((m) => String(m.name) === trainerName);
      if (!exact?.id) return false;
      await incrementLeaderboardHistory({
        challenge: challengeKey,
        trainerId: exact.id,
        trainerName,
      });
      return true;
    } catch (err) {
      logger.warn("leaderboard.history.resolve_id.failed", {
        challenge: challengeKey,
        trainerName,
        error: logger.serializeError(err),
      });
      return false;
    }
  }

  await incrementLeaderboardHistory({
    challenge: challengeKey,
    trainerId,
    trainerName,
  });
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
    { key: "ssanne", hour: 23, minute: 58 },
    { key: "speedtower", hour: 23, minute: 58 },
    { key: "roulette", hour: 23, minute: 58 },
    { key: "safarizone", hour: 22, minute: 0, days: [6] },
    { key: "roulette_weekly", hour: 23, minute: 58, days: [6] },
  ];

  const lastRunByKey = new Map();

  function getEtTimeParts() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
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
        const recorded = await recordChallengeWinner({ challengeKey: schedule.key, rows, client });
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
    !cached?.updatedAt || (challenge.ttlMs && now - cached.updatedAt > challenge.ttlMs);

  if (!cached || stale || !cached.payload?.rows?.length) {
    const rows = await fetchAndStore(challenge, client);
    return { challenge, rows, updatedAt: Date.now() };
  }

  return {
    challenge,
    rows: cached.payload.rows || [],
    updatedAt: cached.updatedAt || null,
  };
}

async function getCachedPokemon({ cacheKey, lookupKey, client }) {
  const cachedMem = pokemonCache.get(lookupKey);
  const now = Date.now();
  const staleMem = !cachedMem?.updatedAtMs || now - cachedMem.updatedAtMs > POKEMON_TTL_MS;
  if (cachedMem && !staleMem && cachedMem.pageCount) {
    return { rows: cachedMem.rows || [], updatedAt: cachedMem.updatedAtMs };
  }

  const cached = await getLeaderboard({ challenge: cacheKey });
  const stale = !cached?.updatedAt || now - cached.updatedAt > POKEMON_TTL_MS;
  const cachedRows = cached?.payload?.rows || [];
  const cachedPageCount = cached?.payload?.pageCount || null;
  const shouldRefetch = !cached || stale || !cachedRows.length || !cachedPageCount;
  if (shouldRefetch) {
    const { rows, pageCount } = await fetchPokemonPages({ lookupKey, client });
    await upsertLeaderboard({ challenge: cacheKey, payload: { rows, pageCount } });
    pokemonCache.set(lookupKey, { rows, pageCount, updatedAtMs: Date.now() });
    return { rows, updatedAt: Date.now() };
  }
  pokemonCache.set(lookupKey, {
    rows: cachedRows,
    pageCount: cachedPageCount,
    updatedAtMs: cached.updatedAt || Date.now(),
  });
  return { rows: cachedRows, updatedAt: cached.updatedAt || null };
}

async function fetchPokemonPages({ lookupKey, client }) {
  const firstUrl = `https://www.tppcrpg.net/ranks_individual.php?p=1&f=${encodeURIComponent(lookupKey)}`;
  const firstHtml = await client.fetchPage(firstUrl);
  const totalPages = parsePokemonPageCount(firstHtml);
  const rows = [...parsePokemonRanks(firstHtml)];

  for (let page = 2; page <= totalPages; page += 1) {
    const url = `https://www.tppcrpg.net/ranks_individual.php?p=${page}&f=${encodeURIComponent(lookupKey)}`;
    const html = await client.fetchPage(url);
    rows.push(...parsePokemonRanks(html));
  }

  return { rows, pageCount: totalPages };
}

function schedulePokemonCacheRefresh(client) {
  let lastRefreshKey = null;

  function getEtDateKey() {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }

  function getEtTimeParts() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date());
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    const minute = Number(parts.find((p) => p.type === "minute")?.value);
    return { hour, minute };
  }

  async function refreshAll() {
    for (const lookupKey of pokemonCache.keys()) {
      try {
        const { rows, pageCount } = await fetchPokemonPages({ lookupKey, client });
        pokemonCache.set(lookupKey, { rows, pageCount, updatedAtMs: Date.now() });
        const cacheKey = `pokemon:${lookupKey}`;
        await upsertLeaderboard({ challenge: cacheKey, payload: { rows, pageCount } });
        void metrics.increment("leaderboard.refresh", { kind: "pokemon", status: "ok" });
      } catch (err) {
        logger.error("leaderboard.pokemon.refresh.error", {
          lookupKey,
          error: logger.serializeError(err),
        });
        console.error(`[rpg] pokemon leaderboard refresh failed for ${lookupKey}:`, err);
        void metrics.increment("leaderboard.refresh", { kind: "pokemon", status: "error" });
      }
    }
  }

  async function tick() {
    const { hour, minute } = getEtTimeParts();
    if (Number.isNaN(hour) || Number.isNaN(minute)) return;
    if (hour < POKEMON_REFRESH_ET.hour) return;
    if (hour === POKEMON_REFRESH_ET.hour && minute < POKEMON_REFRESH_ET.minute) return;

    const dateKey = getEtDateKey();
    if (lastRefreshKey === dateKey) return;
    lastRefreshKey = dateKey;
    await refreshAll();
  }

  tick();
  setInterval(tick, 10 * 60_000);
}

function scheduleTrainingChallenge(client) {
  let lastRunDate = null;

  function getEtDateKey() {
    const dt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    return dt;
  }

  function getEtHour() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date());
    const hourPart = parts.find((p) => p.type === "hour");
    return hourPart ? Number(hourPart.value) : null;
  }

  async function tick() {
    const dateKey = getEtDateKey();
    const hour = getEtHour();
    if (hour == null) return;
    if (hour < 9) return;
    if (lastRunDate === dateKey) return;
    lastRunDate = dateKey;
    try {
      const rows = await fetchAndStore(CHALLENGES.tc, client);
      const day = getEtDayOfWeek();
      if (day === 0) {
        await recordChallengeWinner({ challengeKey: "tc", rows });
      }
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
      if (!subRaw || subRaw.toLowerCase() === "help") {
        await message.reply(
          [
            "**Leaderboard options:**",
            "• `!lb [1-25]` or `!lb points [1-25]` — Current Spectreon wallet balances (default: top 10)",
            "• `!lb trivia|pokeword|loot [limit]` — Game scores, identical to each game's leaderboard",
            "• `!lb yap [overall]` — Message counts, identical to `!yap lb [overall]`",
            `• \`${primaryCmd} ssanne\` — SS Anne standings`,
            `• \`${primaryCmd} safarizone\` — Safari Zone standings`,
            `• \`${primaryCmd} tc\` — Training Challenge standings`,
            `• \`${primaryCmd} roulette [weekly]\` — Battle Roulette standings`,
            `• \`${primaryCmd} speedtower\` — Speed Tower standings`,
            `• \`${primaryCmd} speed halloffame|hof|overall|roundup\` — Speed Tower Hall of Fame`,
            `• \`${primaryCmd} swarm [1-10]\` — Swarm standings (Saturdays only)`,
            `• \`${primaryCmd} trainers [1-20]\` — Top trainers by level`,
            `• \`${primaryCmd} faction [1-5]\` — Top trainers by faction`,
            `• \`${primaryCmd} pokemon|poke [name] [1-20]\` — Top trainers for a Pokemon`,
            `• \`${primaryCmd} <customlb> [participant]\` — Custom leaderboard (top 5; quote names with spaces)`,
          ].join("\n")
        );
        return;
      }

      const custom = await fetchCustomLeaderboardForGuild({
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
          const label =
            entry.participantType === "discord" ? `<@${entry.participantKey}>` : entry.name;
          await replyCustom(
            `**${custom.name}** (${custom.metric})\n${label}: ${entry.score}`
          );
          return;
        }

        const entries = await fetchCustomLeaderboardEntries({ leaderboardId: custom.id });
        if (!entries.length) {
          await replyCustom(`No leaderboard entries found for ${custom.name}.`);
          return;
        }

        const shown = limit ? entries.slice(0, limit) : entries;
        const lines = shown.map((row, idx) => {
          const label = row.participantType === "discord" ? `<@${row.participantKey}>` : row.name;
          return `#${idx + 1} — ${label} • ${row.score}`;
        });
        const body =
          `🏆 **${custom.name}** (${custom.metric}) ` +
          `(top ${Math.min(shown.length, limit || shown.length)})\n` +
          lines.join("\n");
        await replyCustom(body);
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
        if (sub === "trainers" || sub === "pokemon") {
          await message.reply("❌ History is not tracked for this challenge.");
          return;
        }

        const isWeekly = historyParts[1] === "weekly";
        const baseKey = ALIASES.get(sub);
        const key = baseKey === "roulette" && isWeekly ? "roulette_weekly" : baseKey;
        if (!key || !CHALLENGES[key]) {
          await message.reply(
            `Usage: \`${primaryCmd} ssanne|safarizone|tc|roulette [weekly]|speedtower history\``
          );
          return;
        }
        if (baseKey === "roulette" && historyParts.length > 2) {
          await message.reply(
            `Usage: \`${primaryCmd} roulette [weekly] history\``
          );
          return;
        }
        if (baseKey !== "roulette" && historyParts.length > 1) {
          await message.reply(
            `Usage: \`${primaryCmd} ssanne|safarizone|tc|speedtower history\``
          );
          return;
        }

        const rows = await getLeaderboardHistoryTop({ challenge: key, limit: 5 });
        if (!rows.length) {
          await message.reply(`No history recorded yet for ${CHALLENGES[key].name}.`);
          return;
        }

        const lines = rows.map((row, i) => {
          const label = row.trainer_name || row.trainer_id;
          return `${i + 1}. ${label} — ${row.wins} win${row.wins === 1 ? "" : "s"}`;
        });
        await message.reply(`🏆 **${CHALLENGES[key].name} — History**\n` + lines.join("\n"));
        return;
      }

      const hofToken = normalizeCommandToken((parts[1] || "").toLowerCase());
      if ((sub === "speed" || sub === "speedtower") && hofToken && SPEED_HOF_TOKENS.has(hofToken)) {
        if (parts.length > 2) {
          await message.reply(
            `Usage: \`${primaryCmd} speed halloffame|hof|overall|roundup\``
          );
          return;
        }

        const res = await getCachedOrFetch("speed_hof", getClient());
        if (!res) {
          await message.reply("❌ Unknown challenge.");
          return;
        }

        const lines = renderSpeedHallOfFame(res.rows || []);
        const body = `🏆 **${res.challenge.name}**\n` + lines.join("\n");
        await message.reply(appendCacheFootnote(body, res.updatedAt));
        return;
      }

      if (sub === "trainers") {
        const countRaw = parts[1] || "";
        const count = countRaw ? Number(countRaw) : 5;
        if (!Number.isInteger(count) || count < 1 || count > 20) {
          await message.reply("❌ `num_trainers` must be an integer between 1 and 20.");
          return;
        }

        const res = await getCachedOrFetch("trainers", getClient());
        if (!res) {
          await message.reply("❌ Unknown challenge.");
          return;
        }

        const lines = renderTopRows("trainers", res.rows || [], count);
        if (!lines.length) {
          await message.reply(`No leaderboard entries found for ${res.challenge.name}.`);
          return;
        }

        const body =
          `🏆 **${res.challenge.name}** (top ${Math.min(count, lines.length)})\n` +
          lines.join("\n");
        await message.reply(appendCacheFootnote(body, res.updatedAt));
        return;
      }

      if (sub === "faction") {
        const countRaw = parts[1] || "";
        if (parts.length > 2) {
          await message.reply(`Usage: \`${primaryCmd} faction [1-5]\``);
          return;
        }
        const count = countRaw ? Number(countRaw) : 5;
        if (!Number.isInteger(count) || count < 1 || count > 5) {
          await message.reply("❌ `num_rows` must be an integer between 1 and 5.");
          return;
        }

        const res = await getCachedOrFetch("faction", getClient());
        if (!res) {
          await message.reply("❌ Unknown challenge.");
          return;
        }

        const lines = renderTopRows("faction", res.rows || [], count);
        if (!lines.length) {
          await message.reply(`No leaderboard entries found for ${res.challenge.name}.`);
          return;
        }

        const body =
          `🏆 **${res.challenge.name}** (top ${Math.min(count, lines.length)})\n` +
          lines.join("\n");
        await message.reply(appendCacheFootnote(body, res.updatedAt));
        return;
      }

      if (sub === "pokemon") {
        const countRaw = parts[parts.length - 1];
        const hasCount = countRaw && /^\d+$/.test(countRaw);
        const count = hasCount ? Number(countRaw) : 5;
        if (hasCount && (!Number.isInteger(count) || count < 1 || count > 20)) {
          await message.reply("❌ `max_number` must be an integer between 1 and 20.");
          return;
        }

        const nameTokens = parts.slice(1, hasCount ? -1 : undefined);
        const nameRaw = nameTokens.join(" ").trim();
        if (!nameRaw) {
          const res = await getCachedOrFetch("pokemon_overall", getClient());
          if (!res) {
            await message.reply("❌ Unknown challenge.");
            return;
          }

          const lines = renderTopRows("pokemon", res.rows || [], count);
          if (!lines.length) {
            await message.reply(`No leaderboard entries found for ${res.challenge.name}.`);
            return;
          }

          const body =
            `🏆 **${res.challenge.name}** (top ${Math.min(count, lines.length)})\n` +
            lines.join("\n");
          await message.reply(appendCacheFootnote(body, res.updatedAt));
          return;
        }

        let { base, variant } = parsePokemonQuery(nameRaw);
        let lookup = base || nameRaw;
        let result = await findPokedexEntry(lookup);
        if (!result.entry && variant) {
          const fallback = await findPokedexEntry(nameRaw);
          if (fallback.entry || fallback.suggestions.length) {
            result = fallback;
            if (fallback.entry) {
              variant = "";
              base = nameRaw;
              lookup = nameRaw;
            }
          }
        }

        const { entry, suggestions } = result;
        if (!entry) {
          const refined = buildPokemonSuggestions(suggestions, variant);
            if (refined.length) {
              await message.reply({
                content: `❌ Unknown Pokemon name: **${nameRaw}**.\nDid you mean:`,
                components: buildLeaderboardDidYouMeanButtons(
                  refined,
                  hasCount ? count : null,
                  message?.author?.id
                ),
              });
            } else {
            await message.reply(`❌ Unknown Pokemon name: **${nameRaw}**.`);
          }
          return;
        }

        const cacheKey = `pokemon:${entry.key}`;
        const cached = await getCachedPokemon({
          cacheKey,
          lookupKey: entry.key,
          client: getClient(),
        });
        let rows = cached.rows || [];
        if (variant) {
          const prefix = normalizeKey(variant);
          const baseNorm = normalizeKey(entry.name);
          rows = rows.filter((row) => {
            const norm = normalizeKey(row.pokemon);
            return norm.startsWith(prefix) && norm.includes(baseNorm);
          });
        }

        const lines = renderTopRows("pokemon", rows, count);
        if (!lines.length) {
          const label = formatVariantName(variant, entry.name);
          await message.reply(`No leaderboard entries found for ${label}.`);
          return;
        }

        const label = formatVariantName(variant, entry.name);
        const body =
          `🏆 **${label}** (top ${Math.min(count, lines.length)})\n` +
          lines.join("\n");
        await message.reply(appendCacheFootnote(body, cached.updatedAt));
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
        if (!rows.length) {
          await message.reply("There is currently no active swarm.");
          return;
        }

        const lines = renderTopRows("swarm", rows, count);
        if (!lines.length) {
          await message.reply("There is currently no active swarm.");
          return;
        }

        const body = `🏆 **Swarm** (top ${Math.min(count, lines.length)})\n` + lines.join("\n");
        await message.reply(body);
        return;
      }

      const baseKey = ALIASES.get(sub);
      if (!baseKey) {
        await message.reply(
          `Usage: \`${primaryCmd} ssanne|safarizone|tc|roulette [weekly]|speedtower|speed halloffame|swarm [1-10]|trainers [1-20]|faction [1-5]|pokemon|poke [name] [1-20]\`\nType \`!lb help\` for more info.`
        );
        return;
      }

      const isWeekly = parts[1] === "weekly";
      const key = baseKey === "roulette" && isWeekly ? "roulette_weekly" : baseKey;
      if (parts.length > 1 && baseKey !== "roulette") {
        await message.reply(
          `Usage: \`${primaryCmd} ssanne|safarizone|tc|roulette [weekly]|speedtower|speed halloffame|trainers [1-20]|faction [1-5]|pokemon|poke [name] [1-20]\`\nType \`!lb help\` for more info.`
        );
        return;
      }
      if (baseKey === "roulette" && parts.length > 1 && !isWeekly) {
        await message.reply(
          `Usage: \`${primaryCmd} ssanne|safarizone|tc|roulette [weekly]|speedtower|speed halloffame|trainers [1-20]|faction [1-5]|pokemon|poke [name] [1-20]\`\nType \`!lb help\` for more info.`
        );
        return;
      }

      const res = await getCachedOrFetch(key, getClient());
      if (!res) {
        await message.reply("❌ Unknown challenge.");
        return;
      }

      const lines = renderTopRows(res.challenge.key, res.rows || [], 5);
      if (!lines.length) {
        await message.reply(`No leaderboard entries found for ${res.challenge.name}.`);
        return;
      }

      const body =
        `🏆 **${res.challenge.name}** (top ${Math.min(5, lines.length)})\n` +
        lines.join("\n");
      await message.reply(appendCacheFootnote(body, res.updatedAt));
    },
    `${primaryCmd} <challenge> — TPPC standings; !lb [limit] for points, !lb trivia|pokeword|loot [limit] for game scores, or !lb yap [overall] for message counts`,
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
  parseSsAnne,
  parseSafariZone,
  parseSpeedTower,
  parseSpeedHallOfFame,
  parseRoulette,
  parseTrainingChallenge,
  parseTrainerRanks,
  parseSwarm,
  parsePokemonRanks,
  parsePokemonPageCount,
  renderTopRows,
  renderSpeedHallOfFame,
  buildPokemonSuggestions,
  recordChallengeWinner,
  isHistoryScheduleDue,
};
