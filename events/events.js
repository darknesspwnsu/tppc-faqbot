// events/events.js
//
// RPG events + special day announcements + subscriptions.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from "discord.js";
import { getDb } from "../db.js";
import { logger } from "../shared/logger.js";
import { metrics } from "../shared/metrics.js";
import { sendDm } from "../shared/dm.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { RPG_EVENT_CHANNELS_BY_GUILD } from "../configs/rpg_event_channels.js";
import { ADMIN_ANNOUNCEMENT_CHANNELS_BY_GUILD } from "../configs/admin_announcement_channels.js";
import { RPG_EVENTS, RPG_EVENT_TIMEZONE, computeEventWindow, computeNextStart, startOfDayInZone } from "./rpg_events.js";
import { loadSpecialDays, computeSpecialDayWindow } from "./special_days.js";
import { detectRadioTower, buildRadioTowerMessage } from "../rpg/radio_tower.js";
import { getPromoForGuild, refreshPromoForGuilds } from "../tools/promo.js";

const EVENT_SUB_LIMIT = 1000;
const EVENT_NOTIFY_DELAY_MS = 1000;
const MAX_TIMEOUT_MS = 2_000_000_000; // setTimeout limit safety
const ADMIN_ANNOUNCEMENT_EVENT_ID = "discord_announcements";
const SUBSCRIPTION_SNAPSHOT_INTERVAL_MS = 60 * 60_000;
const PROMO_ANNOUNCE_MAX_ATTEMPTS = 4;
const PROMO_ANNOUNCE_RETRY_DELAYS_MS = [30, 60, 120].map((minutes) => minutes * 60_000);
const SPECIAL_DAY_RETRY_MS = 15 * 60_000;

const weeklyPromoAnnouncements = new Map(); // startMs -> bounded attempt state

function enabledRpgEvents() {
  return RPG_EVENTS.filter((event) => event.enabled !== false);
}

function radioTowerEvent() {
  return enabledRpgEvents().find((event) => event.kind === "radio_tower");
}

function mention(id) {
  return `<@${id}>`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleTimeout(fn, delayMs) {
  const delay = Number.isFinite(delayMs) ? delayMs : 0;
  const safeDelay = delay > MAX_TIMEOUT_MS ? MAX_TIMEOUT_MS : Math.max(0, delay);
  return setTimeout(fn, safeDelay);
}

async function listSubscriptions(userId) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT event_id FROM event_subscriptions WHERE user_id = ? ORDER BY event_id ASC`,
    [String(userId)]
  );
  return (rows || []).map((row) => String(row.event_id));
}

async function addSubscription(userId, eventId) {
  const db = getDb();
  await db.execute(
    `
    INSERT IGNORE INTO event_subscriptions (user_id, event_id)
    VALUES (?, ?)
  `,
    [String(userId), String(eventId)]
  );
}

async function removeSubscription(userId, eventId) {
  const db = getDb();
  await db.execute(
    `DELETE FROM event_subscriptions WHERE user_id = ? AND event_id = ?`,
    [String(userId), String(eventId)]
  );
}

async function clearSubscriptions(userId) {
  const db = getDb();
  await db.execute(`DELETE FROM event_subscriptions WHERE user_id = ?`, [String(userId)]);
}

async function listSubscribers(eventId) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT user_id FROM event_subscriptions WHERE event_id = ?`,
    [String(eventId)]
  );
  return (rows || []).map((row) => String(row.user_id));
}

async function recordSubscriptionSnapshot() {
  const db = getDb();
  const allIds = listAllEventIds();
  const [[usersWithAny]] = await db.execute(
    `SELECT COUNT(DISTINCT user_id) AS count FROM event_subscriptions`
  );
  const [[usersWithAll]] = await db.execute(
    `
    SELECT COUNT(*) AS count
    FROM (
      SELECT user_id
      FROM event_subscriptions
      WHERE event_id IN (${allIds.map(() => "?").join(", ")})
      GROUP BY user_id
      HAVING COUNT(DISTINCT event_id) = ?
    ) AS all_subs
  `,
    [...allIds, allIds.length]
  );
  const [byEvent] = await db.execute(
    `
    SELECT event_id, COUNT(*) AS count
    FROM event_subscriptions
    GROUP BY event_id
  `
  );

  void metrics.increment(
    "events.subscriptions.snapshot",
    { type: "users_with_any" },
    Number(usersWithAny?.count || 0)
  );
  void metrics.increment(
    "events.subscriptions.snapshot",
    { type: "users_with_all" },
    Number(usersWithAll?.count || 0)
  );

  for (const row of byEvent || []) {
    void metrics.increment(
      "events.subscriptions.by_event",
      { event_id: String(row.event_id) },
      Number(row.count || 0)
    );
  }
}

