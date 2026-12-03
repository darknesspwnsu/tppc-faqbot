import { parseDurationSeconds } from "./time_utils.js";

const MINUTE_MS = 60_000;
const MAX_DELAY_SECONDS = 7 * 24 * 60 * 60;
const ENABLED_VALUES = new Set(["on", "true", "1", "yes", "enabled"]);
const DISABLED_VALUES = new Set(["off", "false", "0", "no", "disabled"]);

function cleanTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.some(token => typeof token !== "string")) return null;
  return tokens.map(token => token.trim()).filter(Boolean);
}

// Bare numbers have always meant minutes in game cadence commands. Keep the
// duration parser's existing units, including forms such as "2 hours".
function durationSeconds(text) {
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 60;
  return parseDurationSeconds(text, null);
}

function cadenceMinutes(text, minMinutes, maxMinutes) {
  const seconds = durationSeconds(text);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.round(seconds / 60);
  return minutes >= minMinutes && minutes <= maxMinutes ? minutes : null;
}

/** Parse a fixed cadence or inclusive range, preserving legacy duration input. */
export function parseGameCadence(tokens, { minMinutes = 5, maxMinutes = 10080 } = {}) {
  const parts = cleanTokens(tokens);
  if (!parts?.length || !Number.isFinite(minMinutes) || !Number.isFinite(maxMinutes)
    || minMinutes < 1 || maxMinutes < minMinutes) return null;

  const fixed = cadenceMinutes(parts.join(" "), minMinutes, maxMinutes);
  if (fixed != null) return { cadenceMinutes: fixed, cadenceMaxMinutes: null };

  // Splitting at each token boundary accepts both "2h 4h" and
  // "2 hours 4 hours" without confusing the legacy "2 hours" form.
  for (let split = 1; split < parts.length; split += 1) {
    const minimum = cadenceMinutes(parts.slice(0, split).join(" "), minMinutes, maxMinutes);
    const maximum = cadenceMinutes(parts.slice(split).join(" "), minMinutes, maxMinutes);
    if (minimum == null || maximum == null || maximum < minimum) continue;
    return { cadenceMinutes: minimum, cadenceMaxMinutes: maximum === minimum ? null : maximum };
  }
  return null;
}

function cadenceBounds(settings, defaultCadenceMinutes = 180) {
  const storedMinimum = Number(settings?.cadenceMinutes);
  const fallback = Number.isSafeInteger(defaultCadenceMinutes) && defaultCadenceMinutes > 0
    ? defaultCadenceMinutes : 180;
  const minimum = Number.isSafeInteger(storedMinimum) && storedMinimum > 0 ? storedMinimum : fallback;
  const storedMaximum = Number(settings?.cadenceMaxMinutes);
  const maximum = Number.isSafeInteger(storedMaximum) && storedMaximum > minimum ? storedMaximum : minimum;
  return { minimum, maximum };
}

/** Draw a new whole-minute delay for each scheduled run. Fixed cadences draw nothing. */
export function nextGameRunAtMs(settings, {
  nowMs = Date.now(), random = Math.random, defaultCadenceMinutes = 180,
} = {}) {
  const { minimum, maximum } = cadenceBounds(settings, defaultCadenceMinutes);
  const minutes = maximum === minimum
    ? minimum : minimum + Math.floor(random() * (maximum - minimum + 1));
  return Number(nowMs) + minutes * MINUTE_MS;
}

export function formatGameCadence(settings) {
  const { minimum, maximum } = cadenceBounds(settings);
  return maximum === minimum ? `${minimum} minutes` : `${minimum}–${maximum} minutes (random)`;
}

/** Parse enable/disable and an optional one-time delay before the next run. */
export function parseGameEnabled(tokens) {
  const parts = cleanTokens(tokens);
  if (!parts?.length) return null;
  const value = parts[0].toLowerCase();
  const enabled = ENABLED_VALUES.has(value);
  if (!enabled && !DISABLED_VALUES.has(value)) return null;
  if (parts.length === 1) return { enabled, delayMs: 0 };
  if (!enabled) return null;

  const seconds = durationSeconds(parts.slice(1).join(" "));
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_DELAY_SECONDS) return null;
  return { enabled: true, delayMs: Math.round(seconds * 1000) };
}
