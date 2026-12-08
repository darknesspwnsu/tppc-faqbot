// rarity.js
//
// rarity: exposable via register.expose logicalId "rarity.main"
// l4: exposable via register.expose logicalId "rarity.l4"
//
// Main rarity reads TPPC directly; level 4 rarity uses published JSON.

import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import http from "node:http";
import { DateTime } from "luxon";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { metrics } from "../shared/metrics.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { ExternalFetchError, withFetchContext, externalFetchErrorTags } from "../shared/external_fetch_error.js";
import { parseRarityHtml } from "./rarity_parser.js";
import {
  getSuggestionsFromIndex,
  normalizeKey,
  normalizeQueryVariants,
} from "../shared/pokename_utils.js";
import {
  buildDidYouMeanButtons,
  buildDidYouMeanCustomId,
  splitDidYouMeanCustomId,
  enforceDidYouMeanUser,
} from "../shared/did_you_mean.js";

/* ----------------------------- caches (main) ----------------------------- */
let rarity = null; // { lowerName: entry }
let rarityNorm = null; // { normalizedKey: entry }
let meta = null;
let refreshInFlight = null;
let lastRefreshAttemptMs = null;
let lastRefreshResult = null;
let refreshTimer = null;
let schedulerRunning = false;
let schedulerGeneration = 0;
let schedulerRegistered = false;

/* ----------------------------- caches (level4) ---------------------------- */
let rarity4 = null; // { lowerName: entry }
let rarity4Norm = null; // { normalizedKey: entry }
let meta4 = null;

/* --------------------------------- config -------------------------------- */

const EASTERN_TIME_ZONE = "America/New_York";
const CANONICAL_PAGES_BASE = "https://darknesspwnsu.github.io/tppc-data/data/";
const CANONICAL_RAW_BASE =
  "https://raw.githubusercontent.com/darknesspwnsu/tppc-data/main/data/";

const LIVE_RARITY_URL = "https://www.tppcrpg.net/rarity.html";
const DEFAULT_L4_URL = `${CANONICAL_RAW_BASE}l4_rarity.json`;

function normalizeRaritySourceUrl(url) {
  const raw = String(url || "").trim();
  // Migrate the known mirror URLs already present in deployed environments.
  if (!raw || raw === `${CANONICAL_PAGES_BASE}rarity.json` || raw === `${CANONICAL_RAW_BASE}rarity.json`) {
    return LIVE_RARITY_URL;
  }
  return raw;
}

function normalizeL4SourceUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return raw;
  if (!raw.startsWith(CANONICAL_PAGES_BASE)) return raw;
  return raw.replace(CANONICAL_PAGES_BASE, CANONICAL_RAW_BASE);
}

const URL = normalizeRaritySourceUrl(process.env.RARITY_JSON_URL);

const L4_FILE = "data/l4_rarity.json";
const L4_URL = normalizeL4SourceUrl(process.env.RARITY4_JSON_URL || DEFAULT_L4_URL);

const DAILY_REFRESH_ET = process.env.RARITY_DAILY_REFRESH_ET || "07:10";

// One shared cooldown covers startup, scheduler, reads and manual reloads.
const REFRESH_MS = Number(process.env.RARITY_REFRESH_MS ?? 10 * 60_000);
const FETCH_TIMEOUT_MS = 10_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;

/* --------------------------------- fetch --------------------------------- */

function fetchText(url, source = "rarity") {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https://") ? https : http;
    const host = new globalThis.URL(url).hostname;
    let finished = false;
    let req;
    let response;
    const deadline = setTimeout(() => fail(new ExternalFetchError(
      `Request timed out after ${FETCH_TIMEOUT_MS}ms for ${host}`,
      { code: "TIMEOUT", host }
    )), FETCH_TIMEOUT_MS);
    deadline.unref?.();

    const fail = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      const error = withFetchContext(err, { url });
      void metrics.incrementExternalFetch(source, "error", externalFetchErrorTags(error));
      reject(error);
      response?.destroy?.();
      req?.destroy?.();
    };

    try {
      req = lib.get(url, (res) => {
        response = res;
        res.on("error", fail);
        if (finished) {
          res.destroy?.();
          return;
        }
        res.on("aborted", () => fail(new Error("Response ended before completion")));
        if (res.statusCode < 200 || res.statusCode >= 300) {
          fail(new ExternalFetchError(`HTTP ${res.statusCode} from ${host}`, {
            code: "HTTP_ERROR", host, status: res.statusCode,
          }));
          return;
        }

        const contentLength = Number(res.headers?.["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > MAX_FETCH_BYTES) {
          fail(new ExternalFetchError(`Response too large for ${host}`, {
            code: "RESPONSE_TOO_LARGE", host, status: res.statusCode,
          }));
          return;
        }

        let data = "";
        let totalBytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (finished) return;
          totalBytes += Buffer.byteLength(chunk);
          if (totalBytes > MAX_FETCH_BYTES) {
            fail(new ExternalFetchError(`Response exceeded ${MAX_FETCH_BYTES} bytes for ${host}`, {
              code: "RESPONSE_TOO_LARGE", host, status: res.statusCode,
            }));
            return;
          }
          data += chunk;
        });
        res.on("end", () => {
          if (finished) return;
          finished = true;
          clearTimeout(deadline);
          void metrics.incrementExternalFetch(source, "ok");
          resolve(data);
        });
      });
      req.on("error", fail);
      if (finished) req.destroy?.();
    } catch (error) {
      fail(error);
    }
  });
}

