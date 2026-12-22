// rpg/rpginfo.js
//
// Winner’s Circle results, Radio Tower Drive, Speed Tower tiers, Training Challenge restrictions, gyms and swaps.

import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "node-html-parser";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } from "discord.js";

import { createRpgClientFactory } from "./client_factory.js";
import { requireRpgCredentials, hasRpgCredentials } from "./credentials.js";
import { getLeaderboard, upsertLeaderboard } from "./storage.js";
import { findPokedexEntry, parsePokemonQuery } from "./pokedex.js";
import { lookupSwapStatus } from "./swap_status.js";
import { normalizeKey } from "../shared/pokename_utils.js";
import {
  buildDidYouMeanButtons,
  buildDidYouMeanCustomId,
  splitDidYouMeanCustomId,
  enforceDidYouMeanUser,
} from "../shared/did_you_mean.js";
import { logger } from "../shared/logger.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { challengeCard } from "../shared/leaderboard_buttons.js";
import { buildLeaderboardReplies } from "../shared/leaderboard_embed.js";
import { buildInfoReplies } from "../shared/info_embed.js";
import { replyRadioDrive } from "./radio_drive_replies.js";
import { getWinnersCircle, WINNERS_CIRCLE_TITLES, WINNERS_CIRCLE_URL } from "./winners_circle.js";
import { tppcTime, trainingChallengeResetMs } from "./ranking_time.js";

const SPEED_URL = "https://www.tppcrpg.net/speed_tower.php";
const SPEED_TIERS_KEY = "rpginfo:speed_tiers";
const SPEED_TIERS_TTL_MS = 5 * 60_000;
const TC_URL = "https://www.tppcrpg.net/training_challenge.php";
const TC_INELIGIBLE_KEY = "rpginfo:tc_ineligible";

const SWAP_SUBCOMMANDS = new Set([
  "swap",
  "swaps",
  "isswap",
  "secretswap",
  "issecretswap",
  "isss",
  "ss",
]);

const EVOLUTION_PATH = path.resolve("data/pokemon_evolutions.json");
const TRAINING_GYMS_PATH = path.resolve("data/training_gyms.json");

let evolutionBaseByName = null; // { normalizedName: normalizedBase }
let trainingGymsCache = null;

function getText(node) {
  if (!node) return "";
  return String(node.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeName(name) {
  return normalizeKey(String(name || ""));
}

function buildRpgInfoRetryCustomId(baseRest, name, userId) {
  const enc = (s) => encodeURIComponent(String(s ?? "").slice(0, 120));
  const rest = `${baseRest} ${name}`.trim();
  return buildDidYouMeanCustomId("rpginfo_retry", userId, enc(rest));
}

function buildRpgInfoDidYouMeanButtons(suggestions, baseRest, userId) {
  return buildDidYouMeanButtons(suggestions, (name) => ({
    label: name,
    customId: buildRpgInfoRetryCustomId(baseRest, name, userId),
  }));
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
      let button = null;
      if (typeof ButtonBuilder.from === "function") {
        try {
          button = ButtonBuilder.from(component);
        } catch {}
      }
      if (!button || typeof button.setDisabled !== "function") {
        const customId = component?.customId ?? component?.custom_id ?? "";
        const label = component?.label ?? component?.data?.label ?? "";
        const style = component?.style ?? component?.data?.style ?? ButtonStyle.Secondary;
        button = new ButtonBuilder();
        if (customId) button.setCustomId(customId);
        if (label) button.setLabel(label);
        if (style) button.setStyle(style);
        if (component?.emoji) button.setEmoji(component.emoji);
      }
      if (typeof button.setDisabled === "function") {
        button.setDisabled(true);
      }
      newRow.addComponents(button);
    }
    return newRow;
  });

  await interaction.update({ components: disabledRows }).catch(async () => {
    await interaction.deferUpdate().catch(() => {});
  });
}

function isTppcDaytime(now = new Date()) {
  const easternTime = now.toLocaleString("en-US", { timeZone: "America/New_York" });
  const easternDate = new Date(easternTime);
  const hour = easternDate.getHours();
  return hour >= 6 && hour < 18;
}

function formatInt(value) {
  return Number(value).toLocaleString("en-US");
}

