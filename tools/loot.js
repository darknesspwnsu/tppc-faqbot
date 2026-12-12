// tools/loot.js
//
// Scheduled loot claims with first, random, and all-winner modes.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} from "discord.js";

import { isAdminOrPrivileged } from "../auth.js";
import { getDb } from "../db.js";
import { awardPoints } from "./points_store.js";
import { logger } from "../shared/logger.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { clearTimer, startInterval, startTimeout } from "../shared/timer_utils.js";
import { parseDurationSeconds } from "../shared/time_utils.js";
import { EVENT_ACCENTS, eventCard, eventWinners } from "../shared/event_cards.js";
import { buildLeaderboardReply } from "../shared/leaderboard_embed.js";
import {
  formatGameCadence,
  nextGameRunAtMs,
  parseGameCadence,
  parseGameEnabled,
} from "../shared/game_cadence.js";
import { cancelQueuedGame, clearGameRequests, requestGameStart } from "../shared/reward_game_queue.js";

const DEFAULT_CADENCE_MINUTES = 180;
const DEFAULT_CLAIM_SECONDS = 30;
const DEFAULT_MODE = "random";
const SCHEDULER_TICK_MS = 60_000;
const STARTUP_DELAY_MS = 5_000;
const EMPTY_RESULT_DELETE_DELAY_MS = 5_000;
const MIN_CLAIM_SECONDS = 10;
const MAX_CLAIM_SECONDS = 120;
const MAX_LEADERBOARD_LIMIT = 25;
const MODES = new Set(["random", "first", "all"]);

const activeByGuild = new Map();

let clientRef = null;
let schedulerBooted = false;
let schedulerTimer = null;
let startupTimer = null;
let tickInFlight = false;

function parseSeconds(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const sec = /[a-z]/i.test(text) ? parseDurationSeconds(text, null) : Number(text);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return Math.round(sec);
}

function parsePositiveInt(raw) {
  const value = Number(String(raw || "").trim());
  return Number.isInteger(value) && value > 0 ? value : null;
}

function parseChannelId(raw) {
  const text = String(raw || "").trim();
  const mention = /^<#(\d+)>$/.exec(text);
  if (mention) return mention[1];
  return /^\d+$/.test(text) ? text : null;
}

function tokenizeArgs(raw) {
  return String(raw || "").trim().split(/\s+/).filter(Boolean);
}

function chooseLootWinners({ mode, claimants, random = Math.random }) {
  const entries = Array.isArray(claimants) ? claimants : [];
  if (!entries.length) return [];
  if (mode === "all") return [...entries];
  if (mode === "first") return [entries[0]];
  const index = Math.min(entries.length - 1, Math.floor(random() * entries.length));
  return [entries[index]];
}

function toSettings(row) {
  const mode = String(row.mode || DEFAULT_MODE).toLowerCase();
  return {
    guildId: String(row.guild_id),
    channelId: row.channel_id ? String(row.channel_id) : null,
    enabled: Boolean(Number(row.enabled || 0)),
    cadenceMinutes: Number(row.cadence_minutes || DEFAULT_CADENCE_MINUTES),
    cadenceMaxMinutes: row.cadence_max_minutes == null ? null : Number(row.cadence_max_minutes),
    claimSeconds: Number(row.claim_seconds || DEFAULT_CLAIM_SECONDS),
    mode: MODES.has(mode) ? mode : DEFAULT_MODE,
    nextRunAtMs: Number(row.next_run_at_ms || 0),
    updatedBy: row.updated_by ? String(row.updated_by) : null,
  };
}

async function ensureSettings({ guildId, channelId = null, updatedBy = "system" }) {
  await getDb().execute(
    `
    INSERT INTO loot_settings (
      guild_id, channel_id, enabled, cadence_minutes, claim_seconds,
      mode, next_run_at_ms, updated_by
    ) VALUES (?, ?, 0, ?, ?, ?, 0, ?)
    ON DUPLICATE KEY UPDATE guild_id = VALUES(guild_id)
    `,
    [
      String(guildId),
      channelId ? String(channelId) : null,
      DEFAULT_CADENCE_MINUTES,
      DEFAULT_CLAIM_SECONDS,
      DEFAULT_MODE,
      String(updatedBy || "system"),
    ]
  );
}