/* ---------------------------- rarity history api --------------------------- */

function parseRarityHistoryArgs(raw) {
  const input = String(raw ?? "").trim();
  if (!input) return { pokemon: "", timeframe: "" };

  const m = input.match(
    /^(.*\S)\s+(\d+)\s*(d|day|days|w|wk|week|weeks|m|mth|month|months|y|yr|year|years)?$/i
  );
  if (!m) return { pokemon: input, timeframe: "" };

  const pokemon = m[1].trim();
  const amount = Number(m[2]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { pokemon, timeframe: "" };
  }

  const unitRaw = String(m[3] || "d").toLowerCase();
  if (unitRaw.startsWith("y")) {
    return { pokemon, timeframe: `${amount * 12}m` };
  }

  const unit = unitRaw.startsWith("d") ? "d" : unitRaw.startsWith("w") ? "w" : "m";
  return { pokemon, timeframe: `${amount}${unit}` };
}

function historyUrlFromPokemonName(name) {
  const compact = String(name ?? "").trim().replace(/\s+/g, "");
  return `https://tppc.electa.buzz/history/${encodeURIComponent(compact.toLowerCase())}`;
}

function formatTimeframeLabel(value) {
  const match = String(value || "")
    .trim()
    .match(/^(\d+)\s*([dwmy])$/i);
  if (!match) return value;
  const count = Number(match[1]);
  const unit = match[2].toLowerCase();
  const labels = {
    d: "day",
    w: "week",
    m: "month",
    y: "year",
  };
  const label = labels[unit];
  if (!label || !Number.isFinite(count)) return value;
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

function fmtDelta(n) {
  const v = Number(n) || 0;
  if (v === 0) return "0";
  return `${v > 0 ? "+" : ""}${fmt(v)}`;
}

/* ------------------------- time: TPPC banner -> Date ------------------------ */

function parseLastUpdatedTextEastern(text) {
  const match = String(text || "").trim().match(
    /^(\d{2})-(\d{2})-(\d{4})\s+([01]\d|2[0-3]):([0-5]\d)(?:\s+(EST|EDT))?$/i
  );
  if (!match) return null;
  const [, month, day, year, hour, minute, zone] = match;
  const parsed = DateTime.fromObject({
    year: Number(year), month: Number(month), day: Number(day),
    hour: Number(hour), minute: Number(minute),
  }, {
    zone: zone ? (zone.toUpperCase() === "EDT" ? "UTC-4" : "UTC-5") : EASTERN_TIME_ZONE,
  });
  return parsed.isValid ? parsed.toJSDate() : null;
}

function formatDurationAgoWithoutSeconds(fromMs, nowMs = Date.now()) {
  let diff = Math.max(0, Math.floor((nowMs - fromMs) / 1000));

  const days = Math.floor(diff / 86400);
  diff %= 86400;
  const hours = Math.floor(diff / 3600);
  diff %= 3600;
  const minutes = Math.floor(diff / 60);

  const parts = [];
  if (days) parts.push(`${days} day${days !== 1 ? "s" : ""}`);
  if (hours) parts.push(`${hours} hour${hours !== 1 ? "s" : ""}`);
  if (minutes) parts.push(`${minutes} minute${minutes !== 1 ? "s" : ""}`);

  return parts.join(", ");
}

/* ---------------------------- indexing + search ---------------------------- */

function buildIndexGeneric(json) {
  const metaOut = json.meta || null;

  const out = {};
  const outNorm = {};
  const data = json.data || {};

  for (const [k, v] of Object.entries(data)) {
    const entry = { name: k, ...v };
    out[String(k).toLowerCase()] = entry;
    outNorm[normalizeKey(k)] = entry;
  }

  return { meta: metaOut, lower: out, norm: outNorm };
}

function findEntry({ lowerIndex, normIndex }, qRaw) {
  if (!qRaw) return null;

  let r = lowerIndex?.[String(qRaw).toLowerCase()];
  if (r) return r;

  const tries = normalizeQueryVariants(qRaw);
  for (const t of tries) {
    r = normIndex?.[t];
    if (r) return r;
  }

  return null;
}

export async function resolveRarityEntry(qRaw) {
  const query = String(qRaw || "").trim();
  if (!query) return { ok: false, reason: "not_found" };

  await ensureRarityLoaded();
  if (!rarityNorm || !rarity) {
    return { ok: false, reason: "unavailable" };
  }

  const hit = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, query);
  if (!hit) return { ok: false, reason: "not_found" };
  return { ok: true, entry: hit };
}

