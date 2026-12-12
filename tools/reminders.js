// tools/reminders.js
//
// /notifyme and /remindme (slash only).

import { escapeMarkdown, MessageFlags } from "discord.js";
import { DateTime } from "luxon";
import { getDb } from "../db.js";
import { isAdminOrPrivileged } from "../auth.js";
import { includesWholePhrase, normalizeForMatch } from "../contests/helpers.js";
import { metrics } from "../shared/metrics.js";
import { sendDm } from "../shared/dm.js";
import { buildInfoReplies } from "../shared/info_embed.js";
import { startTimeout, clearTimer } from "../shared/timer_utils.js";

const MAX_NOTIFY_PER_USER = 10;
const MAX_NOTIFY_IGNORED_USERS = 25;
const MAX_REMIND_PER_USER = 10;
const MIN_REPEAT_MS = 60_000;
const MAX_DURATION_SECONDS = 365 * 24 * 60 * 60;
const MAX_TIMEOUT_MS = 2_000_000_000; // ~23 days (setTimeout limit safety)
const DEFAULT_REMINDME_TZ = "America/New_York";
const NOTIFY_SNIPPET_MAX_CHARS = 200;
const NOTIFY_SNIPPET_MAX_LINES = 3;
const NOTIFY_ANY_MESSAGE_LABEL = "(any message)";

const TZ_ALIASES = new Map([
  ["UTC", "UTC"],
  ["GMT", "UTC"],
  ["ET", "America/New_York"],
  ["EST", "America/New_York"],
  ["EDT", "America/New_York"],
]);
const DATE_KEYWORDS = new Map([
  ["today", "today"],
  ["tdy", "today"],
  ["tomorrow", "tomorrow"],
  ["tomorow", "tomorrow"],
  ["tmr", "tomorrow"],
  ["tmoz", "tomorrow"],
  ["tomo", "tomorrow"],
]);

const notifyByGuild = new Map(); // guildId -> { loaded, items: [{ id, userId, phrase, key, targetUserId, ignoredUserIds }] }
const remindersById = new Map(); // reminderId -> { reminder, timeout }
let booted = false;

function mention(id) {
  return `<@${id}>`;
}

function norm(s) {
  return String(s ?? "").trim();
}

function phraseKey(phrase) {
  return normalizeForMatch(phrase);
}

function notifyPhraseLabel(phrase) {
  const text = norm(phrase);
  return text || NOTIFY_ANY_MESSAGE_LABEL;
}

function isAnyMessagePhraseInput(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return false;
  return value === "any" || value === "any message" || value === NOTIFY_ANY_MESSAGE_LABEL;
}

function normalizeUserIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean))]
    .filter((id) => /^\d{5,}$/.test(id))
    .sort((a, b) => a.localeCompare(b));
}

function parseUserIdsFromInput(raw) {
  const text = String(raw || "");
  const ids = new Set();
  for (const m of text.matchAll(/<@!?(\d{5,})>/g)) {
    ids.add(String(m[1]));
  }

  const cleaned = text.replace(/<@!?(\d{5,})>/g, " ").replace(/[,\n\r\t]/g, " ");
  for (const token of cleaned.split(" ").map((x) => x.trim()).filter(Boolean)) {
    if (/^\d{5,}$/.test(token)) ids.add(token);
  }

  return normalizeUserIds([...ids]);
}

function parseIgnoredUserIds(raw) {
  if (!raw) return [];
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return normalizeUserIds(parsed);
  } catch {
    return parseUserIdsFromInput(text);
  }
}

function serializeIgnoredUserIds(ids) {
  const normalized = normalizeUserIds(ids);
  return normalized.length ? JSON.stringify(normalized) : null;
}

function formatLink({ guildId, channelId, messageId }) {
  if (!guildId || !channelId || !messageId) return "";
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function parseDurationExtended(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);

  const m = s.match(
    /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|mo|mon|month|months|y|yr|yrs|year|years)$/
  );
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v <= 0) return null;
  const u = m[2];
  if (u.startsWith("s")) return v;
  if (u.startsWith("m") && u !== "mo" && u !== "mon" && !u.startsWith("month")) return v * 60;
  if (u.startsWith("h")) return v * 3600;
  if (u.startsWith("d")) return v * 86400;
  if (u.startsWith("w")) return v * 7 * 86400;
  if (u === "mo" || u === "mon" || u.startsWith("month")) return v * 30 * 86400;
  if (u.startsWith("y")) return v * 365 * 86400;
  return null;
}

function parseRepeat(raw, zone) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return { repeatIntervalMs: null, repeatTimezone: null };
  const interval = { hourly: "1h", daily: "1d", weekly: "1w" }[value] || value;
  const repeatIntervalMs = parseDurationExtended(interval) * 1000;
  if (!Number.isSafeInteger(repeatIntervalMs) || repeatIntervalMs < MIN_REPEAT_MS ||
      repeatIntervalMs > MAX_DURATION_SECONDS * 1000) return null;
  // Whole days/weeks follow the local clock across daylight-saving changes.
  const calendarDays = /^\d+\s*(d|day|days|w|week|weeks)$/.test(interval);
  return { repeatIntervalMs, repeatTimezone: calendarDays ? zone : null };
}

function repeatLabel(reminder) {
  const ms = reminder.repeatIntervalMs;
  if (!ms) return "";
  const units = [[604800000, "week"], [86400000, "day"], [3600000, "hour"], [60000, "minute"], [1000, "second"]];
  const [size, unit] = units.find(([size]) => ms % size === 0) || units.at(-1);
  const count = ms / size;
  const zone = reminder.repeatTimezone ? ` (${reminder.repeatTimezone})` : "";
  return `every ${count} ${unit}${count === 1 ? "" : "s"}${zone}`;
}

