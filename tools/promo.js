// tools/promo.js
//
// Promo commands (DB-backed when enabled; otherwise in-memory per guild).

import { parse } from "node-html-parser";

import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { metrics } from "../shared/metrics.js";
import { startTimeout } from "../shared/timer_utils.js";
import { getUserTextRow, setUserText } from "../db.js";
import { createRpgClientFactory } from "../rpg/client_factory.js";

// Store promo as a global text in user_texts using a sentinel guild_id/user_id.
const PROMO_KIND = "promo";
const PROMO_USER_ID = "__guild__";
const PROMO_GUILD_ID = "__global__";
const PROMO_URL = "https://www.tppcrpg.net/team.php";
const getRpgClient = createRpgClientFactory();
const PROMO_TIMEZONE = "America/New_York";
const PROMO_REFRESH_MAX_ATTEMPTS = 4;
const PROMO_REFRESH_RETRY_DELAYS_MS = [30, 60, 120].map((minutes) => minutes * 60_000);

// Cache promo globally to avoid DB hits on every call.
let promoCache = { value: null, updatedAtMs: null };
let forceRefresh = false;
let schedulerBooted = false;
let promoRefreshInFlight = null;
let promoRefreshBudget = { weekStartMs: null, attempts: 0, retryAtMs: 0 };

function normalizePromoValue(value) {
  return String(value || "").trim();
}

function getZonedDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: hour === 24 ? 0 : hour,
    minute: Number(get("minute")),
    second: Number(get("second")),
  };
}

function getTimeZoneOffset(date, timeZone) {
  const parts = getZonedDateParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return asUtc - date.getTime();
}

function zonedTimeToUtc({ year, month, day, hour, minute, second = 0 }, timeZone) {
  const baseUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let offset = getTimeZoneOffset(new Date(baseUtc), timeZone);
  let utc = baseUtc - offset;
  const offset2 = getTimeZoneOffset(new Date(utc), timeZone);
  if (offset2 !== offset) {
    utc = baseUtc - offset2;
  }
  return new Date(utc);
}

function getMostRecentSundayMidnightEt(now = new Date()) {
  const parts = getZonedDateParts(now, PROMO_TIMEZONE);
  const etDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const dayIndex = etDate.getUTCDay(); // 0 = Sunday
  const sundayDate = parts.day - dayIndex;
  return zonedTimeToUtc(
    { year: parts.year, month: parts.month, day: sundayDate, hour: 0, minute: 0, second: 0 },
    PROMO_TIMEZONE
  );
}

function nextPromoRefreshEt(now = new Date()) {
  const last = getMostRecentSundayMidnightEt(now);
  const parts = getZonedDateParts(last, PROMO_TIMEZONE);
  return zonedTimeToUtc(
    { year: parts.year, month: parts.month, day: parts.day + 7, hour: 0, minute: 0 },
    PROMO_TIMEZONE
  );
}

function isPromoStale(updatedAtMs, now = Date.now()) {
  if (!Number.isFinite(updatedAtMs)) return true;
  const lastRollover = getMostRecentSundayMidnightEt(new Date(now)).getTime();
  return updatedAtMs < lastRollover;
}

function parsePromoPrize(html) {
  const root = parse(String(html || ""));
  const text = (cell) => (cell?.text || "").replace(/\s+/g, " ").trim();

  // v9 shares the content-table class across unrelated sections of the team page.
  for (const table of root.querySelectorAll("table.content-table")) {
    const headers = table.querySelectorAll("th").map((cell) => text(cell).toLowerCase());
    const rank = headers.indexOf("required rank");
    const prize = headers.indexOf("prize");
    if (rank < 0 || prize < 0 || !headers.includes("team points")) continue;

    for (const row of table.querySelectorAll("tr")) {
      const cells = row.querySelectorAll("td");
      if (text(cells[rank]).toLowerCase() === "trainer") return text(cells[prize]);
    }
  }

  // Legacy reward tables have no column headings.
  const legacyRow = root.querySelector("table.ranks.facrew tbody tr");
  return text(legacyRow?.querySelectorAll("td")[1]);
}

async function fetchCurrentPromo(client) {
  const html = await client.fetchPage(PROMO_URL);
  return parsePromoPrize(html);
}