function prettyVariantGuess(qRaw) {
  const q = String(qRaw ?? "").trim();
  if (!q) return null;

  const mDot = q.match(/^([sdg])\.(.+)$/i);
  if (mDot) {
    const letter = mDot[1].toLowerCase();
    const rest = mDot[2].trim();
    const prefix = letter === "s" ? "Shiny" : letter === "d" ? "Dark" : "Golden";
    return prefix + rest;
  }

  const parts = q.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && ["s", "d", "g"].includes(parts[0].toLowerCase())) {
    const letter = parts[0].toLowerCase();
    const rest = parts.slice(1).join(" ");
    const prefix = letter === "s" ? "Shiny" : letter === "d" ? "Dark" : "Golden";
    return `${prefix} ${rest}`;
  }

  const mStuck = q.match(/^([sdg])([^\s.].+)$/i);
  if (mStuck && !q.includes(".") && !q.includes(" ")) {
    const letter = mStuck[1].toLowerCase();
    const rest = mStuck[2].trim();
    const prefix = letter === "s" ? "Shiny" : letter === "d" ? "Dark" : "Golden";
    const restPretty = rest ? rest[0].toUpperCase() + rest.slice(1) : rest;
    return prefix + restPretty;
  }

  return q;
}

function mergeSuggestions(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const s of list || []) {
      const k = String(s).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(s);
      if (out.length >= 5) return out;
    }
  }
  return out;
}