function nextReminderTime(reminder, nowMs = Date.now()) {
  const intervalMs = reminder.repeatIntervalMs;
  if (!intervalMs) return null;
  if (reminder.repeatTimezone) {
    const days = intervalMs / 86400000;
    const due = DateTime.fromMillis(reminder.remindAtMs, { zone: reminder.repeatTimezone });
    const anchor = DateTime.fromMillis(reminder.repeatAnchorMs ?? reminder.remindAtMs, { zone: reminder.repeatTimezone });
    const clock = { hour: anchor.hour, minute: anchor.minute, second: anchor.second, millisecond: anchor.millisecond };
    const elapsedDays = DateTime.fromMillis(nowMs, { zone: reminder.repeatTimezone })
      .startOf("day").diff(due.startOf("day"), "days").days;
    let next = due.plus({ days: Math.max(1, Math.floor(elapsedDays / days)) * days }).set(clock);
    if (next.toMillis() <= nowMs) next = next.plus({ days }).set(clock);
    return next.toMillis();
  }
  const steps = Math.max(1, Math.floor((nowMs - reminder.remindAtMs) / intervalMs) + 1);
  return reminder.remindAtMs + steps * intervalMs;
}

function formatQuoteBlock(text) {
  const lines = String(text || "").split("\n");
  return lines.map((line) => `> ${line}`).join("\n");
}

function buildNotifySnippet(content) {
  const raw = String(content || "").trim();
  if (!raw) return "";

  const lines = raw.split("\r").join("").split("\n");
  let truncated = false;
  if (lines.length > NOTIFY_SNIPPET_MAX_LINES) {
    lines.length = NOTIFY_SNIPPET_MAX_LINES;
    truncated = true;
  }

  let snippet = lines.join("\n");
  if (snippet.length > NOTIFY_SNIPPET_MAX_CHARS) {
    snippet = snippet.slice(0, NOTIFY_SNIPPET_MAX_CHARS);
    truncated = true;
  }

  if (truncated) {
    snippet = snippet.trimEnd() + "...";
  }

  return snippet;
}

function splitWhitespace(text) {
  const tokens = [];
  let current = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isDigits(text) {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch < "0" || ch > "9") return false;
  }
  return true;
}

function isOffsetToken(token) {
  if (!token || token.length < 3) return false;
  const sign = token[0];
  if (sign !== "+" && sign !== "-") return false;
  const rest = token.slice(1);
  const parts = rest.split(":");
  if (parts.length !== 2) return false;
  const [hh, mm] = parts;
  if (!isDigits(hh) || !isDigits(mm)) return false;
  const h = Number(hh);
  const m = Number(mm);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function normalizeTimezoneToken(token) {
  if (!token) return null;
  const upper = token.toUpperCase();
  if (TZ_ALIASES.has(upper)) return TZ_ALIASES.get(upper);
  if (isOffsetToken(token)) return token;
  return null;
}

function extractDateKeyword(tokens) {
  let keyword = null;
  const remaining = [];
  for (const token of tokens) {
    const mapped = DATE_KEYWORDS.get(String(token).toLowerCase());
    if (mapped && !keyword) {
      keyword = mapped;
      continue;
    }
    remaining.push(token);
  }
  return { keyword, tokens: remaining };
}

function parseTimeOnly(text, zone) {
  const formats = ["h:mm a", "h a", "h:mma", "ha", "H:mm", "HH:mm"];
  for (const fmt of formats) {
    const dt = DateTime.fromFormat(text, fmt, { zone });
    if (dt.isValid) {
      return { hour: dt.hour, minute: dt.minute };
    }
  }
  return null;
}

function parseAbsoluteDateTime(raw, { defaultZone = DEFAULT_REMINDME_TZ } = {}) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { ok: false, error: "Please provide a date and time." };

  const tokens = splitWhitespace(trimmed);
  if (!tokens.length) return { ok: false, error: "Please provide a date and time." };

  let zone = defaultZone;
  const last = tokens[tokens.length - 1];
  const tz = normalizeTimezoneToken(last);
  const explicitZone = Boolean(tz);
  if (tz) {
    zone = tz;
    tokens.pop();
  }

  const { keyword, tokens: remaining } = extractDateKeyword(tokens);
  const dateText = remaining.join(" ").trim();
  if (!dateText) {
    return { ok: false, error: "Please provide a time (e.g. `7:30 PM today`)." };
  }

  const normalized = dateText;
  const formats = [
    "yyyy-MM-dd HH:mm",
    "yyyy-MM-dd H:mm",
    "yyyy-MM-dd h:mm a",
    "MM/dd/yyyy HH:mm",
    "M/d/yyyy HH:mm",
    "MM/dd/yyyy h:mm a",
    "M/d/yyyy h:mm a",
    "LLL d yyyy h:mm a",
    "LLL d yyyy HH:mm",
    "yyyy-MM-dd'T'HH:mm",
    "yyyy-MM-dd'T'H:mm",
  ];

  for (const fmt of formats) {
    const dt = DateTime.fromFormat(normalized, fmt, { zone });
    if (dt.isValid) return { ok: true, dt, zone, explicitZone };
  }

  const iso = DateTime.fromISO(normalized, { zone });
  if (iso.isValid) return { ok: true, dt: iso, zone, explicitZone };

  const parsedTime = parseTimeOnly(normalized, zone);
  if (parsedTime) {
    const now = DateTime.now().setZone(zone);
    let base = now;
    if (keyword === "tomorrow") {
      base = now.plus({ days: 1 });
    }
    const dt = base
      .set({
        hour: parsedTime.hour,
        minute: parsedTime.minute,
        second: 0,
        millisecond: 0,
      })
      .setZone(zone);
    if (!keyword && dt <= now) {
      return { ok: true, dt: dt.plus({ days: 1 }), zone, explicitZone };
    }
    return { ok: true, dt, zone, explicitZone };
  }

  return {
    ok: false,
    error:
      "Please provide a valid date/time. Examples: `2026-01-18 19:30`, `01/18/2026 7:30 PM`, `Jan 18 2026 7:30 PM`, or `7am tomorrow` (optional tz like `UTC` or `-05:00`).",
  };
}

async function ensureDmAvailable(user, feature) {
  const res = await sendDm({
    user,
    payload: "✅ I can DM you for reminders/notifications.",
    feature: feature || "reminders",
  });
  if (res.ok) return true;
  if (res.code === 50007) return false;
  throw res.error;
}