function scheduleSubscriptionSnapshots() {
  const now = Date.now();
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  next.setUTCHours(next.getUTCHours() + 1);
  let delay = next.getTime() - now;
  if (!Number.isFinite(delay) || delay < 0) delay = 60_000;
  scheduleTimeout(async function tick() {
    try {
      await recordSubscriptionSnapshot();
    } catch (err) {
      logger.warn("events.subscriptions.snapshot.failed", { error: logger.serializeError(err) });
    }
    scheduleTimeout(tick, SUBSCRIPTION_SNAPSHOT_INTERVAL_MS);
  }, delay);
}

async function recordOccurrence({ eventId, startMs, endMs, source }) {
  const db = getDb();
  await db.execute(
    `
    INSERT IGNORE INTO event_occurrences (event_id, start_ms, end_ms, source)
    VALUES (?, ?, ?, ?)
  `,
    [String(eventId), Number(startMs), Number(endMs), String(source || "scheduled")]
  );
}

async function getLatestOccurrence(eventId) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT start_ms, end_ms FROM event_occurrences WHERE event_id = ? ORDER BY start_ms DESC LIMIT 1`,
    [String(eventId)]
  );
  if (!rows?.length) return null;
  const row = rows[0];
  return {
    start: new Date(Number(row.start_ms)),
    end: new Date(Number(row.end_ms)),
  };
}

async function hasOccurrence(eventId, startMs) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT 1 FROM event_occurrences WHERE event_id = ? AND start_ms = ? LIMIT 1`,
    [String(eventId), Number(startMs)]
  );
  return !!rows?.length;
}

async function hasChannelNotification(eventId, startMs) {
  const db = getDb();
  const [rows] = await db.execute(
    `
    SELECT 1
    FROM event_notifications
    WHERE event_id = ?
      AND start_ms = ?
      AND target_type = 'channel'
    LIMIT 1
  `,
    [String(eventId), Number(startMs)]
  );
  return !!rows?.length;
}

async function wasNotified({ eventId, startMs, targetType, targetId, channelId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `
    SELECT 1 FROM event_notifications
    WHERE event_id = ?
      AND start_ms = ?
      AND target_type = ?
      AND target_id = ?
      AND COALESCE(channel_id, '') = ?
    LIMIT 1
  `,
    [String(eventId), Number(startMs), String(targetType), String(targetId), channelId ? String(channelId) : ""]
  );
  return !!rows?.length;
}