function parseArgs(rest, max = 2) {
  const s = String(rest ?? "").trim();
  if (!s) return [];

  const pipeMatch = s.match(/\s*\|\s*/);
  if (pipeMatch) {
    const parts = s.split(/\s*\|\s*/).map((x) => x.trim()).filter(Boolean);
    return parts.slice(0, max);
  }

  const vsMatch = s.match(/\s+vs\s+/i);
  if (vsMatch) {
    const parts = s.split(/\s+vs\s+/i).map((x) => x.trim()).filter(Boolean);
    return parts.slice(0, max);
  }

  const out = [];
  let cur = "";
  let q = null;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];

    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      q = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }

    cur += ch;
  }
  if (cur) out.push(cur);

  const merged = [];
  for (const token of out) {
    if (!token) continue;
    if (!merged.length) {
      merged.push(token);
      continue;
    }

    if (token.startsWith("(")) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${token}`;
      continue;
    }

    if (merged.length < max) {
      merged.push(token);
      continue;
    }
  }

  return merged.slice(0, max);
}

function parseTwoArgs(rest) {
  return parseArgs(rest, 2);
}

function buildRcRetryExtra(index, args) {
  const cleanArgs = Array.isArray(args)
    ? args.map((arg) => String(arg ?? "")).filter(Boolean)
    : [];
  return [String(index), ...cleanArgs].join("|");
}

function parseRcRetryExtra(extra) {
  const parts = String(extra ?? "").split("|");
  const index = Number.parseInt(parts[0], 10);
  const args = parts.slice(1);
  if (!Number.isFinite(index)) {
    return { index: null, args };
  }
  return { index, args };
}

function cmpLine(a, b) {
  return `${fmt(a)} vs ${fmt(b)}`;
}

function cmpLine3(a, b, c) {
  return `${fmt(a)} vs ${fmt(b)} vs ${fmt(c)}`;
}

/* --------------------------------- loading -------------------------------- */

async function loadIndexFromUrl(url, source = "rarity") {
  const raw = await fetchText(url, source);
  const json = JSON.parse(raw);
  return buildIndexGeneric(json);
}

function loadIndexFromFile(filePath) {
  const raw = fs.readFileSync(path.resolve(filePath), "utf8");
  const json = JSON.parse(raw);
  return buildIndexGeneric(json);
}

/* -------------------------- main rarity: refreshers ------------------------- */

function buildMainIndex(json) {
  // generatedAt dates the scrape, not the rarity data. Require TPPC's banner.
  const updated = parseLastUpdatedTextEastern(json?.meta?.lastUpdatedText);
  if (!updated || updated.getTime() > Date.now() + 5 * 60_000) {
    throw new Error("Rarity payload has no valid source update timestamp");
  }
  const data = json?.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) {
    throw new Error("Rarity payload has no entries");
  }
  if (json.meta.count != null && json.meta.count !== Object.keys(data).length) {
    throw new Error("Rarity payload entry count does not match its metadata");
  }
  for (const [name, entry] of Object.entries(data)) {
    const counts = [entry?.male, entry?.female, entry?.genderless, entry?.ungendered];
    if (
      !name.trim() || !counts.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isSafeInteger(entry?.total) ||
      entry.total !== counts.reduce((sum, n) => sum + n, 0)
    ) {
      throw new Error(`Invalid rarity counts for ${name}`);
    }
  }
  return buildIndexGeneric(json);
}

async function performRefresh() {
  try {
    const raw = await fetchText(URL);
    const json = URL === LIVE_RARITY_URL ? parseRarityHtml(raw) : JSON.parse(raw);
    const idx = buildMainIndex(json);
    if (getMetaTimestampMs(idx.meta) < (getMetaTimestampMs(meta) ?? 0)) {
      throw new Error("Rarity source returned older data; keeping the newer cache");
    }
    meta = idx.meta;
    rarity = idx.lower;
    rarityNorm = idx.norm;
    const fresh = isMetaCurrent(meta);
    console.log(`[RARITY] Loaded ${Object.keys(rarity).length} entries; source updated ${describeMeta(meta)} (${fresh ? "current" : "stale"})`);
    void metrics.increment("rarity.refresh", { kind: "main", status: fresh ? "ok" : "stale" });
    return { ok: true, fresh, meta, source: URL };
  } catch (error) {
    console.warn("[RARITY] Refresh failed:", error?.message ?? error);
    void metrics.increment("rarity.refresh", { kind: "main", status: "error" });
    return { ok: false, fresh: isMetaCurrent(meta), error, meta, source: URL };
  }
}

function getRetryAfterMs() {
  return lastRefreshAttemptMs === null ? 0 : Math.max(
    0, normalizeRefreshIntervalMs() - (Date.now() - lastRefreshAttemptMs)
  );
}

async function refresh() {
  if (refreshInFlight) {
    const result = await refreshInFlight;
    return { ...result, fresh: isMetaCurrent(meta), reused: true, retryAfterMs: getRetryAfterMs() };
  }
  if (lastRefreshResult && getRetryAfterMs() > 0) {
    return { ...lastRefreshResult, fresh: isMetaCurrent(meta), reused: true, retryAfterMs: getRetryAfterMs() };
  }
  lastRefreshAttemptMs = Date.now();
  refreshInFlight = performRefresh();
  try {
    lastRefreshResult = await refreshInFlight;
    return { ...lastRefreshResult, reused: false, retryAfterMs: getRetryAfterMs() };
  } finally {
    refreshInFlight = null;
  }
}

async function ensureRarityLoaded() {
  if (!rarityNorm || !isMetaCurrent(meta)) return refresh();
}

/* -------------------------- level4 rarity: refreshers ------------------------ */

async function refreshL4() {
  try {
    const idx = L4_URL ? await loadIndexFromUrl(L4_URL, "rarity4") : loadIndexFromFile(L4_FILE);
    meta4 = idx.meta;
    rarity4 = idx.lower;
    rarity4Norm = idx.norm;
    console.log(`[RARITY4] Loaded ${Object.keys(rarity4).length} entries`);
    void metrics.increment("rarity.refresh", { kind: "l4", status: "ok" });
  } catch (e) {
    console.warn("[RARITY4] Refresh failed:", e?.message ?? e);
    void metrics.increment("rarity.refresh", { kind: "l4", status: "error" });
  }
}

/* --------------------------------- format --------------------------------- */

function fmt(n) {
  const x = Number(n);
  return Number.isFinite(x) ? x.toLocaleString("en-US") : "0";
}

/* -------------------------- shared refresh schedule ------------------------ */

function normalizeRefreshIntervalMs(value = REFRESH_MS) {
  const interval = Number.isFinite(value) && value > 0 ? value : 10 * 60_000;
  return Math.min(24 * 60 * 60_000, Math.max(10 * 60_000, interval));
}

function getMetaTimestampMs(metaObj) {
  return parseLastUpdatedTextEastern(metaObj?.lastUpdatedText)?.getTime() ?? null;
}

function getMetaDateKey(metaObj) {
  const timestamp = getMetaTimestampMs(metaObj);
  return timestamp === null ? null : DateTime.fromMillis(timestamp, { zone: EASTERN_TIME_ZONE }).toISODate();
}

function getExpectedDateKey(now = new Date()) {
  const eastern = DateTime.fromJSDate(now, { zone: EASTERN_TIME_ZONE });
  const match = String(DAILY_REFRESH_ET).match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  const hour = match ? Number(match[1]) : 7;
  const minute = match ? Number(match[2]) : 10;
  const cutoff = eastern.startOf("day").set({ hour, minute });
  return (eastern < cutoff ? eastern.minus({ days: 1 }) : eastern).toISODate();
}

function isMetaCurrent(metaObj, now = new Date()) {
  const dateKey = getMetaDateKey(metaObj);
  const today = DateTime.fromJSDate(now, { zone: EASTERN_TIME_ZONE }).toISODate();
  return dateKey !== null && (dateKey === today || dateKey === getExpectedDateKey(now));
}

function describeMeta(metaObj) {
  return metaObj?.lastUpdatedText ? String(metaObj.lastUpdatedText) : "unknown";
}

function stopRarityScheduler() {
  schedulerRunning = false;
  schedulerGeneration += 1;
  clearTimeout(refreshTimer);
  refreshTimer = null;
}

function scheduleRarityRefresh(generation = schedulerGeneration) {
  const tick = async () => {
    if (!schedulerRunning || generation !== schedulerGeneration) return;
    refreshTimer = null;
    const result = await ensureRarityLoaded();
    if (result && !result.reused) {
      void metrics.incrementSchedulerRun("RARITY", result.ok && result.fresh ? "ok" : "error", {
        reason: !result.ok ? "fetch_failed" : !result.fresh ? "stale_data" : undefined,
      });
    }
    if (schedulerRunning && generation === schedulerGeneration) scheduleRarityRefresh(generation);
  };
  refreshTimer = setTimeout(tick, normalizeRefreshIntervalMs());
  refreshTimer.unref?.();
}

function buildRarityRetryCustomId(command, name, extraArgs = "", userId) {
  const enc = (s) => encodeURIComponent(String(s ?? "").slice(0, 120));
  const payload = `${command}:${enc(name)}:${enc(extraArgs)}`;
  return buildDidYouMeanCustomId("rarity_retry", userId, payload);
}

function buildRarityDidYouMeanButtons(command, suggestions, extraArgs = "", userId) {
  return buildDidYouMeanButtons(suggestions, (name) => ({
    label: name,
    customId: buildRarityRetryCustomId(command, name, extraArgs, userId),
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

async function replyRarityHelp(message, cmd) {
  const lines = [
    `Usage: \`${cmd} <pokemon>\``,
    `History: \`${cmd} <pokemon> <timeframe>\` (e.g. 7d, 2 weeks, 3m, 1 year; min unit: days)`,
  ];
  await message.reply(lines.join("\n"));
}