function trainingChallengeRestrictionReplies(list) {
  const entries = [];
  let names = "";
  for (const name of list) {
    const label = escapeMarkdown(name);
    // Pack whole names before handing pages to the embed builder, so a
    // multiword Pokémon name cannot straddle two page descriptions.
    if (names && names.length + 2 + label.length > 3800) {
      entries.push(names);
      names = label;
    } else {
      names += `${names ? ", " : ""}${label}`;
    }
  }
  if (names) entries.push(names);
  return buildInfoReplies({
    title: "🧤 Training Challenge restrictions",
    entries: entries.length ? entries : ["No ineligible Pokémon are listed for the current Training Challenge."],
    footer: `${list.length.toLocaleString("en-US")} ineligible Pokémon · Current Training Challenge`,
  });
}

async function loadEvolutionMap() {
  if (evolutionBaseByName) return evolutionBaseByName;

  try {
    const raw = await fs.readFile(EVOLUTION_PATH, "utf8");
    const data = JSON.parse(raw);
    const baseByName = data?.base_by_name || {};
    const normalized = {};
    for (const [key, value] of Object.entries(baseByName)) {
      const normKey = normalizeName(key);
      if (!normKey) continue;
      normalized[normKey] = String(value || key);
    }
    evolutionBaseByName = normalized;
    return normalized;
  } catch (err) {
    console.error("[rpg] failed to load evolution data:", err);
    evolutionBaseByName = {};
    return evolutionBaseByName;
  }
}

async function loadTrainingGyms() {
  if (trainingGymsCache) return trainingGymsCache;
  try {
    const raw = await fs.readFile(TRAINING_GYMS_PATH, "utf8");
    const data = JSON.parse(raw);
    const rows = Array.isArray(data?.data) ? data.data : [];
    trainingGymsCache = rows
      .map((row) => ({
        name: String(row?.name ?? "").trim(),
        number: Number(row?.number),
        expDay: Number(row?.expDay),
        expNight: Number(row?.expNight),
        level: row?.level ? String(row.level).trim() : "",
      }))
      .filter(
        (row) =>
          row.name &&
          Number.isFinite(row.number) &&
          Number.isFinite(row.expDay) &&
          Number.isFinite(row.expNight)
      );
  } catch (err) {
    console.error("[rpg] failed to load training gyms:", err);
    trainingGymsCache = [];
  }
  return trainingGymsCache;
}