async function recordNotification({ eventId, startMs, targetType, targetId, guildId, channelId }) {
  const db = getDb();
  await db.execute(
    `
    INSERT IGNORE INTO event_notifications
      (event_id, start_ms, target_type, target_id, guild_id, channel_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
    [
      String(eventId),
      Number(startMs),
      String(targetType),
      String(targetId),
      guildId ? String(guildId) : null,
      // channel_id is part of the primary key, including for DM notifications.
      channelId ? String(channelId) : "",
    ]
  );
}

function formatDuration(ms) {
  const total = Math.round(ms / 1000);
  if (total <= 0) return "0s";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

function buildEventMessage(event, start, end, { promo, now } = {}) {
  if (event.id === "weekly_promo") {
    const promoText = promo ? `Current promo: **${promo}**.` : "Current promo: **Not set**.";
    return `📣 **Weekly TPPC promo has been refreshed.**\n${promoText}\nDuration: **7 days**.`;
  }
  let duration = "";
  if (end && start) {
    const startMs = start.getTime();
    const endMs = end.getTime();
    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    const totalMs = Math.max(0, endMs - startMs);
    const remainingMs = Math.max(0, endMs - nowMs);
    duration = `Duration: **${formatDuration(Math.min(totalMs, remainingMs))}**.`;
  }
  return `📣 **${event.name}** has begun.\n${event.description || ""}\n${duration}`.trim();
}

function getDefaultPromoGuildId(client) {
  const entries = Object.entries(RPG_EVENT_CHANNELS_BY_GUILD || {});
  for (const [guildId] of entries) {
    if (client?.guilds?.cache?.has?.(String(guildId))) return String(guildId);
  }
  const first = client?.guilds?.cache?.keys?.().next?.().value;
  return first ? String(first) : null;
}

function describeEventId(id) {
  if (id === ADMIN_ANNOUNCEMENT_EVENT_ID) {
    return "• `discord_announcements` — Admin announcements forwarded from the official Discord announcements channel.";
  }
  const entry = RPG_EVENTS.find((event) => event.id === id);
  if (!entry) return `• \`${id}\``;
  if (entry.enabled === false) return `• \`${id}\` — ${entry.name} (paused)`;
  const desc = entry.description || entry.name;
  return `• \`${id}\` — ${desc}`;
}

function getAnnouncementChannels(client) {
  if (!client?.guilds?.cache?.get) return [];
  const entries = Object.entries(RPG_EVENT_CHANNELS_BY_GUILD || {});
  const output = [];
  for (const [guildId, channelIds] of entries) {
    const guild = client.guilds.cache.get(String(guildId));
    if (!guild) continue;
    const list = Array.isArray(channelIds) ? channelIds : [];
    if (!list.length) continue;
    for (const channelId of list) {
      output.push({ guildId: String(guildId), channelId: String(channelId) });
    }
  }
  return output;
}

function getPromoAnnouncementGuildIds(client) {
  const ids = new Set();
  for (const entry of getAnnouncementChannels(client)) {
    if (entry.guildId) ids.add(String(entry.guildId));
  }
  const defaultGuildId = getDefaultPromoGuildId(client);
  if (defaultGuildId) ids.add(String(defaultGuildId));
  return [...ids];
}

function scheduleWeeklyPromoRetry({ client, event, start, end, source }, state) {
  if (state.timer || state.terminal || state.complete) return;
  if (state.nextAttemptAtMs >= end.getTime() || Date.now() >= end.getTime()) return;
  state.timer = scheduleTimeout(async () => {
    state.timer = null;
    await attemptWeeklyPromoAnnouncement({ client, event, start, end, source: source || "retry" });
  }, Math.max(0, state.nextAttemptAtMs - Date.now()));
}

async function attemptWeeklyPromoAnnouncement({ client, event, start, end, source }) {
  if (Date.now() >= end.getTime()) return false;
  const key = start.getTime();
  // Expired windows cannot retain timers or reset the current week's allowance.
  for (const [oldKey, oldState] of weeklyPromoAnnouncements) {
    if (oldState.endMs <= Date.now() && !oldState.active) {
      if (oldState.timer) clearTimeout(oldState.timer);
      weeklyPromoAnnouncements.delete(oldKey);
    }
  }
  let state = weeklyPromoAnnouncements.get(key);
  if (!state) {
    state = {
      attempts: 0, nextAttemptAtMs: 0,
      timer: null, active: false, terminal: false, complete: false, endMs: end.getTime(),
    };
    weeklyPromoAnnouncements.set(key, state);
  }
  if (state.complete) return true;
  if (state.active || state.terminal || state.attempts >= PROMO_ANNOUNCE_MAX_ATTEMPTS) return false;
  if (Date.now() < state.nextAttemptAtMs) {
    scheduleWeeklyPromoRetry({ client, event, start, end, source }, state);
    return false;
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.active = true;
  state.attempts += 1;
  let announced = false;
  let cooldown = false;
  let retryAtMs = 0;
  try {
    const exists = await hasOccurrence(event.id, key);
    if (exists) {
      let delivered = true;
      for (const { channelId } of getAnnouncementChannels(client)) {
        if (!(await wasNotified({
          eventId: event.id,
          startMs: key,
          targetType: "channel",
          targetId: channelId,
          channelId,
        }))) {
          delivered = false;
          break;
        }
      }
      if (delivered) {
        announced = true;
        return true;
      }
    }

    const guildIds = getPromoAnnouncementGuildIds(client);
    const res = await refreshPromoForGuilds(guildIds, "event");
    retryAtMs = Number.isFinite(res?.retryAtMs) ? res.retryAtMs : 0;
    if (!res?.ok && res?.reason === "cooldown") {
      // The shared refresh gate made no request; preserve the event attempt slot.
      state.attempts -= 1;
      cooldown = true;
      // A missing or expired deadline must not create an immediate retry loop.
      if (retryAtMs <= Date.now()) state.terminal = true;
      return false;
    }
    if (!res?.ok && ["retry-limit", "missing-credentials", "no-guilds"].includes(res?.reason)) {
      state.terminal = true;
      return false;
    }
    if (!res?.ok || res?.unchangedStaleGuilds?.length) return false;
    // A refresh can span rollover; do not announce the next week's prize here.
    if (Date.now() >= end.getTime()) return false;

    const result = await announceEvent({
      client,
      event,
      start,
      end,
      source,
      requireAllChannelsBeforeRecord: true,
    });
    announced = !!result?.ok;
    return announced;
  } catch (err) {
    logger.warn("events.promo.announce.failed", {
      startMs: key,
      source,
      error: logger.serializeError(err),
    });
    return false;
  } finally {
    state.active = false;
    state.complete = announced;
    if (!announced && !state.terminal) {
      if (state.attempts >= PROMO_ANNOUNCE_MAX_ATTEMPTS) {
        state.terminal = true;
        logger.warn("events.promo.retry.exhausted", { startMs: key, attempts: state.attempts });
      } else {
        const delay = cooldown
          ? PROMO_ANNOUNCE_RETRY_DELAYS_MS[0]
          : PROMO_ANNOUNCE_RETRY_DELAYS_MS[Math.max(0, state.attempts - 1)];
        state.nextAttemptAtMs = cooldown
          ? retryAtMs
          : Math.max(Date.now() + delay, retryAtMs);
        scheduleWeeklyPromoRetry({ client, event, start, end, source }, state);
      }
    }
  }
}

function isAdminAnnouncementChannel(message) {
  if (!message?.guildId || !message?.channelId) return false;
  const channels = ADMIN_ANNOUNCEMENT_CHANNELS_BY_GUILD?.[String(message.guildId)];
  if (!Array.isArray(channels) || !channels.length) return false;
  return channels.map(String).includes(String(message.channelId));
}

function buildAdminAnnouncementPayload(message) {
  const guildName = message?.guild?.name || "the server";
  const channelName = message?.channel?.name ? `#${message.channel.name}` : "a channel";
  const link = message?.url || `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;
  const header = `📣 Admin Announcement (forwarded from **${guildName}** ${channelName})\n${link}`;
  const body = message?.content?.trim();
  const content = body ? `${header}\n\n${body}` : header;
  const payload = { content };
  if (message?.embeds?.length) payload.embeds = message.embeds;
  if (message?.attachments?.size) payload.files = Array.from(message.attachments.values());
  return payload;
}

async function forwardAdminAnnouncement(message) {
  if (!message?.client) return;
  const subscribers = await listSubscribers(ADMIN_ANNOUNCEMENT_EVENT_ID);
  if (!subscribers.length) return;
  const startMs = Number.isFinite(message.createdTimestamp) ? message.createdTimestamp : Date.now();
  for (const userId of subscribers) {
    try {
      const already = await wasNotified({
        eventId: ADMIN_ANNOUNCEMENT_EVENT_ID,
        startMs,
        targetType: "user",
        targetId: userId,
      });
      if (already) continue;
      const user = await message.client.users.fetch(userId);
      if (!user) continue;
      const res = await sendDm({
        user,
        payload: buildAdminAnnouncementPayload(message),
        feature: "events.announcements",
      });
      await recordNotification({
        eventId: ADMIN_ANNOUNCEMENT_EVENT_ID,
        startMs,
        targetType: "user",
        targetId: userId,
      });
      void metrics.increment("events.announcements.forward", { status: res.ok ? "ok" : "error" });
      if (!res.ok && res.code !== 50007) {
        logger.warn("events.announcements.dm.failed", { userId, error: res.error });
      }
      await sleep(EVENT_NOTIFY_DELAY_MS);
    } catch (err) {
      void metrics.increment("events.announcements.forward", { status: "error" });
      logger.warn("events.announcements.dm.failed", { userId, error: logger.serializeError(err) });
    }
  }
}

async function notifySubscribers({ client, event, start, end }) {
  const subscribers = await listSubscribers(event.id);
  let promo = null;
  if (event.id === "weekly_promo") {
    const promoGuildId = getDefaultPromoGuildId(client);
    if (promoGuildId) promo = await getPromoForGuild(promoGuildId);
  }
  for (const userId of subscribers) {
    try {
      const already = await wasNotified({
        eventId: event.id,
        startMs: start.getTime(),
        targetType: "user",
        targetId: userId,
      });
      if (already) continue;

      const user = await client.users.fetch(userId);
      if (!user) continue;
      const res = await sendDm({
        user,
        payload: buildEventMessage(event, start, end, { promo }),
        feature: "events",
      });
      await recordNotification({
        eventId: event.id,
        startMs: start.getTime(),
        targetType: "user",
        targetId: userId,
      });
      if (!res.ok && res.code !== 50007) {
        logger.warn("events.dm.failed", { eventId: event.id, userId, error: res.error });
      }
      await sleep(EVENT_NOTIFY_DELAY_MS);
    } catch (err) {
      logger.warn("events.dm.failed", { eventId: event.id, userId, error: logger.serializeError(err) });
    }
  }
}

async function notifyChannels({ client, event, start, end }) {
  const channels = getAnnouncementChannels(client);
  if (!channels.length) return { attempted: 0, sent: 0, alreadyNotified: 0 };
  const promoByGuild = new Map();
  let sent = 0;
  let alreadyNotified = 0;

  for (const { guildId, channelId } of channels) {
    try {
      const already = await wasNotified({
        eventId: event.id,
        startMs: start.getTime(),
        targetType: "channel",
        targetId: channelId,
        channelId,
      });
      if (already) {
        alreadyNotified += 1;
        continue;
      }
      const channel = await client.channels.fetch(channelId);
      if (!channel || typeof channel.send !== "function") continue;
      let promo = null;
      if (event.id === "weekly_promo") {
        if (!promoByGuild.has(guildId)) {
          promoByGuild.set(guildId, await getPromoForGuild(guildId));
        }
        promo = promoByGuild.get(guildId);
      }
      const content = buildEventMessage(event, start, end, { promo });
      await channel.send(content);
      await recordNotification({
        eventId: event.id,
        startMs: start.getTime(),
        targetType: "channel",
        targetId: channelId,
        guildId,
        channelId,
      });
      sent += 1;
    } catch (err) {
      logger.warn("events.channel.failed", {
        eventId: event.id,
        guildId,
        channelId,
        error: logger.serializeError(err),
      });
    }
  }
  return { attempted: channels.length, sent, alreadyNotified };
}

async function announceEvent({
  client,
  event,
  start,
  end,
  source,
  requireChannelSuccessBeforeRecord = false,
  requireAllChannelsBeforeRecord = false,
}) {
  if (!requireChannelSuccessBeforeRecord && !requireAllChannelsBeforeRecord) {
    await recordOccurrence({ eventId: event.id, startMs: start.getTime(), endMs: end.getTime(), source });
    await notifySubscribers({ client, event, start, end });
    await notifyChannels({ client, event, start, end });
    return { ok: true, reason: "announced" };
  }

  // Only mark protected occurrences after their required channel delivery succeeds.
  const channelResult = await notifyChannels({ client, event, start, end });
  await notifySubscribers({ client, event, start, end });
  if (requireAllChannelsBeforeRecord &&
      channelResult.sent + channelResult.alreadyNotified < channelResult.attempted) {
    logger.warn("events.channel_send.incomplete", {
      eventId: event.id,
      startMs: start.getTime(),
      ...channelResult,
    });
    return { ok: false, reason: "incomplete_channel_delivery", channelResult };
  }
  if (requireChannelSuccessBeforeRecord && (channelResult?.sent || 0) < 1) {
    logger.warn("events.special_day.channel_send.none", {
      eventId: event.id,
      startMs: start.getTime(),
      attempted: Number(channelResult?.attempted || 0),
      sent: Number(channelResult?.sent || 0),
    });
    return { ok: false, reason: "no_channel_success", channelResult };
  }

  await recordOccurrence({ eventId: event.id, startMs: start.getTime(), endMs: end.getTime(), source });
  return { ok: true, reason: "announced", channelResult };
}

async function checkScheduledEvents(client, reason = "scheduled") {
  const now = new Date();
  for (const event of enabledRpgEvents()) {
    if (event.kind === "radio_tower") continue;
    const window = computeEventWindow(event, now);
    if (!window) continue;
    const { start, end } = window;
    if (now.getTime() < start.getTime() || now.getTime() >= end.getTime()) continue;
    if (event.id === "weekly_promo") {
      await attemptWeeklyPromoAnnouncement({ client, event, start, end, source: reason });
      continue;
    }
    const exists = await hasOccurrence(event.id, start.getTime());
    if (exists) continue;
    await announceEvent({ client, event, start, end, source: reason });
  }
  void metrics.incrementSchedulerRun("rpg_events", "ok");
}

async function checkRadioTowerEvent(client, reason = "scheduled") {
  const takeover = radioTowerEvent();
  if (!takeover) return;
  try {
    const hit = await detectRadioTower();
    if (!hit) {
      void metrics.incrementSchedulerRun("radio_tower_event", "ok");
      return;
    }
    const now = new Date();
    const start = startOfDayInZone(now, RPG_EVENT_TIMEZONE);
    const end = new Date(start.getTime() + 24 * 60 * 60_000);
    const event = {
      id: takeover.id,
      name: takeover.name,
      description: buildRadioTowerMessage(),
    };
    const exists = await hasOccurrence(event.id, start.getTime());
    if (!exists) {
      const res = await announceEvent({
        client,
        event,
        start,
        end,
        source: reason,
        requireChannelSuccessBeforeRecord: true,
      });
      if (!res?.ok) {
        logger.warn("events.radio_tower.announce.deferred", {
          reason: res?.reason || "unknown",
          startMs: start.getTime(),
          attempted: Number(res?.channelResult?.attempted || 0),
          sent: Number(res?.channelResult?.sent || 0),
        });
      }
    }
    void metrics.incrementSchedulerRun("radio_tower_event", "ok");
  } catch (err) {
    void metrics.incrementSchedulerRun("radio_tower_event", "error");
    logger.warn("radio_tower_event.failed", { error: logger.serializeError(err) });
  }
}

async function checkSpecialDays(client, reason = "scheduled") {
  const now = new Date();
  const { defaults, days } = await loadSpecialDays();
  let shouldRetrySoon = false;
  for (const day of days) {
    const window = computeSpecialDayWindow(day, defaults, now);
    if (!window) continue;
    const { start, end } = window;
    if (now.getTime() < start.getTime() || now.getTime() >= end.getTime()) continue;
    const eventId = `special_${day.id}`;
    const exists = await hasOccurrence(eventId, start.getTime());
    if (exists) {
      const deliveredToChannel = await hasChannelNotification(eventId, start.getTime());
      if (deliveredToChannel) continue;
      logger.warn("events.special_day.occurrence.incomplete", {
        eventId,
        startMs: start.getTime(),
      });
    }
    const event = {
      id: eventId,
      name: day.name,
      description: day.message,
    };
    const res = await announceEvent({
      client,
      event,
      start,
      end,
      source: reason,
      requireChannelSuccessBeforeRecord: true,
    });
    if (!res?.ok && res?.reason === "no_channel_success") {
      shouldRetrySoon = true;
    }
  }
  void metrics.incrementSchedulerRun("special_days", "ok");
  return shouldRetrySoon;
}

function computeNextEventTick(now = new Date()) {
  const starts = [];
  for (const event of enabledRpgEvents()) {
    if (event.kind === "radio_tower") continue;
    const next = computeNextStart(event, now);
    if (next) starts.push(next.getTime());
  }
  if (!starts.length) return new Date(now.getTime() + 24 * 60 * 60_000);
  const min = Math.min(...starts);
  return new Date(min);
}

function nextMidnightEt(now = new Date()) {
  const start = startOfDayInZone(now, RPG_EVENT_TIMEZONE);
  if (start.getTime() > now.getTime()) return start;
  return new Date(start.getTime() + 24 * 60 * 60_000);
}

async function computeNextSpecialDayTick(now = new Date()) {
  const { defaults, days } = await loadSpecialDays();
  const starts = [];
  for (const day of days) {
    const window = computeSpecialDayWindow(day, defaults, now);
    if (!window) continue;
    if (window.start.getTime() > now.getTime()) {
      starts.push(window.start.getTime());
    } else {
      // Next year occurrence.
      const future = new Date(now.getTime() + 370 * 24 * 60 * 60_000);
      const nextWindow = computeSpecialDayWindow(day, defaults, future);
      if (nextWindow) starts.push(nextWindow.start.getTime());
    }
  }
  if (!starts.length) return new Date(now.getTime() + 24 * 60 * 60_000);
  return new Date(Math.min(...starts));
}

function scheduleEventLoop(client) {
  const now = new Date();
  const next = computeNextEventTick(now);
  let delay = next.getTime() - now.getTime();
  if (!Number.isFinite(delay) || delay < 0) delay = 60_000;

  scheduleTimeout(async function tick() {
    await checkScheduledEvents(client, "scheduled");
    const n = computeNextEventTick(new Date());
    let nextDelay = n.getTime() - Date.now();
    if (!Number.isFinite(nextDelay) || nextDelay < 0) nextDelay = 60_000;
    scheduleTimeout(tick, nextDelay);
  }, delay);
}

export function registerEventSchedulers({ client } = {}) {
  registerScheduler("rpg_events", () => {
    void checkScheduledEvents(client, "startup");
    scheduleEventLoop(client);
  });

  if (radioTowerEvent()) {
    registerScheduler("radio_tower_event", () => {
      void checkRadioTowerEvent(client, "startup");
      const now = new Date();
      const next = nextMidnightEt(now);
      let delay = next.getTime() - now.getTime();
      if (!Number.isFinite(delay) || delay < 0) delay = 60_000;
      scheduleTimeout(function tick() {
        void checkRadioTowerEvent(client, "scheduled");
        const nextRun = nextMidnightEt(new Date());
        let nextDelay = nextRun.getTime() - Date.now();
        if (!Number.isFinite(nextDelay) || nextDelay < 0) nextDelay = 60_000;
        scheduleTimeout(tick, nextDelay);
      }, delay);
    });
  }

  registerScheduler("special_days", () => {
    void (async function tick(reason = "startup") {
      const retrySoon = await checkSpecialDays(client, reason);
      let nextDelay = SPECIAL_DAY_RETRY_MS;
      if (!retrySoon) {
        const nextRun = await computeNextSpecialDayTick(new Date());
        nextDelay = nextRun.getTime() - Date.now();
      }
      if (!Number.isFinite(nextDelay) || nextDelay < 0) nextDelay = 60_000;
      scheduleTimeout(() => {
        void tick("scheduled");
      }, nextDelay);
    })();
  });

  registerScheduler("event_subscriptions_snapshot", () => {
    void recordSubscriptionSnapshot();
    scheduleSubscriptionSnapshots();
  });
}

function buildEventsEmbed({ active, upcoming, now, includeAll }) {
  const embed = new EmbedBuilder().setTitle("TPPC Events");
  if (includeAll) {
    embed.setDescription("All possible events. Order is by next occurrence; dates show the next occurrence.");
  }

  const activeLines = active.length
    ? active.map((e) => formatActiveLine(e, now))
    : ["(none)"];
  const upcomingLines = upcoming.length
    ? upcoming.map((e) => formatUpcomingLine(e, now))
    : ["(none)"];

  embed.addFields(
    { name: "Active", value: activeLines.join("\n"), inline: false },
    { name: "Upcoming", value: upcomingLines.join("\n"), inline: false }
  );
  embed.setFooter({ text: "* - recurring event" });
  return embed;
}

function isRecurringEvent(event) {
  const recurringKinds = new Set([
    "weekly",
    "monthly_first",
    "seasonal_marker",
    "radio_tower",
  ]);
  return recurringKinds.has(event.kind);
}

function formatActiveLine(event, now) {
  const recurring = isRecurringEvent(event);
  const name = recurring ? `${event.name} *` : event.name;
  return `• **${name}** — ends <t:${Math.floor(event.end.getTime() / 1000)}:R> \`(${event.id})\``;
}

function formatUpcomingLine(event, now) {
  if (event.noDate) {
    return `• **${event.name}** — timing varies (eventid: \`${event.id}\`)`;
  }
  const baseDate = now instanceof Date ? now : new Date();
  const longDate = event.start.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: RPG_EVENT_TIMEZONE,
  });
  const shortDate = event.start.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: RPG_EVENT_TIMEZONE,
  });
  const label = event.start.getFullYear() === baseDate.getFullYear() ? shortDate : longDate;
  const recurring = isRecurringEvent(event);
  const name = recurring ? `${event.name} *` : event.name;
  return `• **${name}** — starts <t:${Math.floor(event.start.getTime() / 1000)}:R> (${label}) (eventid: \`${event.id}\`)`;
}