async function replyL4Help(message, cmd) {
  await message.reply(`Usage: \`${cmd} <pokemon>\``);
}

async function handleRarityHistory({ message, cmd, qRaw, timeframe }) {
  await ensureRarityLoaded();

  const hit = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, qRaw);
  if (!hit) {
    const suggestions = getSuggestionsFromIndex(rarityNorm, qRaw, 5);
    if (suggestions.length) {
      await message.reply({
        content: `No exact match for \`${qRaw}\`.\nDid you mean:`,
        components: buildRarityDidYouMeanButtons(cmd, suggestions, timeframe, message?.author?.id),
      });
    }
    return;
  }

  const apiPokemon = hit.name.toLowerCase();
  const url = `https://tppc.electa.buzz/api/v1/rarity?pokemon=${encodeURIComponent(
    apiPokemon
  )}&timeframe=${encodeURIComponent(timeframe)}`;
  console.log(`[${cmd}] Fetching ${url}`);

  let payload;
  try {
    payload = await fetchText(url, "rarity_history");
  } catch (e) {
    await message.reply(`Couldn’t fetch rarity history for \`${hit.name}\`.`);
    return;
  }

  let data;
  try {
    const parsed = JSON.parse(payload);
    if (parsed?.status !== "success") {
      throw new Error(parsed?.message || "API returned error");
    }
    data = parsed?.data;
  } catch (e) {
    await message.reply(`No rarity history found for \`${hit.name}\`.`);
    return;
  }

  const changes = data?.changes || {};
  const historical = data?.historical || {};
  const title = `${hit.name} — Rarity History (${formatTimeframeLabel(timeframe)})`;

  await message.reply({
    embeds: [
      {
        title,
        url: historyUrlFromPokemonName(hit.name),
        description: `Timeframe: **${formatTimeframeLabel(
          historical.timeframe || timeframe
        )}**`,
        color: 0xed8b2d,
        fields: [
          { name: "Total", value: `${fmt(data?.total)} (${fmtDelta(changes.total)})`, inline: false },
          { name: "♂", value: `${fmt(data?.male)} (${fmtDelta(changes.male)})`, inline: true },
          { name: "♀", value: `${fmt(data?.female)} (${fmtDelta(changes.female)})`, inline: true },
          {
            name: "(?)",
            value: `${fmt(data?.ungendered)} (${fmtDelta(changes.ungendered)})`,
            inline: true,
          },
          {
            name: "G",
            value: `${fmt(data?.genderless)} (${fmtDelta(changes.genderless)})`,
            inline: true,
          },
        ],
        footer: { text: `Last update: ${data?.last_update || "unknown"}` },
      },
    ],
  });
}

/* --------------------------------- exports -------------------------------- */