async function getPromoSnapshot() {
  if (promoCache?.value) {
    return { value: promoCache.value, updatedAtMs: promoCache.updatedAtMs };
  }
  try {
    const row = await getUserTextRow({
      guildId: PROMO_GUILD_ID,
      userId: PROMO_USER_ID,
      kind: PROMO_KIND,
    });
    // A refresh or another read may have populated the cache while the DB was loading.
    if (promoCache?.value) return { ...promoCache };
    const promo = row?.text && String(row.text).trim() ? String(row.text).trim() : "Not set";
    const updatedAtMs = row?.updatedAt ?? null;
    promoCache = { value: promo, updatedAtMs };
    return { value: promo, updatedAtMs };
  } catch {
    if (promoCache?.value) return { ...promoCache };
    const promo = "Not set";
    promoCache = { value: promo, updatedAtMs: null };
    return { value: promo, updatedAtMs: null };
  }
}

async function refreshPromoForGuilds(guildIds, reason = "scheduled") {
  if (!guildIds?.length) return { ok: false, reason: "no-guilds" };
  if (promoRefreshInFlight) return promoRefreshInFlight;
  promoRefreshInFlight = refreshPromoWithinBudget(reason);
  try {
    return await promoRefreshInFlight;
  } finally {
    promoRefreshInFlight = null;
  }
}

async function refreshPromoWithinBudget(reason) {
  const snapshot = await getPromoSnapshot();
  const now = Date.now();
  const weekStartMs = getMostRecentSundayMidnightEt(new Date(now)).getTime();
  if (promoRefreshBudget.weekStartMs !== weekStartMs) {
    promoRefreshBudget = { weekStartMs, attempts: 0, retryAtMs: 0 };
  }
  // Discord delivery retries need the current prize, not another site request.
  if (reason !== "force-read" && snapshot.value !== "Not set" && !isPromoStale(snapshot.updatedAtMs, now)) {
    return { ok: true, promo: snapshot.value, updatedGuilds: [], unchangedStaleGuilds: [] };
  }
  if (promoRefreshBudget.attempts >= PROMO_REFRESH_MAX_ATTEMPTS) {
    return { ok: false, reason: "retry-limit", retryAtMs: nextPromoRefreshEt(new Date(now)).getTime() };
  }
  if (now < promoRefreshBudget.retryAtMs) {
    return { ok: false, reason: "cooldown", retryAtMs: promoRefreshBudget.retryAtMs };
  }
  if (!process.env.RPG_USERNAME || !process.env.RPG_PASSWORD) {
    return { ok: false, reason: "missing-credentials" };
  }

  // Reserve the attempt before any network work. Every caller shares this budget;
  // clearing the cache does not reset it or bypass the wait between requests.
  const budget = promoRefreshBudget;
  budget.attempts += 1;
  budget.retryAtMs = budget.attempts >= PROMO_REFRESH_MAX_ATTEMPTS
    ? nextPromoRefreshEt(new Date(now)).getTime()
    : now + PROMO_REFRESH_RETRY_DELAYS_MS[budget.attempts - 1];
  const result = await fetchAndStorePromo(reason);
  return { ...result, retryAtMs: budget.retryAtMs };
}

async function fetchAndStorePromo(reason) {
  if (!process.env.RPG_USERNAME || !process.env.RPG_PASSWORD) {
    logger.warn("promo.refresh.skipped", { reason: "missing-credentials" });
    console.warn("[promo] RPG credentials not configured; skipping promo refresh.");
    void metrics.increment("promo.refresh", { reason, status: "skipped" });
    return { ok: false, reason: "missing-credentials" };
  }
  let promo = "";
  try {
    promo = await fetchCurrentPromo(getRpgClient());
  } catch (err) {
    logger.warn("promo.fetch.error", { reason, error: logger.serializeError(err) });
    console.warn(`[promo] failed to fetch current promo (${reason}):`, err);
    void metrics.increment("promo.refresh", { reason, status: "error" });
    return { ok: false, reason: "fetch-error" };
  }
  if (!promo) return { ok: false, reason: "empty" };

  const unchangedStaleGuilds = [];
  const updatedGuilds = [];
  const now = Date.now();
  const normalizedPromo = normalizePromoValue(promo);
  for (const guildId of [PROMO_GUILD_ID]) {
    const snapshot = await getPromoSnapshot();
    const same = normalizePromoValue(snapshot.value) === normalizedPromo;
    const stale = isPromoStale(snapshot.updatedAtMs, now);
    if (same && stale) {
      unchangedStaleGuilds.push(String(guildId));
      continue;
    }
    await setPromoForGuild(guildId, promo);
    updatedGuilds.push(String(guildId));
  }

  if (updatedGuilds.length) {
    void metrics.increment("promo.refresh", { reason, status: "ok" });
  } else if (unchangedStaleGuilds.length) {
    void metrics.increment("promo.refresh", { reason, status: "stale" });
  }

  return {
    ok: true,
    promo,
    updatedGuilds,
    unchangedStaleGuilds,
  };
}