async function getSettings({ guildId }) {
  const [rows] = await getDb().execute(
    `
    SELECT guild_id, channel_id, enabled, cadence_minutes, cadence_max_minutes, claim_seconds,
           mode, next_run_at_ms, updated_by
    FROM loot_settings
    WHERE guild_id = ?
    LIMIT 1
    `,
    [String(guildId)]
  );
  return rows?.[0] ? toSettings(rows[0]) : null;
}

async function updateSettings({ guildId, patch, updatedBy }) {
  await ensureSettings({ guildId, updatedBy });
  const columns = {
    channelId: "channel_id",
    enabled: "enabled",
    cadenceMinutes: "cadence_minutes",
    cadenceMaxMinutes: "cadence_max_minutes",
    claimSeconds: "claim_seconds",
    mode: "mode",
    nextRunAtMs: "next_run_at_ms",
  };
  const fields = [];
  const params = [];
  for (const [key, value] of Object.entries(patch || {})) {
    if (!columns[key]) continue;
    fields.push(`${columns[key]} = ?`);
    params.push(value);
  }
  fields.push("updated_by = ?");
  params.push(String(updatedBy || "system"), String(guildId));
  await getDb().execute(`UPDATE loot_settings SET ${fields.join(", ")} WHERE guild_id = ?`, params);
  return getSettings({ guildId });
}

async function listDueSettings(nowMs) {
  const [rows] = await getDb().execute(
    `
    SELECT guild_id, channel_id, enabled, cadence_minutes, cadence_max_minutes, claim_seconds,
           mode, next_run_at_ms, updated_by
    FROM loot_settings
    WHERE enabled = 1
      AND channel_id IS NOT NULL
      AND (next_run_at_ms = 0 OR next_run_at_ms <= ?)
    ORDER BY next_run_at_ms ASC
    LIMIT 20
    `,
    [Number(nowMs)]
  );
  return (rows || []).map(toSettings);
}

async function addScores({ guildId, winners }) {
  await awardPoints({ guildId, source: "loot", winners, points: 1 });
}

async function listScores({ guildId, limit = 10 }) {
  const capped = Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Number(limit || 10)));
  const [rows] = await getDb().execute(
    `
    SELECT user_id, display_name, score, last_win_at_ms
    FROM loot_scores
    WHERE guild_id = ?
    ORDER BY score DESC, last_win_at_ms ASC
    LIMIT ${capped}
    `,
    [String(guildId)]
  );
  return rows || [];
}

async function resetScores(guildId) {
  const [result] = await getDb().execute("DELETE FROM loot_scores WHERE guild_id = ?", [String(guildId)]);
  return Number(result?.affectedRows || 0);
}

function modeDescription(mode) {
  if (mode === "first") return "The first person to claim wins.";
  if (mode === "all") return "Everyone who claims in time wins.";
  return "One claimant will be selected at random.";
}

function buildClaimButton({ token, disabled = false }) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`loot:claim:${token}`)
      .setLabel("Claim chest")
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled)
  );
}

function renderDrop({ mode, endsAtMs, token }) {
  const instruction = mode === "random"
    ? "Press **Claim chest** to enter the draw."
    : "Press **Claim chest** before time runs out.";
  const reward = mode === "all" ? "1 point per claimant" : "1 point for the winner";
  return eventCard({
    title: "Treasure chest",
    accent: EVENT_ACCENTS.loot,
    body: `${instruction}\n${modeDescription(mode)}`,
    footer: `**Reward:** ${reward}\n**Ends:** <t:${Math.floor(endsAtMs / 1000)}:R>`,
    actions: token ? [buildClaimButton({ token })] : [],
  });
}

function renderResult({ mode, winners, claimCount, awardFailed = false, token }) {
  const lines = [winners.length ? "**Chest claimed**" : "**Chest expired**"];
  if (winners.length) {
    lines.push(awardFailed
      ? `🏆 ${eventWinners(winners)} won, but points could not be saved. Please ask staff for help.`
      : `🏆 ${eventWinners(winners)} earned **1 point${winners.length > 1 ? " each" : ""}**!`);
  } else {
    lines.push("Nobody claimed the chest in time.");
  }
  return eventCard({
    title: "Treasure chest",
    accent: awardFailed ? EVENT_ACCENTS.error : EVENT_ACCENTS.loot,
    body: lines.join("\n"),
    footer: mode === "random" ? `Eligible claims: **${claimCount}**` : undefined,
    actions: token ? [buildClaimButton({ token, disabled: true })] : [],
  });
}