export function registerRarity(register) {
  refresh();

  // Exposable rarity main command (policy-controlled by logicalId rarity.main)
  register.expose({
    logicalId: "rarity.main",
    name: "rarity",
    handler: async ({ message, rest, cmd }) => {
      const raw = String(rest ?? "").trim();
      if (!raw || raw.toLowerCase() === "help") {
        await replyRarityHelp(message, cmd);
        return;
      }

      const { pokemon: historyPokemon, timeframe } = parseRarityHistoryArgs(raw);
      if (historyPokemon && timeframe) {
        await handleRarityHistory({ message, cmd, qRaw: historyPokemon, timeframe });
        return;
      }

      await ensureRarityLoaded();
      if (!rarityNorm) {
        await message.reply("Rarity data is temporarily unavailable. Please try again later.");
        return;
      }

      const qRaw = raw;
      const r = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, qRaw);

      if (!r) {
        const suggestions = getSuggestionsFromIndex(rarityNorm, qRaw, 5);
        if (suggestions.length === 0) return;

        await message.reply({
          content: `No exact match for \`${qRaw}\`.\nDid you mean:`,
          components: buildRarityDidYouMeanButtons(cmd, suggestions, "", message?.author?.id),
        });

        return;
      }

      const updatedDate = parseLastUpdatedTextEastern(meta?.lastUpdatedText);
      const updatedLine = updatedDate
        ? `Updated ${formatDurationAgoWithoutSeconds(updatedDate.getTime())} ago`
        : "";

      await message.channel.send({
        embeds: [
          {
            title: r.name,
            color: 0xed8b2d,
            fields: [
              { name: "Total", value: fmt(r.total), inline: false },
              { name: "♂", value: fmt(r.male), inline: true },
              { name: "♀", value: fmt(r.female), inline: true },
              { name: "(?)", value: fmt(r.ungendered), inline: true },
              { name: "G", value: fmt(r.genderless), inline: true }
            ],
            footer: { text: `${isMetaCurrent(meta) ? "" : "Stale data • "}${updatedLine}` }
          }
        ]
      });
    },
    help: "?rarity <pokemon> — shows rarity statistics (add <timeframe> for history)",
    opts: { aliases: ["r"] }
  });

  // Rarity reload should be OFF wherever rarity.main is OFF
  register.expose({
    logicalId: "rarity.main",
    name: "rarityreload",
    handler: async ({ message }) => {
      if (!isAdminOrPrivileged(message)) return;

      const result = await refresh();
      const sourceDate = describeMeta(result.meta);
      if (result.reused) {
        const minutes = Math.max(1, Math.ceil(result.retryAfterMs / 60_000));
        const status = !result.ok ? "The last refresh failed." : result.fresh ? "The cached data is current." : "The source is still stale.";
        await message.reply(`Rarity was checked recently. ${status} Source updated: **${sourceDate}**. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
      } else if (!result.ok) {
        await message.reply(`Couldn’t refresh rarity ❌. ${rarityNorm ? `Keeping cached data from **${sourceDate}**.` : "No rarity data is available."}`);
      } else if (!result.fresh) {
        await message.reply(`Rarity is still stale ⚠️. Source updated: **${sourceDate}**.`);
      } else {
        await message.reply(`Rarity cache refreshed ✅\nSource updated: **${sourceDate}**.`);
      }
    },
    help: "!rarityreload — refreshes rarity cache (admin)",
    opts: { admin: true }
  });
}

function startRarityScheduler() {
  if (!schedulerRunning) {
    schedulerRunning = true;
    schedulerGeneration += 1;
    scheduleRarityRefresh();
  }
}

export function registerRarityScheduler() {
  if (!schedulerRegistered) {
    registerScheduler("rarity", startRarityScheduler, stopRarityScheduler);
    schedulerRegistered = true;
  }
  return stopRarityScheduler;
}

export function registerLevel4Rarity(register) {
  refreshL4();

  const handleL4 = async ({ message, rest, cmd }) => {
    const qRaw = String(rest ?? "").trim();
    if (!qRaw || qRaw.toLowerCase() === "help") {
      await replyL4Help(message, cmd);
      return;
    }

    if (!rarity4Norm) await refreshL4();
    await ensureRarityLoaded();

    const r = findEntry({ lowerIndex: rarity4, normIndex: rarity4Norm }, qRaw);

    if (!r) {
      const generalHit = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, qRaw);
      if (generalHit) {
        await message.reply(`No Level 4 rarity data found for \`${generalHit.name}\`.`);
        return;
      }

      const sL4 = getSuggestionsFromIndex(rarity4Norm, qRaw, 5);
      const sGen = getSuggestionsFromIndex(rarityNorm, qRaw, 5);
      const merged = mergeSuggestions(sL4, sGen);

      if (merged.length) {
        await message.reply({
          content: `No exact match for \`${qRaw}\`.\nDid you mean:`,
          components: buildRarityDidYouMeanButtons(cmd, merged, "", message?.author?.id),
        });
        return;
      }

      const guess = prettyVariantGuess(qRaw);
      await message.reply(`No exact match for \`${guess ?? qRaw}\`.`);
      return;
    }

    const updatedDate = parseLastUpdatedTextEastern(meta4?.lastUpdatedText);
    const updatedLine = updatedDate
      ? `Updated ${formatDurationAgoWithoutSeconds(updatedDate.getTime())} ago`
      : "";

    await message.channel.send({
      embeds: [
        {
          title: `${r.name} - Level 4`,
          description: updatedLine,
          color: 0xed8b2d,
          fields: [
            { name: "Total", value: fmt(r.total), inline: false },
            { name: "♂", value: fmt(r.male), inline: true },
            { name: "♀", value: fmt(r.female), inline: true },
            { name: "(?)", value: fmt(r.ungendered), inline: true },
            { name: "Genderless", value: fmt(r.genderless), inline: true }
          ],
          footer: { text: "Source: forums.tppc.info/showthread.php?t=318183" }
        }
      ]
    });
  };

  // Exposable l4 command (policy-controlled by logicalId rarity.l4)
  register.expose({
    logicalId: "rarity.l4",
    name: "l4",
    handler: handleL4,
    help: "!l4 <pokemon> — shows level 4 rarity statistics",
    // IMPORTANT: bare aliases (no !/?). register.expose will prefix-match them.
    opts: { aliases: ["rarity4", "l4rarity", "rarityl4"] }
  });

  register(
    "!rc",
    async ({ message, rest }) => {
      const [q1, q2, q3] = parseArgs(rest, 3);
      if (!q1 || !q2) {
        await message.reply(
          "Usage: `!rc <pokemon1> <pokemon2> [pokemon3]` (tip: wrap names in quotes if they contain spaces)"
        );
        return;
      }
      await ensureRarityLoaded();

      const r1 = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, q1);
      const r2 = findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, q2);
      const r3 = q3 ? findEntry({ lowerIndex: rarity, normIndex: rarityNorm }, q3) : null;

      if (!r1 || !r2 || (q3 && !r3)) {
        if (!r1) {
          const s1 = getSuggestionsFromIndex(rarityNorm, q1, 5);
          if (s1.length) {
            await message.reply({
              content: `No exact match for \`${q1}\`.\nDid you mean:`,
              components: buildRarityDidYouMeanButtons(
                "!rc_replace",
                s1,
                buildRcRetryExtra(0, [q1, q2, q3]),
                message?.author?.id
              ),
            });
          } else {
            await message.reply(`No exact match for \`${q1}\`.`);
          }
        }

        if (!r2) {
          const s2 = getSuggestionsFromIndex(rarityNorm, q2, 5);
          if (s2.length) {
            await message.reply({
              content: `No exact match for \`${q2}\`.\nDid you mean:`,
              components: buildRarityDidYouMeanButtons(
                "!rc_replace",
                s2,
                buildRcRetryExtra(1, [q1, q2, q3]),
                message?.author?.id
              ),
            });
          } else {
            await message.reply(`No exact match for \`${q2}\`.`);
          }
        }

        if (q3 && !r3) {
          const s3 = getSuggestionsFromIndex(rarityNorm, q3, 5);
          if (s3.length) {
            await message.reply({
              content: `No exact match for \`${q3}\`.\nDid you mean:`,
              components: buildRarityDidYouMeanButtons(
                "!rc_replace",
                s3,
                buildRcRetryExtra(2, [q1, q2, q3]),
                message?.author?.id
              ),
            });
          } else {
            await message.reply(`No exact match for \`${q3}\`.`);
          }
        }

        return;
      }

      const keys = [normalizeKey(r1.name), normalizeKey(r2.name)];
      if (r3) keys.push(normalizeKey(r3.name));
      if (new Set(keys).size !== keys.length) {
        await message.reply("You can’t compare a Pokémon to itself. Please pick distinct Pokémon.");
        return;
      }

      const updatedDate = parseLastUpdatedTextEastern(meta?.lastUpdatedText);
      const updatedLine = updatedDate
        ? `Updated ${formatDurationAgoWithoutSeconds(updatedDate.getTime())} ago`
        : "";

      if (!r3) {
        await message.channel.send({
          embeds: [
            {
              title: `${r1.name} vs ${r2.name}`,
              color: 0xed8b2d,
              fields: [
                { name: "Total", value: cmpLine(r1.total, r2.total), inline: false },
                { name: "♂", value: cmpLine(r1.male, r2.male), inline: true },
                { name: "♀", value: cmpLine(r1.female, r2.female), inline: true },
                { name: "(?)", value: cmpLine(r1.ungendered, r2.ungendered), inline: true },
                { name: "G", value: cmpLine(r1.genderless, r2.genderless), inline: true }
              ],
              footer: { text: `${isMetaCurrent(meta) ? "" : "Stale data • "}${updatedLine}` }
            }
          ]
        });
        return;
      }

      await message.channel.send({
        embeds: [
          {
            title: `${r1.name} vs ${r2.name} vs ${r3.name}`,
            color: 0xed8b2d,
            fields: [
              { name: "Total", value: cmpLine3(r1.total, r2.total, r3.total), inline: false },
              { name: "♂", value: cmpLine3(r1.male, r2.male, r3.male), inline: true },
              { name: "♀", value: cmpLine3(r1.female, r2.female, r3.female), inline: true },
              { name: "(?)", value: cmpLine3(r1.ungendered, r2.ungendered, r3.ungendered), inline: true },
              { name: "G", value: cmpLine3(r1.genderless, r2.genderless, r3.genderless), inline: true }
            ],
            footer: { text: `${isMetaCurrent(meta) ? "" : "Stale data • "}${updatedLine}` }
          }
        ]
      });
    },
    "!rc <pokemon1> <pokemon2> [pokemon3] — compares rarity statistics",
    { aliases: ["!raritycompare", "!rarityc", "!rcompare", "!rcomp"] }
  );

  register(
    "!rarity4reload",
    async ({ message }) => {
      if (!isAdminOrPrivileged(message)) return;

      await refreshL4();
      await message.reply("Rarity4 cache refreshed ✅");
    },
    "!rarity4reload — refreshes rarity4 cache",
    { admin: true }
  );

  // ------------------------------- !rh (history) -------------------------------

  register(
    "!rh",
    async ({ message, rest }) => {
      const { pokemon: qRaw, timeframe } = parseRarityHistoryArgs(rest);
      if (!qRaw || !timeframe) {
        await message.reply(
          "Usage: `!rh <pokemon> <timeframe>` (e.g. 7d, 2 weeks, 3m, 1 year; min unit: days)"
        );
        return;
      }
      await handleRarityHistory({ message, cmd: "!rh", qRaw, timeframe });
    },
    "!rh <pokemon> <timeframe> — shows rarity history (timeframe: d/w/m/y)",
    { aliases: ["!rarityhistory"] }
  );
}