async function ensurePromoScheduler() {
  if (schedulerBooted) return;
  schedulerBooted = true;
  let attempts = 0;

  async function tick(reason = "scheduled") {
    attempts += 1;
    let res;
    let attemptWeekEndMs;
    try {
      attemptWeekEndMs = nextPromoRefreshEt(new Date()).getTime();
      res = await refreshPromoForGuilds([PROMO_GUILD_ID], reason);
    } catch (err) {
      logger.warn("promo.refresh.error", { reason, error: logger.serializeError(err) });
      console.warn(`[promo] ${reason} promo refresh failed:`, err);
      void metrics.increment("promo.refresh", { reason, status: "error" });
    }
    const complete = res?.ok && !res?.unchangedStaleGuilds?.length;
    const terminal = ["retry-limit", "missing-credentials", "no-guilds"].includes(res?.reason);
    let delay;
    if (!complete && Date.now() >= attemptWeekEndMs) {
      // A failed request spanning rollover must not exhaust the new week's run.
      attempts = 0;
      delay = PROMO_REFRESH_RETRY_DELAYS_MS[0];
    } else if (complete || terminal || attempts >= PROMO_REFRESH_MAX_ATTEMPTS) {
      attempts = 0;
      delay = nextPromoRefreshEt(new Date()).getTime() - Date.now();
    } else {
      const backoff = PROMO_REFRESH_RETRY_DELAYS_MS[attempts - 1];
      delay = Math.max(backoff, (res?.retryAtMs || 0) - Date.now());
    }
    if (!Number.isFinite(delay) || delay < 0) delay = 60_000;
    startTimeout({ label: "promo.refresh", ms: delay, fn: () => void tick() });
  }

  await tick("startup");
}

async function getPromoForGuild() {
  if (forceRefresh) {
    forceRefresh = false;
    await refreshPromoForGuilds([PROMO_GUILD_ID], "force-read");
    if (promoCache?.value) return promoCache.value;
  }

  if (promoCache?.value && !isPromoStale(promoCache.updatedAtMs)) {
    return promoCache.value;
  }

  try {
    const snapshot = await getPromoSnapshot();
    if (isPromoStale(snapshot.updatedAtMs)) {
      await refreshPromoForGuilds([PROMO_GUILD_ID], "stale-read");
      if (promoCache?.value) return promoCache.value;
    }
    return snapshot.value;
  } catch {
    const promo = "Not set";
    promoCache = { value: promo, updatedAtMs: null };
    return promo;
  }
}

async function setPromoForGuild(guildId, promoText) {
  const promo = String(promoText || "").trim() || "Not set";
  promoCache = { value: promo, updatedAtMs: Date.now() };

  try {
    await setUserText({
      guildId: PROMO_GUILD_ID,
      userId: PROMO_USER_ID,
      kind: PROMO_KIND,
      text: promo,
    });
  } catch {
    // Ignore DB failures; cache already updated.
  }
}

export function registerPromo(register) {
  register(
    "!promo",
    async ({ message }) => {
      const promo = await getPromoForGuild();
      await message.reply(`Current promo: ${promo}`);
    },
    "!promo — shows the last promo",
    { aliases: ["!p"] }
  );

  register(
    "!setpromo",
    async ({ message, rest }) => {
      if (!isAdminOrPrivileged(message)) {
        await message.reply("You do not have permission to set the promo.");
        return;
      }

      const newPromo = rest.trim();
      if (!newPromo) {
        promoCache = { value: null, updatedAtMs: null };
        forceRefresh = true;
        await message.reply("✅ Promo cache cleared. Use !p to refetch.");
        return;
      }
      await setPromoForGuild(PROMO_GUILD_ID, newPromo);

      const promo = await getPromoForGuild();
      await message.reply(`Promo updated to: ${promo}`);
    },
    "!setpromo <text> — sets the last promo",
    { admin: true }
  );
}

export function registerPromoScheduler() {
  void ensurePromoScheduler();
}

export const __testables = {
  parsePromoPrize,
  nextPromoRefreshEt,
  isPromoStale,
  getMostRecentSundayMidnightEt,
  getZonedDateParts,
  getTimeZoneOffset,
  zonedTimeToUtc,
  ensurePromoScheduler,
};

export { getPromoForGuild, refreshPromoForGuilds };