async function finishLoot(state, firstWinner = null) {
  if (!state || state.finished) return;
  state.finished = true;
  clearTimer(state.expireTimer, `loot:${state.guildId}:expire`);

  const claimants = [...state.claimants.values()];
  const winners = firstWinner
    ? [firstWinner]
    : chooseLootWinners({ mode: state.mode, claimants });

  let awardFailed = false;
  try {
    await addScores({ guildId: state.guildId, winners });
  } catch (err) {
    awardFailed = true;
    logger.error("loot.score.failed", { guildId: state.guildId, error: logger.serializeError(err) });
  }

  try {
    await state.message.edit(renderResult({
      mode: state.mode,
      winners,
      claimCount: claimants.length,
      awardFailed,
      token: state.token,
    }));
  } catch (err) {
    logger.warn("loot.result_edit.failed", { guildId: state.guildId, error: logger.serializeError(err) });
  } finally {
    if (activeByGuild.get(String(state.guildId)) === state) activeByGuild.delete(String(state.guildId));
    state.releaseGame?.();
  }

  if (!claimants.length && !awardFailed) {
    startTimeout({
      label: `loot:${state.guildId}:delete_empty`,
      ms: EMPTY_RESULT_DELETE_DELAY_MS,
      fn: async () => {
        try {
          await state.message.delete?.();
        } catch (err) {
          logger.warn("loot.empty_delete.failed", { guildId: state.guildId, error: logger.serializeError(err) });
        }
      },
    });
  }
}

async function postLootNow(setting, { mode: modeOverride = null } = {}, releaseGame = null) {
  const guildId = String(setting.guildId);
  if (!clientRef) return { ok: false, reason: "missing_client" };
  if (activeByGuild.has(guildId)) return { ok: false, reason: "already_active" };

  const mode = MODES.has(modeOverride) ? modeOverride : setting.mode;
  const channel = await clientRef.channels.fetch(setting.channelId).catch(() => null);
  if (!channel?.isTextBased?.() || typeof channel.send !== "function") {
    return { ok: false, reason: "invalid_channel" };
  }

  const claimSeconds = Math.max(
    MIN_CLAIM_SECONDS,
    Math.min(MAX_CLAIM_SECONDS, Number(setting.claimSeconds || DEFAULT_CLAIM_SECONDS))
  );
  const endsAtMs = Date.now() + claimSeconds * 1000;
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let message;
  try {
    message = await channel.send(renderDrop({ mode, endsAtMs, token }));
  } catch (err) {
    logger.warn("loot.send.failed", { guildId, error: logger.serializeError(err) });
    return { ok: false, reason: "send_failed" };
  }

  const state = {
    guildId,
    channelId: String(setting.channelId),
    token,
    mode,
    claimants: new Map(),
    message,
    endsAtMs,
    expireTimer: null,
    finished: false,
    releaseGame,
  };
  state.expireTimer = startTimeout({
    label: `loot:${guildId}:expire`,
    ms: claimSeconds * 1000,
    fn: () => void finishLoot(state),
  });
  activeByGuild.set(guildId, state);

  try {
    await updateSettings({
      guildId,
      patch: { nextRunAtMs: nextGameRunAtMs(setting) },
      updatedBy: setting.updatedBy || "scheduler",
    });
  } catch (err) {
    // The chest is public and active, so its shared reservation must remain held.
    logger.error("loot.schedule_update.failed", { guildId, error: logger.serializeError(err) });
  }
  return { ok: true };
}

async function rescheduleLoot(setting) {
  await updateSettings({
    guildId: setting.guildId,
    patch: { nextRunAtMs: nextGameRunAtMs(setting) },
    updatedBy: setting.updatedBy || "scheduler",
  });
}

