// rpg/powerplant.js
//
// Cached status for TPPC Power Plant.

import { parse } from "node-html-parser";
import { DateTime } from "luxon";

import { createRpgClientFactory } from "./client_factory.js";
import { requireRpgCredentials } from "./credentials.js";
import { getLeaderboard, upsertLeaderboard } from "./storage.js";
import { buildLeaderboardReplies } from "../shared/leaderboard_embed.js";
import { logger } from "../shared/logger.js";

const POWER_PLANT_URL = "https://www.tppcrpg.net/power_plant.php";
const POWER_PLANT_TTL_MS = 5 * 60_000;

function getText(node) {
  if (!node) return "";
  return String(node.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function readController(root) {
  const nodes = root.querySelectorAll("p.event-center, p.center");
  for (const node of nodes) {
    const text = getText(node).toLowerCase();
    if (!text.includes("power plant is currently controlled by")) continue;
    const strong = node.querySelector("strong");
    const team = getText(strong) || "";
    if (team) return team;
  }
  return null;
}

function readStandings(root) {
  const table = root.querySelectorAll("table.content-table").find(candidate =>
    /^Energy Produced This Month$/i.test(getText(candidate.previousElementSibling))
  );
  if (!table) return [];

  // v9 puts the factions across the header, with one matching row of energy totals.
  const teams = table.querySelectorAll("th").map(getText);
  const totals = table.querySelectorAll("td").map(getText);
  if (!teams.length || teams.length !== totals.length || new Set(teams).size !== teams.length) return [];
  if (!teams.every(team => /^Team\s+\S/i.test(team))) return [];
  if (!totals.every(value => /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value))) return [];

  const standings = teams.map((team, index) => ({
    team, energy: Number(totals[index].replace(/,/g, "")),
  }));
  if (!standings.every(row => Number.isSafeInteger(row.energy))) return [];
  return standings.sort((a, b) => b.energy - a.energy);
}

function parsePowerPlant(html) {
  const root = parse(String(html || ""));
  // The current controller won last month and can differ from this month's leader.
  return { controller: readController(root), standings: readStandings(root) };
}

async function getCachedOrFetch(client) {
  const cached = await getLeaderboard({ challenge: "powerplant" });
  const now = Date.now();
  const monthStart = DateTime.fromMillis(now, { zone: "America/New_York" }).startOf("month").toMillis();
  if (cached?.payload?.controller && cached.payload.standings?.length &&
      cached.updatedAt >= monthStart && now - cached.updatedAt < POWER_PLANT_TTL_MS) {
    return cached.payload;
  }

  const payload = parsePowerPlant(await client.fetchPage(POWER_PLANT_URL));
  if (payload.controller && payload.standings.length) {
    await upsertLeaderboard({ challenge: "powerplant", payload });
  } else if (!payload.controller && !payload.standings.length) {
    throw new Error("Power Plant status missing.");
  }
  return payload;
}

export function registerPowerPlant(register) {
  const getClient = createRpgClientFactory();

  register(
    "!powerplant",
    async ({ message }) => {
      if (!message.guildId) return;
      if (!requireRpgCredentials("!powerplant")) {
        await message.reply("❌ RPG power plant credentials are not configured.");
        return;
      }

      let status;
      try {
        status = await getCachedOrFetch(getClient());
      } catch (err) {
        logger.warn("powerplant.fetch.failed", { error: logger.serializeError(err) });
        await message.reply("❌ Unable to load the Power Plant right now.");
        return;
      }

      const { controller, standings } = status;
      let rank = 0;
      const rows = standings.map(({ team, energy }, index) => {
        if (energy !== standings[index - 1]?.energy) rank++;
        return { rank, name: team, value: energy };
      });
      const replies = buildLeaderboardReplies({
        icon: "⚡",
        title: "Power Plant — Energy this month",
        subtitle: controller ? `Currently controlled by ${controller}` : "Current controller unavailable.",
        rows,
        unit: "energy",
        emptyText: "Monthly energy standings are unavailable.",
        footer: "TPPC RPG · Use !wiki power plant for details",
      });
      for (const reply of replies) await message.reply(reply);
    },
    "!powerplant — show the controlling team and this month’s faction energy standings",
    { aliases: ["!pp"] }
  );
}

export const __testables = {
  parsePowerPlant,
  parsePowerPlantController: html => parsePowerPlant(html).controller,
};