function getNotifyState(guildId) {
  const gid = String(guildId || "");
  if (!notifyByGuild.has(gid)) {
    notifyByGuild.set(gid, { loaded: false, items: [] });
  }
  return notifyByGuild.get(gid);
}

async function loadNotifyGuild(guildId) {
  const state = getNotifyState(guildId);
  if (state.loaded) return state;
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT id, user_id, phrase, target_user_id, ignore_user_ids FROM notify_me WHERE guild_id = ?`,
    [String(guildId)]
  );
  state.items = (rows || []).map((row) => ({
    id: Number(row.id),
    userId: String(row.user_id),
    phrase: String(row.phrase || ""),
    targetUserId: row.target_user_id ? String(row.target_user_id) : null,
    ignoredUserIds: parseIgnoredUserIds(row.ignore_user_ids),
    key: phraseKey(row.phrase),
  }));
  state.loaded = true;
  return state;
}

async function addNotifyEntry({ guildId, userId, phrase, targetUserId, ignoredUserIds = [] }) {
  const db = getDb();
  const [result] = await db.execute(
    `INSERT INTO notify_me (guild_id, user_id, phrase, target_user_id, ignore_user_ids) VALUES (?, ?, ?, ?, ?)`,
    [
      String(guildId),
      String(userId),
      String(phrase),
      targetUserId ? String(targetUserId) : null,
      serializeIgnoredUserIds(ignoredUserIds),
    ]
  );
  const id = Number(result?.insertId);
  return Number.isFinite(id) ? id : null;
}

async function updateNotifyEntryIgnoredUsers({ id, userId, ignoredUserIds }) {
  const db = getDb();
  await db.execute(`UPDATE notify_me SET ignore_user_ids = ? WHERE id = ? AND user_id = ?`, [
    serializeIgnoredUserIds(ignoredUserIds),
    Number(id),
    String(userId),
  ]);
}

async function deleteNotifyEntry({ id, userId }) {
  const db = getDb();
  await db.execute(`DELETE FROM notify_me WHERE id = ? AND user_id = ?`, [
    Number(id),
    String(userId),
  ]);
}

async function clearNotifyEntries({ guildId, userId }) {
  const db = getDb();
  await db.execute(`DELETE FROM notify_me WHERE guild_id = ? AND user_id = ?`, [
    String(guildId),
    String(userId),
  ]);
}

async function listNotifyEntries({ guildId, userId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT id, phrase, target_user_id, ignore_user_ids, created_at FROM notify_me WHERE guild_id = ? AND user_id = ? ORDER BY id ASC`,
    [String(guildId), String(userId)]
  );
  return (rows || []).map((row) => ({
    id: Number(row.id),
    phrase: String(row.phrase || ""),
    targetUserId: row.target_user_id ? String(row.target_user_id) : null,
    ignoredUserIds: parseIgnoredUserIds(row.ignore_user_ids),
    createdAt: row.created_at ? new Date(row.created_at).getTime() : null,
  }));
}

async function countNotifyEntries({ userId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS total FROM notify_me WHERE user_id = ?`,
    [String(userId)]
  );
  return Number(rows?.[0]?.total || 0);
}

async function listReminders({ userId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT id, phrase, message_id, channel_id, guild_id, remind_at_ms, repeat_interval_ms, repeat_timezone, repeat_anchor_ms
     FROM reminders
     WHERE user_id = ?
     ORDER BY remind_at_ms ASC`,
    [String(userId)]
  );
  return (rows || []).map((row) => ({
    id: Number(row.id),
    phrase: row.phrase ? String(row.phrase) : "",
    messageId: row.message_id ? String(row.message_id) : "",
    channelId: row.channel_id ? String(row.channel_id) : "",
    guildId: row.guild_id ? String(row.guild_id) : "",
    remindAtMs: Number(row.remind_at_ms),
    repeatIntervalMs: Number(row.repeat_interval_ms) || null,
    repeatTimezone: row.repeat_timezone || null,
    repeatAnchorMs: Number(row.repeat_anchor_ms) || null,
  }));
}