async function postLoot(setting, overrides = {}, { scheduled = false } = {}) {
  const guildId = String(setting.guildId);
  if (!clientRef) return { ok: false, reason: "missing_client" };
  const result = await requestGameStart({
    guildId,
    gameId: "loot",
    isActive: () => activeByGuild.has(guildId),
    start: async ({ release, queued }) => {
      let current = setting;
      if (queued) {
        current = await getSettings({ guildId });
        if (!current) return { ok: false, reason: "missing_settings" };
        if (scheduled && !current.enabled) return { ok: false, reason: "disabled" };
        if (!scheduled) {
          current = {
            ...current,
            channelId: current.channelId || setting.channelId,
            updatedBy: setting.updatedBy || current.updatedBy,
          };
        }
      }
      return postLootNow(current, overrides, release);
    },
    onQueuedFailure: async () => {
      const current = await getSettings({ guildId });
      if (current?.enabled) await rescheduleLoot(current);
    },
  });
  if (!result.ok && result.reason === "queue_full" && scheduled) await rescheduleLoot(setting);
  return result;
}

async function schedulerTick() {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    const nowMs = Date.now();
    const settings = await listDueSettings(nowMs);
    for (const setting of settings) {
      // eslint-disable-next-line no-await-in-loop
      const result = await postLoot(setting, {}, { scheduled: true });
      if (!result.ok && !["already_active", "queued", "queue_full"].includes(result.reason)) {
        // eslint-disable-next-line no-await-in-loop
        await rescheduleLoot(setting);
      }
    }
  } finally {
    tickInFlight = false;
  }
}

function runSchedulerTick() {
  void schedulerTick().catch((err) => {
    logger.error("loot.scheduler.failed", { error: logger.serializeError(err) });
  });
}

function startScheduler(context = {}) {
  if (context.client) clientRef = context.client;
  if (schedulerBooted) return;
  schedulerBooted = true;
  schedulerTimer = startInterval({ label: "loot:scheduler", ms: SCHEDULER_TICK_MS, fn: runSchedulerTick });
  startupTimer = startTimeout({ label: "loot:startup", ms: STARTUP_DELAY_MS, fn: runSchedulerTick });
}

function stopScheduler() {
  schedulerBooted = false;
  clearGameRequests("loot");
  clearTimer(schedulerTimer, "loot:scheduler");
  clearTimer(startupTimer, "loot:startup");
  schedulerTimer = null;
  startupTimer = null;
  for (const state of activeByGuild.values()) clearTimer(state.expireTimer, `loot:${state.guildId}:expire`);
  activeByGuild.clear();
}

function commandPrefix(cmd) {
  return String(cmd || "!").startsWith("?") ? "?" : "!";
}

function helpText(prefix) {
  return [
    "**Loot Commands**",
    `• \`${prefix}loot help\``,
    `• \`${prefix}loot leaderboard [limit]\` (shortcut: \`${prefix}loot lb [limit]\`)`,
    "",
    "**Admin/Privileged**",
    `• \`${prefix}loot status\``,
    `• \`${prefix}loot config channel <#channel|channel_id>\``,
    `• \`${prefix}loot config enabled <on [delay]|off>\` (for example, \`on 1h\`; no delay starts ASAP)`,
    `• \`${prefix}loot config cadence <min> [max]\` (for example, \`2h 4h\`; one duration is fixed)`,
    `• \`${prefix}loot config claim <30s>\``,
    `• \`${prefix}loot config mode <random|first|all>\``,
    `• \`${prefix}loot run now [random|first|all]\``,
    `• \`${prefix}loot reset scores\``,
    "",
    "Cadence ranges choose a fresh random interval after each drop.",
    "Each successful loot claim adds 1 point to your wallet.",
    "Resetting loot scores affects only the leaderboard; wallet points stay unchanged.",
  ].join("\n");
}

async function handleStatus(message) {
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  const settings = await getSettings({ guildId: message.guildId });
  const nextRun = settings.enabled && settings.nextRunAtMs
    ? `<t:${Math.floor(settings.nextRunAtMs / 1000)}:R>`
    : "Not scheduled";
  await message.reply([
    "**Loot Status**",
    `Enabled: **${settings.enabled ? "Yes" : "No"}**`,
    `Channel: ${settings.channelId ? `<#${settings.channelId}>` : "Not set"}`,
    `Cadence: **${formatGameCadence(settings)}**`,
    `Claim Period: **${settings.claimSeconds}s**`,
    `Mode: **${settings.mode}**`,
    `Next Run: **${nextRun}**`,
    `Active Drop: **${activeByGuild.has(String(message.guildId)) ? "Yes" : "No"}**`,
  ].join("\n"));
}