export async function handleRarityInteraction(interaction) {
  if (!interaction?.isButton?.()) return false;

  const id = String(interaction.customId || "");
  const parsed = splitDidYouMeanCustomId("rarity_retry", id);
  if (!parsed) return false;
  if (!(await enforceDidYouMeanUser(interaction, parsed.userId))) return false;

  const [cmdKey, encMon, encExtra] = String(parsed.payload || "").split(":");
  const mon = decodeURIComponent(encMon || "");
  const extra = decodeURIComponent(encExtra || "");

  await disableInteractionButtons(interaction);

  // Rarity main (supports both prefixes; actual cmd used is encoded in the button customId)
  if (cmdKey === "?rarity") {
    const rest = extra ? `${mon} ${extra}` : mon;
    return { cmd: "?rarity", rest };
  }
  if (cmdKey === "!rarity") {
    const rest = extra ? `${mon} ${extra}` : mon;
    return { cmd: "!rarity", rest };
  }

  // L4 (supports both prefixes; actual cmd used is encoded in the button customId)
  if (cmdKey === "!l4") return { cmd: "!l4", rest: mon };
  if (cmdKey === "?l4") return { cmd: "?l4", rest: mon };

  if (cmdKey === "!rc_left") return { cmd: "!rc", rest: `"${mon}" "${extra}"` };
  if (cmdKey === "!rc_right") return { cmd: "!rc", rest: `"${extra}" "${mon}"` };
  if (cmdKey === "!rc_first" || cmdKey === "!rc_second" || cmdKey === "!rc_third") {
    const parts = extra ? extra.split("|") : [];
    const [a, b] = parts;
    let args = [];
    if (cmdKey === "!rc_first") args = [mon, a, b];
    if (cmdKey === "!rc_second") args = [a, mon, b];
    if (cmdKey === "!rc_third") args = [a, b, mon];
    const rest = args.filter(Boolean).map((arg) => `"${arg}"`).join(" ");
    return { cmd: "!rc", rest };
  }
  if (cmdKey === "!rc_replace") {
    const { index, args } = parseRcRetryExtra(extra);
    if (index === null) return false;
    const updated = [...args];
    if (index >= updated.length) {
      updated[index] = mon;
    } else {
      updated[index] = mon;
    }
    const rest = updated.filter(Boolean).map((arg) => `"${arg}"`).join(" ");
    return { cmd: "!rc", rest };
  }

  if (cmdKey === "!rh") {
    const rest = extra ? `${mon} ${extra}` : mon;
    return { cmd: "!rh", rest };
  }

  return false;
}

// Reusable name normalization + suggestions (shared with RPG lookups).

export const __testables = {
  refresh,
  ensureRarityLoaded,
  parseLastUpdatedTextEastern,
  normalizeRaritySourceUrl,
  normalizeL4SourceUrl,
  normalizeRefreshIntervalMs,
  getExpectedDateKey,
  getMetaDateKey,
  isMetaCurrent,
  startRarityScheduler,
  stopRarityScheduler,
};