async function addReminder({
  userId,
  guildId,
  channelId,
  messageId,
  phrase,
  remindAtMs,
  repeatIntervalMs,
  repeatTimezone,
  repeatAnchorMs,
}) {
  const db = getDb();
  const [result] = await db.execute(
    `INSERT INTO reminders (user_id, guild_id, channel_id, message_id, phrase, remind_at_ms, repeat_interval_ms, repeat_timezone, repeat_anchor_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      String(userId),
      guildId ? String(guildId) : null,
      channelId ? String(channelId) : null,
      messageId ? String(messageId) : null,
      phrase ? String(phrase) : null,
      Number(remindAtMs),
      repeatIntervalMs || null,
      repeatTimezone || null,
      repeatAnchorMs || null,
    ]
  );
  const id = Number(result?.insertId);
  return Number.isFinite(id) ? id : null;
}

async function deleteReminder({ id, userId }) {
  const db = getDb();
  await db.execute(`DELETE FROM reminders WHERE id = ? AND user_id = ?`, [
    Number(id),
    String(userId),
  ]);
}

async function clearReminders({ userId }) {
  const db = getDb();
  await db.execute(`DELETE FROM reminders WHERE user_id = ?`, [String(userId)]);
  for (const [id, entry] of remindersById) {
    if (entry.reminder.userId === userId) clearReminderTimeout(id);
  }
}

async function loadAllReminders() {
  const db = getDb();
  const [rows] = await db.execute(
    `SELECT id, user_id, guild_id, channel_id, message_id, phrase, remind_at_ms, repeat_interval_ms, repeat_timezone, repeat_anchor_ms
     , created_at
     FROM reminders`
  );
  for (const row of rows || []) {
    const reminder = {
      id: Number(row.id),
      userId: String(row.user_id),
      guildId: row.guild_id ? String(row.guild_id) : "",
      channelId: row.channel_id ? String(row.channel_id) : "",
      messageId: row.message_id ? String(row.message_id) : "",
      phrase: row.phrase ? String(row.phrase) : "",
      remindAtMs: Number(row.remind_at_ms),
      repeatIntervalMs: Number(row.repeat_interval_ms) || null,
      repeatTimezone: row.repeat_timezone || null,
      repeatAnchorMs: Number(row.repeat_anchor_ms) || null,
      createdAtMs: row.created_at ? new Date(row.created_at).getTime() : null,
    };
    scheduleReminder(reminder);
  }
}

async function boot(client) {
  if (client) boot.client = client;
  if (booted) return;
  booted = true;
  try {
    await loadAllReminders();
  } catch (err) {
    console.error("[reminders] failed to load reminders:", err);
  }
}

function clearReminderTimeout(id) {
  const entry = remindersById.get(id);
  if (entry?.timeout) clearTimer(entry.timeout, `reminder:${id}`);
  remindersById.delete(id);
}

function scheduleReminder(reminder) {
  if (!reminder || !Number.isFinite(reminder.remindAtMs)) return;
  clearReminderTimeout(reminder.id);
  const entry = { reminder, timeout: null, firing: false };
  remindersById.set(reminder.id, entry);

  const delay = reminder.remindAtMs - Date.now();
  if (delay <= 0) {
    void fireReminder(reminder);
    return;
  }

  const wait = Math.min(delay, MAX_TIMEOUT_MS);
  entry.timeout = startTimeout({
    label: `reminder:${reminder.id}`,
    ms: wait,
    fn: () => {
      if (remindersById.get(reminder.id) !== entry) return;
      const remaining = reminder.remindAtMs - Date.now();
      if (remaining > 0) {
        scheduleReminder(reminder);
        return;
      }
      void fireReminder(reminder);
    },
  });
}

function formatSetTimestamp(fromMs) {
  if (!Number.isFinite(fromMs)) return "";
  return `<t:${Math.floor(fromMs / 1000)}:f>`;
}

async function fireReminder(reminder) {
  const entry = remindersById.get(reminder.id);
  if (!entry || entry.firing) return;
  entry.firing = true;
  clearTimer(entry.timeout, `reminder:${reminder.id}`);
  entry.timeout = null;

  try {
    const client = boot.client;
    if (!client) return;
    const user = await client.users.fetch(reminder.userId);
    if (!user || remindersById.get(reminder.id) !== entry) return;
    const link = formatLink({
      guildId: reminder.guildId,
      channelId: reminder.channelId,
      messageId: reminder.messageId,
    });
    const setAt = formatSetTimestamp(reminder.createdAtMs);
    const repeat = repeatLabel(reminder);
    const suffix = `${setAt ? ` (set ${setAt})` : ""}${repeat ? ` — repeats ${repeat}; cancel with /remindme unset or /remindme clear.` : ""}`;
    let res = { ok: true };
    if (reminder.messageId && link) {
      res = await sendDm({
        user,
        payload: `⏰ **Reminder**: ${link}${suffix}`,
        feature: "remindme",
      });
    } else if (reminder.phrase) {
      res = await sendDm({
        user,
        payload: `⏰ **Reminder**: ${reminder.phrase}${suffix}`,
        feature: "remindme",
      });
    }
    void metrics.increment("remindme.trigger", { status: res.ok ? "ok" : "error" });
    if (!res.ok && res.code !== 50007) {
      console.warn("[reminders] failed to deliver reminder:", res.error);
    }
  } catch (err) {
    void metrics.increment("remindme.trigger", { status: "error" });
    console.warn("[reminders] failed to deliver reminder:", err);
  } finally {
    if (remindersById.get(reminder.id) !== entry) return;
    const nextMs = nextReminderTime(reminder);
    if (nextMs) {
      try {
        const [result] = await getDb().execute(
          `UPDATE reminders SET remind_at_ms = ? WHERE id = ? AND user_id = ?`,
          [nextMs, reminder.id, reminder.userId]
        );
        if (result?.affectedRows === 0) {
          clearReminderTimeout(reminder.id);
          return;
        }
      } catch (err) {
        console.warn("[reminders] failed to save next reminder time:", err);
      }
      if (remindersById.get(reminder.id) === entry) {
        scheduleReminder({ ...reminder, remindAtMs: nextMs });
      }
      return;
    }
    try {
      await deleteReminder({ id: reminder.id, userId: reminder.userId });
    } catch (err) {
      console.warn("[reminders] failed to delete reminder:", err);
    }
    if (remindersById.get(reminder.id) === entry) clearReminderTimeout(reminder.id);
  }
}

function buildNotifyChoices(items, focused) {
  const q = String(focused || "").toLowerCase();
  const indexed = (items || []).map((item, idx) => ({
    item,
    index: idx + 1,
  }));
  const filtered = indexed.filter(({ item }) => {
    const label = notifyPhraseLabel(item.phrase);
    return !q || label.toLowerCase().includes(q);
  });
  return filtered.slice(0, 25).map(({ item, index }) => {
    const phrase = notifyPhraseLabel(item.phrase);
    const label = phrase.length > 84 ? `${phrase.slice(0, 81)}…` : phrase;
    return {
      name: `${index}. ${label}`,
      value: String(index),
    };
  });
}

function buildReminderChoices(items, focused) {
  const q = String(focused || "").toLowerCase();
  const indexed = (items || []).map((item, idx) => ({
    item,
    index: idx + 1,
  }));
  const filtered = indexed.filter(({ item }) => {
    const label = item.phrase || (item.messageId ? `Message ${item.messageId}` : "");
    return !q || label.toLowerCase().includes(q);
  });
  return filtered.slice(0, 25).map(({ item, index }) => {
    const label = (item.phrase || `Message ${item.messageId}`).slice(0, 84);
    return {
      name: `${index}. ${label}`,
      value: String(index),
    };
  });
}

function renderNotifyList(items) {
  const entries = items.map((x, idx) => {
    const details = [];
    if (x.targetUserId) details.push(`From ${mention(x.targetUserId)}`);
    if (x.ignoredUserIds?.length) {
      details.push(`Ignore ${x.ignoredUserIds.map((id) => mention(id)).join(", ")}`);
    }
    return `**${idx + 1}.** ${escapeMarkdown(notifyPhraseLabel(x.phrase))}${details.length ? `\n${details.join("\n")}` : ""}`;
  });
  return buildInfoReplies({
    title: "🔔 Your notifications",
    description: items.length ? `${items.length} active in this server.` : "You have no active notifications in this server. Add one with `/notifyme set`.",
    entries,
    footer: items.length ? "Remove an entry with /notifyme unset using its number above." : undefined,
  });
}

function renderRemindList(items) {
  const entries = items.map((x, idx) => {
    const label = x.phrase || `Message ${x.messageId}`;
    const unix = Math.floor(x.remindAtMs / 1000);
    const when = x.remindAtMs ? `<t:${unix}:f> (<t:${unix}:R>)` : "";
    const repeat = repeatLabel(x);
    const details = [when, repeat ? `Repeats ${escapeMarkdown(repeat)}` : ""];
    if (x.channelId) {
      const source = x.guildId && x.messageId
        ? `[View message](https://discord.com/channels/${x.guildId}/${x.channelId}/${x.messageId})`
        : x.guildId ? `<#${x.channelId}>` : "Direct message";
      details.push(source);
    }
    return `**${idx + 1}.** ${escapeMarkdown(label)}\n${details.filter(Boolean).join("\n")}`;
  });
  return buildInfoReplies({
    title: "⏰ Your reminders",
    description: items.length ? `${items.length} active across all servers and DMs.` : "You have no active reminders. Add one with `/remindme set`.",
    entries,
    footer: items.length ? "Remove an entry with /remindme unset using its number above." : undefined,
  });
}