async function handleLeaderboard(message, tokens) {
  const limit = Math.min(MAX_LEADERBOARD_LIMIT, parsePositiveInt(tokens[0]) || 10);
  const rows = await listScores({ guildId: message.guildId, limit });
  await message.reply(buildLeaderboardReply({
    title: "Loot leaderboard",
    leaderboardType: "loot",
    rows: rows.map(row => ({ userId: row.user_id, name: row.display_name, value: row.score })),
    unit: "points",
    emptyText: "No loot scores yet.",
    footer: "Game scores · This server",
  }));
}

async function handleConfig(message, tokens, prefix) {
  const field = String(tokens.shift() || "show").toLowerCase();
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  if (field === "show") return handleStatus(message);

  if (field === "channel") {
    const channelId = parseChannelId(tokens[0]);
    if (!channelId) return message.reply(`Usage: \`${prefix}loot config channel <#channel|channel_id>\``);
    await updateSettings({ guildId: message.guildId, patch: { channelId }, updatedBy: message.author?.id });
    await message.reply(`Loot channel set to <#${channelId}>.`);
    return;
  }

  if (field === "enabled") {
    const parsed = parseGameEnabled(tokens);
    if (!parsed) return message.reply(`Usage: \`${prefix}loot config enabled <on [delay]|off>\` (for example, \`on 1h\`).`);
    const { enabled, delayMs } = parsed;
    const nextRunAtMs = enabled ? Date.now() + delayMs : 0;
    await updateSettings({
      guildId: message.guildId,
      patch: { enabled: enabled ? 1 : 0, nextRunAtMs },
      updatedBy: message.author?.id,
    });
    cancelQueuedGame({ guildId: message.guildId, gameId: "loot" });
    await message.reply(enabled
      ? `Loot is now **enabled**. The next drop ${delayMs ? `is scheduled <t:${Math.floor(nextRunAtMs / 1000)}:R>` : "will start as soon as possible"}.`
      : "Loot is now **disabled**. Queued loot was canceled; any active drop will finish.");
    if (enabled && !delayMs) runSchedulerTick();
    return;
  }

  if (field === "cadence") {
    const cadence = parseGameCadence(tokens);
    if (!cadence) {
      return message.reply(`Usage: \`${prefix}loot config cadence <min> [max]\`. Use durations between 5 minutes and 7 days, with max at least min.`);
    }
    const current = await getSettings({ guildId: message.guildId });
    const patch = { ...cadence };
    if (current.enabled) patch.nextRunAtMs = nextGameRunAtMs({ ...current, ...cadence });
    await updateSettings({ guildId: message.guildId, patch, updatedBy: message.author?.id });
    if (current.enabled) cancelQueuedGame({ guildId: message.guildId, gameId: "loot" });
    await message.reply(`Loot cadence set to **${formatGameCadence(cadence)}**.`);
    return;
  }

  if (field === "claim" || field === "duration") {
    const seconds = parseSeconds(tokens.join(" "));
    if (!seconds || seconds < MIN_CLAIM_SECONDS || seconds > MAX_CLAIM_SECONDS) {
      return message.reply("Claim period must be between 10 and 120 seconds.");
    }
    await updateSettings({ guildId: message.guildId, patch: { claimSeconds: seconds }, updatedBy: message.author?.id });
    await message.reply(`Loot claim period set to **${seconds}s**.`);
    return;
  }

  if (field === "mode") {
    const mode = String(tokens[0] || "").toLowerCase();
    if (!MODES.has(mode)) return message.reply("Mode must be `random`, `first`, or `all`.");
    await updateSettings({ guildId: message.guildId, patch: { mode }, updatedBy: message.author?.id });
    await message.reply(`Loot mode set to **${mode}**.`);
    return;
  }

  await message.reply(`Unknown config field. Try \`${prefix}loot help\`.`);
}

