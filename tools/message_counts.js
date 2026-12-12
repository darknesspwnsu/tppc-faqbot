// tools/message_counts.js
//
// Message count tracking for configured channels per guild.
// Includes helper for future data imports (not wired yet).

import fs from "node:fs/promises";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import { getDb } from "../db.js";
import { isAdminOrPrivileged } from "../auth.js";
import { MESSAGE_COUNT_CHANNELS_BY_GUILD } from "../configs/message_count_channels.js";
import { buildLeaderboardReply } from "../shared/leaderboard_embed.js";

const TOP_LIMIT = 10;
const FLAREON_PATH = "data/user_message_counts_flareon_migration_data.json";
const RESET_PREFIX = "resetcount:";

let flareonCountsPromise = null;

function trackedChannelsForGuild(guildId) {
  const config = MESSAGE_COUNT_CHANNELS_BY_GUILD?.[String(guildId || "")];
  if (Array.isArray(config)) {
    return { channels: new Set(config.map(String)), parents: new Set() };
  }
  const channels = Array.isArray(config?.channels) ? config.channels.map(String) : [];
  const parents = Array.isArray(config?.parentIds) ? config.parentIds.map(String) : [];
  return { channels: new Set(channels), parents: new Set(parents) };
}

function isTrackedChannel(message, tracked) {
  if (!tracked) return false;
  if (tracked.channels?.has(String(message.channelId))) return true;
  if (tracked.parents?.size && message.channel?.isThread?.()) {
    const parentId = message.channel.parentId ? String(message.channel.parentId) : "";
    if (parentId && tracked.parents.has(parentId)) return true;
  }
  return false;
}

function mention(id) {
  return `<@${id}>`;
}

async function incrementMessageCount({ guildId, userId }) {
  const db = getDb();
  await db.execute(
    `
    INSERT INTO message_counts (guild_id, user_id, count)
    VALUES (?, ?, 1)
    ON DUPLICATE KEY UPDATE count = count + 1
  `,
    [String(guildId), String(userId)]
  );
}