function listAllEventIds({ includePaused = false } = {}) {
  const events = includePaused ? RPG_EVENTS : enabledRpgEvents();
  return [...events.map((e) => e.id), ADMIN_ANNOUNCEMENT_EVENT_ID];
}

async function resolveEventsForList(now = new Date(), { includeAll = false } = {}) {
  const active = [];
  const upcoming = [];
  const limit = new Date(now.getTime());
  limit.setMonth(limit.getMonth() + 2);

  const events = enabledRpgEvents();
  for (const event of events) {
    if (event.kind === "radio_tower") continue;
    const window = computeEventWindow(event, now);
    if (!window) continue;
    if (now >= window.start && now < window.end) {
      active.push({ ...event, start: window.start, end: window.end });
    }
  }

  const takeover = radioTowerEvent();
  const rocket = takeover && await getLatestOccurrence(takeover.id);
  if (rocket && now >= rocket.start && now < rocket.end) {
    active.push({ id: takeover.id, name: takeover.name, start: rocket.start, end: rocket.end });
  }

  if (includeAll) {
    for (const event of events) {
      if (event.kind === "radio_tower") {
        upcoming.push({
          id: event.id,
          name: `${event.name} (random) *`,
          start: now,
          kind: event.kind,
          noDate: true,
        });
        continue;
      }
      const next = computeNextStart(event, now);
      upcoming.push({
        ...event,
        start: next || now,
      });
    }
    const activeIds = new Set(active.map((event) => event.id));
    const unique = [];
    const seen = new Set();
    for (const entry of upcoming) {
      if (seen.has(entry.id) || activeIds.has(entry.id)) continue;
      seen.add(entry.id);
      unique.push(entry);
    }
    upcoming.length = 0;
    upcoming.push(...unique);
    upcoming.sort((a, b) => {
      const aKey = a.noDate ? Number.POSITIVE_INFINITY : a.start.getTime();
      const bKey = b.noDate ? Number.POSITIVE_INFINITY : b.start.getTime();
      if (aKey !== bKey) return aKey - bKey;
      return a.name.localeCompare(b.name);
    });
  } else {
    for (const event of events) {
      if (event.kind === "radio_tower") continue;
      const next = computeNextStart(event, now);
      if (next && next.getTime() <= limit.getTime()) {
        upcoming.push({ ...event, start: next });
      }
    }
    if (takeover) {
      upcoming.push({
        id: takeover.id,
        name: `${takeover.name} (random) *`,
        start: now,
        kind: "radio_tower",
        noDate: true,
      });
    }
    upcoming.sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  return { active, upcoming };
}

function parseEventIds(raw) {
  const tokens = String(raw || "")
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(tokens));
}