async function resolvePokemonName(raw) {
  const direct = await findPokedexEntry(raw);
  if (direct?.entry?.name) {
    return { name: direct.entry.name, variant: "", suggestions: [] };
  }

  const parsed = parsePokemonQuery(raw);
  const base = parsed.base || raw;
  const baseResult = base === raw ? direct : await findPokedexEntry(base);
  if (baseResult?.entry?.name) {
    return { name: baseResult.entry.name, variant: parsed.variant || "", suggestions: [] };
  }

  const suggestions = [];
  const seen = new Set();
  for (const list of [direct?.suggestions, baseResult?.suggestions]) {
    for (const name of list || []) {
      const key = String(name || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      suggestions.push(name);
      if (suggestions.length >= 5) break;
    }
    if (suggestions.length >= 5) break;
  }

  return { name: null, variant: parsed.variant || "", suggestions };
}

function isBaseEvolution(name, baseByName) {
  const norm = normalizeName(name);
  if (!norm) return true;
  const base = baseByName?.[norm];
  if (!base) return true;
  return base === norm;
}

const WINNER_ALIASES = new Map([
  ["safarizone", "safari"], ["sz", "safari"],
  ["speedtower", "speed"], ["radiotower", "radio"],
  ["roulette", "br"], ["battleroulette", "br"],
]);

function winnerReplies(topic, entries) {
  return buildInfoReplies({
    title: WINNERS_CIRCLE_TITLES[topic],
    url: WINNERS_CIRCLE_URL,
    fields: entries.map(({ label, date, result }) => ({
      name: [label, date].filter(Boolean).join(" · "),
      value: escapeMarkdown(result),
    })),
    footer: "TPPC · Winner’s Circle",
  });
}

function validSpeedTiers(tiers) {
  return Array.isArray(tiers) && tiers.length >= 3
    && tiers.every(row => /^.+ Tier$/i.test(row?.tier) && /^\d[\d,]* moves? or fewer$/i.test(row?.limit))
    && new Set(tiers.map(row => row.tier.toLowerCase())).size === tiers.length;
}

function parseSpeedTiers(html) {
  const root = parse(String(html || ""));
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

async function getSpeedTiers(client) {
  // A faster run can shift every cutoff during the month.
  const cached = await getLeaderboard({ challenge: SPEED_TIERS_KEY });
  const now = tppcTime();
  const monthStart = now.startOf("month").toMillis();
  if (cached?.updatedAt >= monthStart && now.toMillis() - cached.updatedAt < SPEED_TIERS_TTL_MS
      && validSpeedTiers(cached.payload?.tiers)) return cached.payload.tiers;

  const tiers = parseSpeedTiers(await client.fetchPage(SPEED_URL));
  if (tppcTime().startOf("month").toMillis() !== monthStart) {
    throw new Error("Speed Tower month changed while loading tiers.");
  }
  await upsertLeaderboard({ challenge: SPEED_TIERS_KEY, payload: { tiers } });
  return tiers;
}

function parseTrainingChallengeIneligible(html) {
  const root = parse(String(html || ""));
  for (const item of root.querySelectorAll("li, p")) {
    const text = getText(item);
    // v9 has two colons before the names. A name like Type: Null can contain another.
    const rule = /^Past winners\s*:\s*[^:]*cannot be entered\s*:\s*(.+)$/i.exec(text);
    const legacy = item.tagName === "P" && /ineligible/i.test(text) && /training challenge/i.test(text);
    const names = rule?.[1] ?? (legacy ? /^[^:]+:\s*(.+)$/.exec(text)?.[1] : null);
    if (!names) continue;
    const list = names.replace(/\.$/, "").split(",").map(name => name.trim());
    if (list.every(Boolean)) return list;
  }
  return null;
}

async function getTrainingChallengeIneligible(client) {
  const cached = await getLeaderboard({ challenge: TC_INELIGIBLE_KEY });
  const weekStart = trainingChallengeResetMs();
  const saved = cached?.payload?.list;
  if (cached?.updatedAt >= weekStart && Array.isArray(saved) && saved.length) return saved;

  const html = await client.fetchPage(TC_URL);
  const list = parseTrainingChallengeIneligible(html);
  if (!list?.length) {
    throw new Error("Training Challenge ineligible list not found.");
  }
  if (trainingChallengeResetMs() !== weekStart) {
    throw new Error("Training Challenge reset while loading the restrictions.");
  }
  await upsertLeaderboard({ challenge: TC_INELIGIBLE_KEY, payload: { list } });
  return list;
}

function scheduleTrainingChallengeIneligible(client) {
  let refreshedWeek = null;
  let refreshing = false;

  async function tick() {
    const weekStart = trainingChallengeResetMs();
    if (refreshing || refreshedWeek === weekStart) return;
    refreshing = true;
    try {
      await getTrainingChallengeIneligible(client);
      refreshedWeek = weekStart;
    } catch (err) {
      logger.error("rpginfo.tc.refresh.error", { error: logger.serializeError(err) });
      console.error("[rpg] failed to refresh training challenge ineligible list:", err);
    } finally {
      refreshing = false;
    }
  }

  tick();
  setInterval(tick, 10 * 60_000);
}

export function registerRpgInfo(register) {
  const cmd = "!rpginfo";
  const getClient = createRpgClientFactory();

  register(
    cmd,
    async ({ message, rest }) => {
      if (!message.guildId) return;
      if (!requireRpgCredentials(cmd)) {
        await message.reply("❌ RPG credentials are not configured.");
        return;
      }

      const raw = String(rest || "").trim();
      const parts = raw.split(/\s+/).filter(Boolean);
      const sub = String(parts[0] || "").toLowerCase();

      if (!sub || sub === "help") {
        await message.reply(
          [
            "**RPG info options:**",
            "Everyone can see the card. Only you can change its tabs for 5 minutes. Buttons have a 2-second cooldown unless you’re an admin or privileged user.",
            `• \`${cmd} gauntlet\` — Battle Gauntlet daily winners and all-time record`,
            "• `!info safari` — Safari Zone daily and weekly winners",
            "• `!info speed` — Speed Tower daily and monthly winners and all-time record",
            "• `!info speed tiers` — this month’s Speed Tower move limits",
            "• `!info radio` — Radio Tower Drive weekly winner, team and raffle",
            "• `!info radio requests` — today’s donation multipliers, filter with `!info radio pokemon` or `!info radio item`",
            "• `!info radio antenna` — progress and status, `!lb radio` — weekly standings",
            "• `!info br` — Battle Roulette daily, weekly and monthly winners and all-time record",
            `• \`${cmd} tc\` — Training Challenge ineligible list`,
            `• \`${cmd} tc eligible <pokemon>\` — Check Training Challenge eligibility`,
            "• `!info swap <pokemon>` — Check Secret Swap availability",
            `• \`${cmd} gym [count]\` — Top training gyms by exp`,
          ].join("\n")
        );
        return;
      }

      const topic = WINNER_ALIASES.get(sub) || sub;
      if (topic === "radio" && parts.length > 1) {
        return replyRadioDrive(message, parts.slice(1), getClient());
      }
      if (topic === "speed" && parts[1]?.toLowerCase() === "tiers") {
        if (parts.length !== 2) {
          await message.reply("Usage: `!info speed tiers`");
          return;
        }
        let tiers;
        try {
          tiers = await getSpeedTiers(getClient());
        } catch (err) {
          logger.error("rpginfo.speed_tiers.error", { error: logger.serializeError(err) });
          await message.reply("❌ Unable to load this month’s Speed Tower tiers right now.");
          return;
        }
        const replies = buildInfoReplies({
          title: "Speed Tower — This Month’s Tiers",
          url: SPEED_URL,
          fields: tiers.map(({ tier, limit }) => ({ name: escapeMarkdown(tier), value: limit, inline: true })),
          footer: "TPPC · Best run of the month",
        });
        await message.reply(challengeCard(message, "speed", "tiers", replies));
        return;
      }
      if (Object.hasOwn(WINNERS_CIRCLE_TITLES, topic)) {
        if (parts.length !== 1) {
          const standings = topic === "br" ? " For standings, use `!lb br [daily|weekly|monthly]`." : "";
          await message.reply(`Usage: \`!info ${topic}\`.${standings}`);
          return;
        }
        let entries;
        try {
          entries = await getWinnersCircle(getClient(), topic);
        } catch (err) {
          logger.error("rpginfo.winners_circle.error", { topic, error: logger.serializeError(err) });
          await message.reply("❌ Unable to load Winner’s Circle results right now.");
          return;
        }
        await message.reply(challengeCard(message, topic, "winners", winnerReplies(topic, entries)));
        return;
      }

      if (sub === "traininggyms" || sub === "gyms" || sub === "gym") {
        const countRaw = parts[1];
        const requested = countRaw ? Number(countRaw) : 5;
        if (!Number.isFinite(requested) || requested <= 0) {
          await message.reply(`Usage: \`${cmd} gym [count]\``);
          return;
        }
        const maxCount = 25;
        const count = Math.min(Math.floor(requested), maxCount);
        const gyms = await loadTrainingGyms();
        if (!gyms.length) {
          await message.reply("❌ Unable to load training gyms right now.");
          return;
        }

        const useNight = !isTppcDaytime();
        const expKey = useNight ? "expNight" : "expDay";
        const sorted = gyms
          .slice()
          .sort((a, b) => Number(b[expKey]) - Number(a[expKey]));
        const top = sorted.slice(0, Math.min(count, sorted.length));
        const timeLabel = useNight ? "NIGHT" : "DAY";
        const replies = buildLeaderboardReplies({
          title: "Training gym leaderboard",
          rows: top.map((gym) => ({
            name: gym.name,
            valueText: `${formatInt(gym[expKey])} EXP/battle`,
            detail: `Trainer #${gym.number}${gym.level ? ` · Lvl ${gym.level}` : ""}`,
          })),
          footer: `TPPC ${timeLabel} · Top ${top.length} training gym${top.length === 1 ? "" : "s"}`,
        });
        for (const reply of replies) {
          await message.reply(reply);
        }
        return;
      }

      if (SWAP_SUBCOMMANDS.has(sub)) {
        const queryRaw = parts.slice(1).join(" ").trim();
        if (!queryRaw) {
          await message.reply("Usage: `!info swap <pokemon>`");
          return;
        }

        try {
          const result = await lookupSwapStatus(queryRaw);
          if (result.status === "unavailable") {
            await message.reply("❌ Swap status data is unavailable right now.");
            return;
          }
          if (result.status === "not-found") {
            await message.reply(result.summary);
            return;
          }
          if (result.status === "empty") {
            await message.reply("Usage: `!info swap <pokemon>`");
            return;
          }

          const replies = buildInfoReplies({
            title: "🔄 Secret Swap",
            fields: [
              { name: "Matched Pokémon", value: escapeMarkdown(result.queryLabel), inline: true },
              {
                name: "Current Secret Swap status",
                value: result.entry.currentSecretSwap ? "**Available**" : "**Not available**",
                inline: true,
              },
              ...(result.notes.length ? [{
                name: "Other acquisition and history",
                value: result.notes.map((note) => `• ${escapeMarkdown(note)}`).join("\n"),
              }] : []),
            ],
          });
          for (const reply of replies) await message.reply(reply);
        } catch (err) {
          logger.error("rpginfo.swap.error", { error: logger.serializeError(err) });
          console.error("[rpg] failed to load swap status info:", err);
          await message.reply("❌ Unable to load swap status info right now.");
        }
        return;
      }

      if (sub === "tc" || sub === "training" || sub === "trainingchallenge") {
        const tail = parts.slice(1);
        const tailLower = tail.map((t) => t.toLowerCase());
        const isEligibleIndex = tailLower.indexOf("iseligible");
        const eligibleIndex = tailLower.indexOf("eligible");
        const markerIndex = isEligibleIndex >= 0 ? isEligibleIndex : eligibleIndex;
        const client = getClient();

        try {
          if (markerIndex >= 0) {
            const nameTokens = tail.slice(markerIndex + 1);
            if (!nameTokens.length) {
              await message.reply(`Usage: \`${cmd} tc eligible <pokemon>\``);
              return;
            }
            const nameRaw = nameTokens.join(" ").trim();
            const resolved = await resolvePokemonName(nameRaw);
            if (!resolved.name) {
              if (resolved.suggestions?.length) {
                const baseRest = `tc ${tail[markerIndex]}`;
                await message.reply({
                  content: `❌ Unknown Pokemon name: **${nameRaw}**.\nDid you mean:`,
                  components: buildRpgInfoDidYouMeanButtons(
                    resolved.suggestions,
                    baseRest,
                    message?.author?.id
                  ),
                });
              } else {
                await message.reply(`❌ Unknown Pokemon name: **${nameRaw}**.`);
              }
              return;
            }

            const baseByName = await loadEvolutionMap();
            const baseName = baseByName?.[normalizeName(resolved.name)] || resolved.name;

            const ineligible = await getTrainingChallengeIneligible(client);
            const bannedSet = new Set(ineligible.map(normalizeName));
            const normBase = normalizeName(baseName);
            const isBase = normalizeName(resolved.name) === normBase;
            const isBanned = bannedSet.has(normBase);

            const replies = buildInfoReplies({
              title: "🧤 Training Challenge eligibility",
              description: isBanned
                ? `**${escapeMarkdown(baseName)}** is ineligible for the current Training Challenge.`
                : "The base Pokémon might be eligible if it either evolves through the Pokemon Center, or is a basic pokemon that does not evolve.",
              fields: [
                { name: "Pokémon", value: escapeMarkdown(resolved.name), inline: true },
                ...(!isBase ? [{ name: "Base evolution", value: escapeMarkdown(baseName), inline: true }] : []),
                { name: "Eligibility", value: isBanned ? "**Ineligible**" : "**Might be eligible**" },
              ],
              footer: "Current Training Challenge · Eligibility is checked using the base evolution",
            });
            await message.reply(challengeCard(message, "tc", "find", replies));
            return;
          }

          const list = await getTrainingChallengeIneligible(client);
          await message.reply(challengeCard(message, "tc", "restrictions", trainingChallengeRestrictionReplies(list)));
        } catch (err) {
          logger.error("rpginfo.tc.error", { error: logger.serializeError(err) });
          console.error("[rpg] failed to load Training Challenge info:", err);
          await message.reply("❌ Unable to load Training Challenge info right now.");
        }
        return;
      }

      await message.reply(
        `Usage: \`${cmd} gauntlet|safari|speed|radio|br|tc|trainingchallenge|swap|gym\` or \`${cmd} tc eligible <pokemon>\``
      );
    },
    `${cmd} <topic> — show Winner’s Circle results, Radio Tower requests, Speed Tower tiers, Training Challenge, Secret Swap or gym info`,
    { aliases: ["!info"] }
  );
}

export function registerRpgInfoScheduler() {
  registerScheduler("rpginfo_training_challenge", () => {
    if (!hasRpgCredentials()) return;
    const client = createRpgClientFactory()();
    scheduleTrainingChallengeIneligible(client);
  });
}

export async function handleRpgInfoInteraction(interaction) {
  if (!interaction?.isButton?.()) return false;

  const id = String(interaction.customId || "");
  const parsed = splitDidYouMeanCustomId("rpginfo_retry", id);
  if (!parsed) return false;
  if (!(await enforceDidYouMeanUser(interaction, parsed.userId))) return false;

  const rest = decodeURIComponent(parsed.payload || "");
  await disableInteractionButtons(interaction);
  return { cmd: "!rpginfo", rest };
}

export const __testables = {
  parseTrainingChallengeIneligible,
  isBaseEvolution,
  normalizeName,
};