async function fetchMessageStanding({ guildId, userId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT count, rank_position
     FROM (
       SELECT user_id, count,
         ROW_NUMBER() OVER (ORDER BY count DESC, CHAR_LENGTH(user_id), user_id) AS rank_position
       FROM message_counts
       WHERE guild_id = ? AND count > 0
     ) AS ranked_counts
     WHERE user_id = ? LIMIT 1`,
    [String(guildId), String(userId)]
  );
  const count = Number(rows?.[0]?.count || 0);
  const rank = Number(rows?.[0]?.rank_position);
  return {
    count: Number.isFinite(count) && count > 0 ? count : 0,
    rank: Number.isSafeInteger(rank) && rank > 0 ? rank : null,
  };
}

async function loadFlareonCountsOnce() {
  if (!flareonCountsPromise) {
    flareonCountsPromise = fs.readFile(FLAREON_PATH, "utf8")
      .then(raw => {
        const parsed = JSON.parse(raw || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
      })
      .catch(err => {
        if (err?.code !== "ENOENT") console.warn("[count] failed to load flareon data:", err);
        return {};
      });
  }
  return flareonCountsPromise;
}

async function fetchMessageCounts({ guildId, limit = null }) {
  const db = getDb();
  const capped = limit === null ? null : Math.max(1, Math.min(50, limit));
  const [rows] = await db.execute(
    `
    SELECT user_id, count
    FROM message_counts
    WHERE guild_id = ? AND count > 0
    ORDER BY count DESC, CHAR_LENGTH(user_id), user_id
    ${capped === null ? "" : `LIMIT ${capped}`}
  `,
    [String(guildId)]
  );
  return (rows || []).map((row) => ({
    userId: String(row.user_id),
    count: Number(row.count || 0),
  }));
}

function mergeCounts(primary, extra) {
  const merged = new Map();
  for (const row of [...(primary || []), ...(extra || [])]) {
    const count = Number(row.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const userId = String(row.userId);
    merged.set(userId, (merged.get(userId) || 0) + count);
  }
  return [...merged.entries()]
    .map(([userId, count]) => ({ userId, count }))
    .sort((a, b) => b.count - a.count || a.userId.length - b.userId.length ||
      (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

async function fetchOverallCounts({ guildId }) {
  const [current, legacy] = await Promise.all([
    fetchMessageCounts({ guildId }),
    loadFlareonCountsOnce(),
  ]);
  const legacyRows = Object.entries(legacy?.[String(guildId)] || {})
    .map(([userId, count]) => ({ userId, count }));
  // Merge the entire sources before ranking; a combined winner may be outside
  // either source's top ten.
  return mergeCounts(current, legacyRows);
}

async function resolveDisplayNames(guild, rows) {
  const ids = rows.map((row) => row.userId);
  const names = new Map();
  if (!guild) return names;

  try {
    const members = await guild.members.fetch({ user: ids });
    members.forEach((member) => {
      const label = member.displayName || member.user?.username || member.id;
      names.set(member.id, label);
    });
  } catch {}

  for (const id of ids) {
    if (names.has(id)) continue;
    try {
      const user = await guild.client.users.fetch(id);
      names.set(id, user?.username || id);
    } catch {
      names.set(id, id);
    }
  }

  return names;
}

function renderLeaderboard(rows, names, overall) {
  return buildLeaderboardReply({
    title: "Yap leaderboard",
    leaderboardType: "yap",
    rows: rows.map(row => ({ userId: row.userId, name: names.get(row.userId), value: row.count })),
    unit: "messages",
    emptyText: "No message counts recorded yet. Chat in a tracked channel to get started.",
    footer: overall ? "Spectreon + Flareon message counts · This server" : "Spectreon message counts · This server",
  });
}

/**
 * Helper for future migrations:
 * - Accepts a JSON map of { guildId: { userId: count } }
 * - Does not run automatically.
 */
export async function importMessageCountsFromFile(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(raw || "{}");
  const db = getDb();

  for (const [guildId, entries] of Object.entries(parsed || {})) {
    for (const [userId, count] of Object.entries(entries || {})) {
      const total = Number(count || 0);
      if (!Number.isFinite(total) || total <= 0) continue;
      await db.execute(
        `
        INSERT INTO message_counts (guild_id, user_id, count)
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE count = VALUES(count)
      `,
        [String(guildId), String(userId), Math.floor(total)]
      );
    }
  }
}

async function resetSpectreonCounts({ guildId }) {
  const db = getDb();
  await db.execute(`DELETE FROM message_counts WHERE guild_id = ?`, [String(guildId)]);
}

export function registerMessageCounts(register) {
  register.listener(async ({ message, isCommand }) => {
    if (!message?.guildId) return;
    if (message.author?.bot) return;
    if (message.channel && message.channel.viewable === false) return;
    if (isCommand) return;

    const tracked = trackedChannelsForGuild(message.guildId);
    if (!isTrackedChannel(message, tracked)) return;

    await incrementMessageCount({
      guildId: message.guildId,
      userId: message.author.id,
    });
  });

  register(
    "!count",
    async ({ message, rest }) => {
      if (!message.guildId || !message.guild) {
        await message.reply("This command only works in servers.");
        return;
      }

      const raw = String(rest || "").trim();
      const tokens = raw.split(/\s+/).filter(Boolean);
      const wantsOverall = tokens.some((t) => t.toLowerCase() === "overall");
      const wantsLeaderboard = tokens.some((t) => ["leaderboard", "lb"].includes(t.toLowerCase()));

      if (wantsLeaderboard) {
        const rows = wantsOverall
          ? (await fetchOverallCounts({ guildId: message.guildId })).slice(0, TOP_LIMIT)
          : await fetchMessageCounts({ guildId: message.guildId, limit: TOP_LIMIT });
        const names = await resolveDisplayNames(message.guild, rows);
        await message.reply(renderLeaderboard(rows, names, wantsOverall));
        return;
      }

      const target = message.mentions?.users?.first?.() || message.author;
      let standing;
      if (wantsOverall) {
        const rows = await fetchOverallCounts({ guildId: message.guildId });
        const index = rows.findIndex(row => row.userId === String(target.id));
        standing = { count: index >= 0 ? rows[index].count : 0, rank: index >= 0 ? index + 1 : null };
      } else {
        standing = await fetchMessageStanding({ guildId: message.guildId, userId: target.id });
      }
      const total = standing.count;
      const suffix = wantsOverall ? " (overall)" : "";
      const countLabel = total === 1 ? "message" : "messages";
      const rankLabel = standing.rank === null ? "Unranked" : `#${standing.rank.toLocaleString("en-US")}`;
      await message.reply(`${mention(target.id)} has a message count of **${total}** ${countLabel}!${suffix}\nServer rank: **${rankLabel}**.`);
    },
    "!count [@user|leaderboard|lb] [overall] — show message counts and server rank in tracked channels",
    { aliases: ["!activity", "!yap"] }
  );

  register.slash(
    {
      name: "resetcount",
      description: "Reset Spectreon message counts for this server",
    },
    async ({ interaction }) => {
      if (!isAdminOrPrivileged(interaction)) {
        await interaction.reply({
          content: "❌ You do not have permission to reset message counts.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${RESET_PREFIX}confirm`)
          .setLabel("YES")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`${RESET_PREFIX}cancel`)
          .setLabel("CANCEL")
          .setStyle(ButtonStyle.Secondary)
      );

      await interaction.reply({
        content: "Confirm reset of Spectreon message counts for this server?",
        components: [row],
        flags: MessageFlags.Ephemeral,
      });
    },
    { admin: true }
  );

  register.component(RESET_PREFIX, async ({ interaction }) => {
    const action = interaction.customId?.slice(RESET_PREFIX.length) || "";
    if (!isAdminOrPrivileged(interaction)) {
      await interaction.reply({
        content: "❌ You do not have permission to reset message counts.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === "cancel") {
      await interaction.update({
        content: "Reset cancelled.",
        components: [],
      });
      return;
    }

    if (action === "confirm") {
      await resetSpectreonCounts({ guildId: interaction.guildId });
      await interaction.update({
        content: "✅ Spectreon message counts reset for this server.",
        components: [],
      });
      return;
    }

    await interaction.reply({
      content: "Unknown action.",
      flags: MessageFlags.Ephemeral,
    });
  });
}

export const __testables = {
  trackedChannelsForGuild,
  renderLeaderboard,
};