export function registerEvents(register) {
  register(
    "!events",
    async ({ message }) => {
      const tokens = String(message.content || "").trim().split(/\s+/).slice(1);
      if (tokens.some((t) => t.toLowerCase() === "help")) {
        await message.reply(
          [
            "**!events help**",
            "• `!events` — list events in the next 2 months",
            "• `!events all` — list all possible events",
            "• `/subscriptions subscribe event_ids:<id[,id]>` — subscribe to event IDs",
            "• `/subscriptions subscribe event_ids:discord_announcements` — forwarded admin announcements",
            "• `/subscriptions list` — list your subscriptions",
            "• `/subscriptions unsubscribe event_ids:<id[,id]>` — remove subscriptions",
            "• `/subscriptions unsub_all` — remove all subscriptions",
            "Note: to receive subscription notifications, please ensure the bot can DM you.",
          ].join("\n")
        );
        return;
      }
      const includeAll = tokens.some((t) => t.toLowerCase() === "all");
      const now = new Date();
      const { active, upcoming } = await resolveEventsForList(now, { includeAll });
      const embed = buildEventsEmbed({ active, upcoming, now, includeAll });
      void metrics.increment("events.list", { status: "ok", type: "bang" });
      await message.reply({ embeds: [embed] });
    },
    "!events — view current and upcoming events on the RPG. Type `!events help` for more."
  );

  register.slash(
    {
      name: "events",
      description: "Show active and upcoming TPPC events",
      options: [
        {
          type: 1,
          name: "list",
          description: "Show events in the next 2 months",
        },
        {
          type: 1,
          name: "all",
          description: "Show all upcoming events",
        },
      ],
    },
    async ({ interaction }) => {
      let includeAll = false;
      if (interaction.options?.getSubcommand) {
        includeAll = interaction.options.getSubcommand() === "all";
      }
      const now = new Date();
      const { active, upcoming } = await resolveEventsForList(now, { includeAll });
      const embed = buildEventsEmbed({ active, upcoming, now, includeAll });
      void metrics.increment("events.list", { status: "ok", type: "slash" });
      await interaction.reply({ embeds: [embed] });
    }
  );

  register.listener(async ({ message }) => {
    if (!message) return;
    if (!isAdminAnnouncementChannel(message)) return;
    await forwardAdminAnnouncement(message);
  });

  register.slash(
    {
      name: "subscriptions",
      description: "Manage RPG event subscriptions (DMs required)",
      options: [
        {
          type: 1,
          name: "subscribe",
          description: "Subscribe to one or more event IDs",
          options: [
            {
              type: 3,
              name: "event_ids",
              description: "Comma-separated event IDs or 'all'",
              required: true,
            },
          ],
        },
        {
          type: 1,
          name: "unsubscribe",
          description: "Unsubscribe from one or more event IDs",
          options: [
            {
              type: 3,
              name: "event_ids",
              description: "Comma-separated event IDs",
              required: true,
            },
          ],
        },
        {
          type: 1,
          name: "unsub_all",
          description: "Unsubscribe from all events",
        },
        {
          type: 1,
          name: "list",
          description: "List your subscriptions",
        },
      ],
    },
    async ({ interaction }) => {
      const sub = interaction.options?.getSubcommand?.() || "";
      const userId = interaction.user?.id;
      if (!userId) return;

      if (sub === "list") {
        const ids = await listSubscriptions(userId);
        void metrics.increment("events.subscriptions.list", { status: "ok" });
        const content = ids.length
          ? `You are subscribed to:\n${ids.map((id) => describeEventId(id)).join("\n")}`
          : "You have no event subscriptions.";
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        return;
      }

      if (sub === "unsub_all") {
        const existing = await listSubscriptions(userId);
        if (!existing.length) {
          await interaction.reply({
            content: "You have no active subscriptions.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        await clearSubscriptions(userId);
        void metrics.increment("events.subscriptions.clear", { status: "ok" });
        await interaction.reply({ content: "✅ Unsubscribed from all events.", flags: MessageFlags.Ephemeral });
        return;
      }

      const raw = interaction.options?.getString?.("event_ids") || "";
      const ids = parseEventIds(raw);
      if (!ids.length) {
        await interaction.reply({ content: "Please provide one or more event IDs.", flags: MessageFlags.Ephemeral });
        return;
      }

      // Keep existing choices while a detector is paused, including the option to opt out.
      const all = listAllEventIds({ includePaused: sub === "unsubscribe" });
      if (sub === "subscribe" && !ids.includes("all")) {
        const paused = RPG_EVENTS.find((event) => event.enabled === false && ids.includes(event.id));
        if (paused) {
          await interaction.reply({ content: `${paused.name} alerts are currently paused.`, flags: MessageFlags.Ephemeral });
          return;
        }
      }
      const targetIds = ids.includes("all") ? all : ids;
      const unknown = targetIds.filter((id) => !all.includes(id));
      if (unknown.length) {
        await interaction.reply({
          content: `Unknown event IDs: ${unknown.map((id) => `\`${id}\``).join(", ")}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (targetIds.length > EVENT_SUB_LIMIT) {
        await interaction.reply({ content: "Too many event IDs provided.", flags: MessageFlags.Ephemeral });
        return;
      }

      if (sub === "subscribe") {
        const existing = new Set(await listSubscriptions(userId));
        const added = [];
        for (const id of targetIds) {
          if (existing.has(id)) continue;
          await addSubscription(userId, id);
          added.push(id);
        }
        void metrics.increment("events.subscriptions.subscribe", {
          status: added.length ? "ok" : "noop",
        });
        await interaction.reply({
          content: added.length
            ? `✅ Subscribed to ${added.length} event(s).`
            : "You are already subscribed to those event(s).",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "unsubscribe") {
        const existing = new Set(await listSubscriptions(userId));
        if (!existing.size) {
          await interaction.reply({
            content: "You have no active subscriptions.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        let removed = 0;
        for (const id of targetIds) {
          if (!existing.has(id)) continue;
          await removeSubscription(userId, id);
          removed += 1;
        }
        void metrics.increment("events.subscriptions.unsubscribe", {
          status: removed ? "ok" : "noop",
        });
        await interaction.reply({
          content: removed
            ? `✅ Unsubscribed from ${removed} event(s).`
            : "You are not subscribed to those event(s).",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.reply({ content: "Unknown subcommand.", flags: MessageFlags.Ephemeral });
    }
  );
}

export const __testables = {
  parseEventIds,
  formatDuration,
  buildEventMessage,
  resolveEventsForList,
  isAdminAnnouncementChannel,
  buildAdminAnnouncementPayload,
  forwardAdminAnnouncement,
  attemptWeeklyPromoAnnouncement,
  resetWeeklyPromoAnnouncements() {
    for (const state of weeklyPromoAnnouncements.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    weeklyPromoAnnouncements.clear();
  },
  checkScheduledEvents,
  notifyChannels,
  announceEvent,
  checkRadioTowerEvent,
  checkSpecialDays,
  computeNextSpecialDayTick,
};