async function replyPrivatePages(interaction, pages) {
  for (const [index, page] of pages.entries()) {
    const payload = { ...page, flags: MessageFlags.Ephemeral };
    if (index === 0) await interaction.reply(payload);
    else await interaction.followUp(payload);
  }
}

export function registerReminders(register) {
  /**
   * /notifyme
   * - Guild-scoped phrase watcher: triggers only for messages in the same server.
   * - Case-insensitive whole-phrase matching.
   * - Phrase is optional when targeting a specific user (matches any message by that user).
   * - Optional target user to match only messages from that user.
   * - Bot messages notify only current admins or configured privileged members.
   * - Limit: 10 notifications per user across all servers (admin/privileged exempt).
   * - /notifyme clear removes all notifications for the current server only.
   */
  register.listener(async ({ message }) => {
    if (!message?.guildId) return;
    await boot(message.client);

    const state = await loadNotifyGuild(message.guildId);
    if (!state.items.length) return;

    const authorId = message.author?.id || "";
    const isBot = !!message.author?.bot;
    let normalized = null;
    const matches = state.items.filter((item) => {
      if (item.targetUserId && item.targetUserId !== authorId) return false;
      if (item.ignoredUserIds?.includes(authorId)) return false;
      const phrase = norm(item.phrase);
      if (!phrase) return true;
      if (normalized === null) normalized = normalizeForMatch(message.content || "");
      if (!normalized || normalized === " ") return false;
      return includesWholePhrase(normalized, phrase);
    });
    if (!matches.length) return;

    const matchesByUser = new Map();
    for (const item of matches) {
      const list = matchesByUser.get(item.userId) || [];
      list.push(item);
      matchesByUser.set(item.userId, list);
    }

    for (const [userId, items] of matchesByUser.entries()) {
      try {
        if (isBot) {
          const guild = message.guild;
          if (guild?.id !== message.guildId || typeof guild.members?.fetch !== "function") continue;
          let member;
          try {
            member = await guild.members.fetch({ user: userId, force: true });
          } catch {
            continue;
          }
          if (!member || member.id !== userId || member.guild?.id !== message.guildId) continue;
          if (!isAdminOrPrivileged({ guildId: message.guildId, guild, user: { id: userId }, member })) continue;
        }
        const user = await message.client.users.fetch(userId);
        if (!user) continue;
        const link = formatLink({
          guildId: message.guildId,
          channelId: message.channelId,
          messageId: message.id,
        });
        const phrases = items.map((entry) => norm(entry.phrase)).filter(Boolean);
        const anyMessageCount = Math.max(items.length - phrases.length, 0);
        const listBlock = phrases.length > 1 ? `\n${phrases.map((phrase) => `• "${phrase}"`).join("\n")}` : "";
        const snippet = buildNotifySnippet(message.content);
        const quote = snippet ? `\n${formatQuoteBlock(snippet)}\n` : "\n";
        let header = "";
        if (!anyMessageCount && phrases.length > 1) {
          header = `🔔 **NotifyMe**: ${phrases.length} phrases mentioned by ${mention(
            message.author?.id
          )} in <#${message.channelId}>.${listBlock}`;
        } else if (!anyMessageCount && phrases.length === 1) {
          header = `🔔 **NotifyMe**: "${phrases[0]}" mentioned by ${mention(
            message.author?.id
          )} in <#${message.channelId}>.`;
        } else if (anyMessageCount && !phrases.length) {
          header = `🔔 **NotifyMe**: Message by ${mention(message.author?.id)} in <#${message.channelId}>.`;
        } else {
          const phrasePart = `${phrases.length} phrase${phrases.length === 1 ? "" : "s"}`;
          const anyPart = `${anyMessageCount} user watch${
            anyMessageCount === 1 ? "" : "es"
          }`;
          header = `🔔 **NotifyMe**: ${phrasePart} and ${anyPart} matched for ${mention(
            message.author?.id
          )} in <#${message.channelId}>.${listBlock}`;
        }

        const res = await sendDm({
          user,
          payload:
            `${header}` +
            `${quote}${link}\n\nNotifyMe will continue to notify you for this watch. To stop receiving notifications like this, use \`/notifyme unset\` in the server.`,
          feature: "notifyme",
        });
        if (res.ok) {
          void metrics.increment("notifyme.trigger", { status: "ok" }, items.length || 1);
        } else if (res.code === 50007) {
          void metrics.increment("notifyme.trigger", { status: "blocked" }, items.length || 1);
        } else {
          void metrics.increment("notifyme.trigger", { status: "error" }, items.length || 1);
          console.warn("[notifyme] DM failed:", res.error);
        }
      } catch (err) {
        void metrics.increment("notifyme.trigger", { status: "error" }, items.length || 1);
        console.warn("[notifyme] DM failed:", err);
      }
    }
  }, { allowExternalBots: true });

  register.slash(
    {
      name: "notifyme",
      description: "Get a DM when a phrase is mentioned or a user posts",
      options: [
        {
          type: 1,
          name: "set",
          description: "Add a phrase to watch, or watch all messages from a user",
          options: [
            {
              type: 3,
              name: "phrase",
              description: "Phrase to watch for (optional when from_user is set)",
              required: false,
            },
            {
              type: 6,
              name: "from_user",
              description: "Only notify when this user says the phrase (or any message if phrase is empty)",
              required: false,
            },
            {
              type: 3,
              name: "ignore_users",
              description: "User mentions/IDs to ignore for this phrase (space/comma-separated)",
              required: false,
            },
          ],
        },
        {
          type: 1,
          name: "ignore",
          description: "Add ignored users for an existing watched phrase",
          options: [
            {
              type: 3,
              name: "phrase",
              description: "Existing phrase or phrase number from /notifyme list",
              required: true,
              autocomplete: true,
            },
            {
              type: 3,
              name: "users",
              description: "One or more user mentions/IDs (space/comma-separated)",
              required: true,
            },
          ],
        },
        {
          type: 1,
          name: "list",
          description: "List your notifications for this server",
        },
        {
          type: 1,
          name: "clear",
          description: "Clear all notifications for this server",
        },
        {
          type: 1,
          name: "unset",
          description: "Remove a notification",
          options: [
            {
              type: 3,
              name: "notify_id",
              description: "Number from /notifyme list (1-based)",
              required: true,
              autocomplete: true,
            },
          ],
        },
      ],
    },
    async ({ interaction }) => {
      await boot(interaction.client);

      const sub = interaction.options?.getSubcommand?.() || "";
      const userId = interaction.user?.id;

      if (sub === "set") {
        const phrase = norm(interaction.options?.getString?.("phrase"));
        const targetUser = interaction.options?.getUser?.("from_user") || null;
        const targetUserId = targetUser?.id || null;
        const ignoreUsersRaw = norm(interaction.options?.getString?.("ignore_users"));
        const ignoredUserIds = ignoreUsersRaw ? parseUserIdsFromInput(ignoreUsersRaw) : [];
        if (!phrase && !targetUserId) {
          await interaction.reply({
            content: "Please provide a phrase to watch for, or set `from_user` to watch all messages from a user.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (ignoreUsersRaw && !ignoredUserIds.length) {
          await interaction.reply({
            content:
              "Please provide one or more valid @mentions/IDs in `ignore_users` (space or comma-separated).",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (ignoredUserIds.length > MAX_NOTIFY_IGNORED_USERS) {
          await interaction.reply({
            content: `You can ignore up to ${MAX_NOTIFY_IGNORED_USERS} users per phrase.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (targetUserId && ignoredUserIds.includes(targetUserId)) {
          await interaction.reply({
            content: "The `from_user` cannot also be in `ignore_users`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const isExempt = isAdminOrPrivileged(interaction);
        if (targetUser?.bot && !isExempt) {
          await interaction.reply({
            content: "Bot message notifications are available only to admins and configured privileged members.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const dmOk = await ensureDmAvailable(interaction.user, "notifyme");
        if (!dmOk) {
          await interaction.reply({
            content: "❌ I couldn’t DM you. Please enable DMs from this server and try again.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const state = await loadNotifyGuild(interaction.guildId);
        const totalForUser = await countNotifyEntries({ userId });
        if (!isExempt && totalForUser >= MAX_NOTIFY_PER_USER) {
          await interaction.reply({
            content: `You can only have ${MAX_NOTIFY_PER_USER} notifications.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const key = phraseKey(phrase);
        const exists = state.items.some((item) => {
          if (item.userId !== userId) return false;
          if (item.key !== key) return false;
          return (item.targetUserId || null) === (targetUserId || null);
        });
        if (exists) {
          const targetLabel = targetUserId ? ` from ${mention(targetUserId)}` : "";
          const label = phrase ? `"${phrase}"` : `any message${targetLabel}`;
          await interaction.reply({
            content: `You are already watching: ${label}`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const id = await addNotifyEntry({
          guildId: interaction.guildId,
          userId,
          phrase,
          targetUserId,
          ignoredUserIds,
        });
        if (!id) {
          await interaction.reply({
            content: "❌ Failed to save notification.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        state.items.push({ id, userId, phrase, key, targetUserId, ignoredUserIds });
        void metrics.increment("notifyme.set", { status: "ok" });
        const suffixParts = [];
        if (targetUserId) suffixParts.push(`from ${mention(targetUserId)}`);
        if (ignoredUserIds.length) {
          suffixParts.push(`ignoring ${ignoredUserIds.map((id) => mention(id)).join(", ")}`);
        }
        const suffix = suffixParts.length ? ` (${suffixParts.join("; ")})` : "";
        const watchLabel = phrase ? `"${phrase}"` : "any message";
        await interaction.reply({
          content: `✅ I’ll notify you when I see: ${watchLabel}${suffix}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "ignore") {
        const phraseInput = norm(interaction.options?.getString?.("phrase"));
        const usersRaw = norm(interaction.options?.getString?.("users"));
        if (!phraseInput) {
          await interaction.reply({
            content: "Please provide an existing phrase from `/notifyme list`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const idsToIgnore = parseUserIdsFromInput(usersRaw);
        if (!idsToIgnore.length) {
          await interaction.reply({
            content: "Please provide one or more valid @mentions/IDs in `users`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (idsToIgnore.length > MAX_NOTIFY_IGNORED_USERS) {
          await interaction.reply({
            content: `You can add up to ${MAX_NOTIFY_IGNORED_USERS} ignored users per update.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        let matchPhrase = phraseInput;
        let matchKey = phraseKey(phraseInput);
        if (isAnyMessagePhraseInput(phraseInput)) {
          matchPhrase = NOTIFY_ANY_MESSAGE_LABEL;
          matchKey = phraseKey("");
        }
        if (/^\d+$/.test(phraseInput)) {
          const index = Number(phraseInput);
          if (!Number.isInteger(index) || index < 1) {
            await interaction.reply({
              content: "Please provide a valid phrase number from `/notifyme list`.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const listed = await listNotifyEntries({
            guildId: interaction.guildId,
            userId,
          });
          const target = listed[index - 1];
          if (!target) {
            await interaction.reply({
              content: "No notification found with that number. Use `/notifyme list` to check.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          matchPhrase = target.phrase;
          matchKey = phraseKey(target.phrase);
        }

        const state = await loadNotifyGuild(interaction.guildId);
        const mine = state.items.filter((item) => item.userId === userId && item.key === matchKey);
        if (!mine.length) {
          await interaction.reply({
            content: `No existing notification found for phrase "${matchPhrase}". Use \`/notifyme list\` first.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        let updatedCount = 0;
        for (const item of mine) {
          const nextIgnored = normalizeUserIds([...(item.ignoredUserIds || []), ...idsToIgnore]);
          if (nextIgnored.length === (item.ignoredUserIds || []).length) continue;
          // eslint-disable-next-line no-await-in-loop
          await updateNotifyEntryIgnoredUsers({
            id: item.id,
            userId,
            ignoredUserIds: nextIgnored,
          });
          item.ignoredUserIds = nextIgnored;
          updatedCount += 1;
        }

        if (!updatedCount) {
          await interaction.reply({
            content: `All provided users are already ignored for "${matchPhrase}".`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const mentions = idsToIgnore.map((id) => mention(id)).join(", ");
        void metrics.increment("notifyme.ignore", { status: "ok" });
        await interaction.reply({
          content: `✅ Updated ignore list for "${matchPhrase}" (${updatedCount} entr${
            updatedCount === 1 ? "y" : "ies"
          }). Added: ${mentions}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "list") {
        const items = await listNotifyEntries({
          guildId: interaction.guildId,
          userId,
        });
        void metrics.increment("notifyme.list", { status: "ok" });
        await replyPrivatePages(interaction, renderNotifyList(items));
        return;
      }

      if (sub === "unset") {
        const idRaw = interaction.options?.getString?.("notify_id") || "";
        const index = Number(idRaw);
        if (!Number.isInteger(index) || index < 1) {
          await interaction.reply({
            content: "Please provide a valid notification number from `/notifyme list`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const items = await listNotifyEntries({
          guildId: interaction.guildId,
          userId,
        });
        if (!items.length) {
          await interaction.reply({
            content: "You have no active notifications.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const target = items[index - 1];
        if (!target) {
          await interaction.reply({
            content: "No notification found with that number. Use `/notifyme list` to check.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        await deleteNotifyEntry({ id: target.id, userId });
        const state = await loadNotifyGuild(interaction.guildId);
        state.items = state.items.filter((item) => !(item.id === target.id && item.userId === userId));

        void metrics.increment("notifyme.unset", { status: "ok" });
        await interaction.reply({
          content: `✅ Notification #${index} removed.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "clear") {
        await clearNotifyEntries({ guildId: interaction.guildId, userId });
        const state = await loadNotifyGuild(interaction.guildId);
        state.items = state.items.filter((item) => item.userId !== userId);

        void metrics.increment("notifyme.clear", { status: "ok" });
        await interaction.reply({
          content: "✅ Cleared all notifications for this server.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.reply({
        content: "Unknown subcommand.",
        flags: MessageFlags.Ephemeral,
      });
    },
    {
      autocomplete: async ({ interaction }) => {
        const sub = interaction.options?.getSubcommand?.() || "";
        if (sub !== "unset" && sub !== "ignore") {
          await interaction.respond([]);
          return;
        }
        const focused = interaction.options?.getFocused?.() || "";
        const guildId = interaction.guildId;
        if (!guildId) {
          await interaction.respond([]);
          return;
        }
        const userId = interaction.user?.id;
        const items = await listNotifyEntries({ guildId, userId });
        await interaction.respond(buildNotifyChoices(items, focused));
      },
    }
  );

  /**
   * /remindme
   * - Personal reminders across servers and DMs (DMs supported for phrase reminders).
   * - Limit: 10 reminders per user total (admin/privileged exempt).
   * - message_id reminders only allowed when set in a server the bot is in.
   * - /remindme clear removes all reminders for the user across all contexts.
   */
  register.slash(
    {
      name: "remindme",
      description: "Set a reminder",
      options: [
        {
          type: 1,
          name: "set",
          description: "Set a reminder",
          options: [
            {
              type: 3,
              name: "time",
              description: "Duration (e.g. 10m, 2h, 3d, 2w, 1y)",
              required: false,
            },
            {
              type: 3,
              name: "at",
              description: "Absolute date/time (e.g. 2026-01-18 7:30 PM ET)",
              required: false,
            },
            {
              type: 3,
              name: "phrase",
              description: "Reminder text",
              required: false,
            },
            {
              type: 3,
              name: "repeat",
              description: "Repeat interval, 1m–1y (e.g. 1d, 1w, 2h); omit for a one-time reminder",
              required: false,
            },
            {
              type: 3,
              name: "message_id",
              description: "Message ID to link",
              required: false,
            },
          ],
        },
        {
          type: 1,
          name: "list",
          description: "List your reminders",
        },
        {
          type: 1,
          name: "clear",
          description: "Clear all reminders",
        },
        {
          type: 1,
          name: "unset",
          description: "Remove a reminder",
          options: [
            {
              type: 3,
              name: "reminder_id",
              description: "Number from /remindme list (1-based)",
              required: true,
              autocomplete: true,
            },
          ],
        },
      ],
    },
    async ({ interaction }) => {
      await boot(interaction.client);

      const sub = interaction.options?.getSubcommand?.() || "";
      const userId = interaction.user?.id;

      if (sub === "set") {
        const phrase = norm(interaction.options?.getString?.("phrase"));
        const messageId = norm(interaction.options?.getString?.("message_id"));
        const timeRaw = norm(interaction.options?.getString?.("time"));
        const atRaw = norm(interaction.options?.getString?.("at"));
        const repeatRaw = norm(interaction.options?.getString?.("repeat"));
        if ((phrase && messageId) || (!phrase && !messageId)) {
          await interaction.reply({
            content: "Please provide exactly one of `phrase` or `message_id`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if ((timeRaw && atRaw) || (!timeRaw && !atRaw)) {
          await interaction.reply({
            content: "Please provide exactly one of `time` or `at`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        if (messageId && !/^\d+$/.test(messageId)) {
          await interaction.reply({
            content: "Please provide a valid numeric message ID.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        let remindAtMs = null;
        let tzNote = "";
        let zone = DEFAULT_REMINDME_TZ;
        if (timeRaw) {
          const seconds = parseDurationExtended(timeRaw);
          if (!Number.isFinite(seconds) || seconds <= 0) {
            await interaction.reply({
              content: "Please provide a valid duration (e.g. 10m, 2h, 3d, 2w, 1y).",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          if (seconds > MAX_DURATION_SECONDS) {
            await interaction.reply({
              content: "Reminders cannot exceed 1 year.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          remindAtMs = Date.now() + seconds * 1000;
        } else {
          const parsed = parseAbsoluteDateTime(atRaw, { defaultZone: DEFAULT_REMINDME_TZ });
          if (!parsed.ok) {
            await interaction.reply({
              content: parsed.error,
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          remindAtMs = parsed.dt.toMillis();
          zone = parsed.zone;
          if (!parsed.explicitZone) {
            tzNote = " (No timezone specified in input, assuming TPPC time (EST).)";
          }
          const deltaMs = remindAtMs - Date.now();
          if (deltaMs <= 0) {
            await interaction.reply({
              content: "Please provide a future date/time.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          if (deltaMs > MAX_DURATION_SECONDS * 1000) {
            await interaction.reply({
              content: "Reminders cannot exceed 1 year.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
        }

        const recurrence = parseRepeat(repeatRaw, zone);
        if (!recurrence) {
          await interaction.reply({
            content: "Please provide a repeat interval from 1 minute to 1 year (e.g. 10m, 2h, 1d, 1w).",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        recurrence.repeatAnchorMs = recurrence.repeatTimezone ? remindAtMs : null;

        const dmOk = await ensureDmAvailable(interaction.user, "remindme");
        if (!dmOk) {
          await interaction.reply({
            content: "❌ I couldn’t DM you. Please enable DMs from this server and try again.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const existing = await listReminders({ userId });
        const isExempt = isAdminOrPrivileged(interaction);
        if (!isExempt && existing.length >= MAX_REMIND_PER_USER) {
          await interaction.reply({
            content: `You can only have ${MAX_REMIND_PER_USER} reminders.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const guildId = interaction.guildId || "";
        if (messageId) {
          if (!guildId) {
            await interaction.reply({
              content: "Message ID reminders only work when set inside a server.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const inGuild = interaction.client?.guilds?.cache?.has?.(guildId);
          if (!inGuild) {
            await interaction.reply({
              content: "I can only link message IDs from servers I'm in.",
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
        }

        const id = await addReminder({
          userId,
          guildId: interaction.guildId || "",
          channelId: interaction.channelId || "",
          messageId: messageId || "",
          phrase: phrase || "",
          remindAtMs,
          ...recurrence,
        });
        if (!id) {
          await interaction.reply({
            content: "❌ Failed to save reminder.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        scheduleReminder({
          id,
          userId,
          guildId,
          channelId: interaction.channelId || "",
          messageId: messageId || "",
          phrase: phrase || "",
          remindAtMs,
          ...recurrence,
          createdAtMs: Date.now(),
        });

        const whenLabel = `<t:${Math.floor(remindAtMs / 1000)}:f>`;
        void metrics.increment("remindme.set", { status: "ok" });
        await interaction.reply({
          content: `✅ Reminder set for ${whenLabel}.${tzNote}${recurrence.repeatIntervalMs ? ` Repeats ${repeatLabel(recurrence)} until removed with /remindme unset or /remindme clear.` : ""}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "list") {
        const items = await listReminders({ userId });
        void metrics.increment("remindme.list", { status: "ok" });
        await replyPrivatePages(interaction, renderRemindList(items));
        return;
      }

      if (sub === "unset") {
        const idRaw = interaction.options?.getString?.("reminder_id") || "";
        const index = Number(idRaw);
        if (!Number.isInteger(index) || index < 1) {
          await interaction.reply({
            content: "Please provide a valid reminder number from `/remindme list`.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const items = await listReminders({ userId });
        if (!items.length) {
          await interaction.reply({
            content: "You have no active reminders.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const target = items[index - 1];
        if (!target) {
          await interaction.reply({
            content: "No reminder found with that number. Use `/remindme list` to check.",
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        await deleteReminder({ id: target.id, userId });
        clearReminderTimeout(target.id);

        void metrics.increment("remindme.unset", { status: "ok" });
        await interaction.reply({
          content: `✅ Reminder #${index} removed.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === "clear") {
        await clearReminders({ userId });
        void metrics.increment("remindme.clear", { status: "ok" });
        await interaction.reply({
          content: "✅ Cleared all reminders.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.reply({
        content: "Unknown subcommand.",
        flags: MessageFlags.Ephemeral,
      });
    },
    {
      autocomplete: async ({ interaction }) => {
        const sub = interaction.options?.getSubcommand?.() || "";
        if (sub !== "unset") {
          await interaction.respond([]);
          return;
        }
        const focused = interaction.options?.getFocused?.() || "";
        const items = await listReminders({
          userId: interaction.user?.id,
        });
        await interaction.respond(buildReminderChoices(items, focused));
      },
    }
  );
}

export const __testables = {
  parseDurationExtended,
  formatLink,
  scheduleReminder,
  fireReminder,
  phraseKey,
  renderNotifyList,
  renderRemindList,
  setBootClient: (client) => {
    boot.client = client;
  },
  resetState: () => {
    for (const entry of remindersById.values()) {
      clearTimer(entry?.timeout, "reminders.reset");
    }
    remindersById.clear();
    notifyByGuild.clear();
    booted = false;
    boot.client = null;
  },
};