async function handleRunNow(message, tokens, prefix) {
  const rawMode = String(tokens[0] || "").toLowerCase();
  if (rawMode && !MODES.has(rawMode)) {
    await message.reply(`Usage: \`${prefix}loot run now [random|first|all]\``);
    return;
  }
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  const settings = await getSettings({ guildId: message.guildId });
  const result = await postLoot(
    { ...settings, channelId: settings.channelId || message.channelId, updatedBy: message.author?.id },
    { mode: rawMode || null }
  );
  if (result.ok) return;
  const messages = {
    already_active: "A loot drop is already active.",
    queued: "Loot is queued and will start shortly after the active game finishes.",
    queue_full: "Another game is active and one game is already queued. Try again after a game finishes.",
    invalid_channel: "The configured loot channel is unavailable.",
    send_failed: "Discord rejected the loot message. Check the bot's channel permissions.",
  };
  await message.reply(messages[result.reason] || `Could not start loot (${result.reason || "unknown error"}).`);
}

export function registerLootScheduler() {
  registerScheduler("loot", startScheduler, stopScheduler);
}

export function registerLoot(register) {
  register.listener?.(({ message }) => {
    if (message?.client && !clientRef) clientRef = message.client;
  });

  register.component("loot:claim:", async ({ interaction }) => {
    if (!interaction.isButton?.() || !interaction.guildId) return;
    const token = String(interaction.customId || "").split(":")[2];
    const state = activeByGuild.get(String(interaction.guildId));
    if (!state || state.token !== token || state.finished || Date.now() >= state.endsAtMs) {
      await interaction.reply({ content: "This loot drop has ended.", flags: MessageFlags.Ephemeral });
      return;
    }

    const userId = String(interaction.user?.id || "");
    if (state.claimants.has(userId)) {
      await interaction.reply({ content: "You already claimed this loot drop.", flags: MessageFlags.Ephemeral });
      return;
    }
    const displayName = interaction.member?.displayName || interaction.user?.globalName || interaction.user?.username || userId;
    const claimant = { userId, displayName: String(displayName) };
    state.claimants.set(userId, claimant);

    if (state.mode === "first") {
      await interaction.reply({ content: "You claimed the loot first!", flags: MessageFlags.Ephemeral });
      await finishLoot(state, claimant);
      return;
    }
    await interaction.reply({
      content: state.mode === "all" ? "Loot claimed!" : "You entered the random loot draw!",
      flags: MessageFlags.Ephemeral,
    });
  });

  register.expose({
    logicalId: "loot.main",
    name: "loot",
    handler: async ({ message, rest, cmd }) => {
      if (!message?.guildId) return;
      if (message.client && !clientRef) clientRef = message.client;
      const prefix = commandPrefix(cmd);
      const tokens = tokenizeArgs(rest);
      const sub = String(tokens.shift() || "help").toLowerCase();

      if (sub === "help") return message.reply(helpText(prefix));
      if (sub === "leaderboard" || sub === "lb") return handleLeaderboard(message, tokens);

      if (!isAdminOrPrivileged(message)) {
        await message.reply("You do not have permission to manage loot.");
        return;
      }
      if (sub === "status") return handleStatus(message);
      if (sub === "config") return handleConfig(message, tokens, prefix);
      if (sub === "run") {
        if (String(tokens.shift() || "").toLowerCase() !== "now") {
          return message.reply(`Usage: \`${prefix}loot run now [random|first|all]\``);
        }
        return handleRunNow(message, tokens, prefix);
      }
      if (sub === "reset") {
        if (String(tokens.shift() || "").toLowerCase() !== "scores") {
          return message.reply(`Usage: \`${prefix}loot reset scores\``);
        }
        const count = await resetScores(message.guildId);
        await message.reply(`Reset loot scores for **${count}** player(s). Wallet points are unchanged.`);
        return;
      }
      await message.reply(helpText(prefix));
    },
    help: "!loot — scheduled loot claims and leaderboard",
    opts: { helpTier: "normal" },
  });
}

export const __testables = {
  chooseLootWinners,
  modeDescription,
  renderDrop,
  renderResult,
  postLoot,
  schedulerTick,
  stopScheduler,
};
