import { logger } from "./logger.js";
import { clearTimer, startTimeout } from "./timer_utils.js";

const games = new Set(["trivia", "loot", "pokeword"]);
const guilds = new Map();
const QUEUE_DELAY_MS = 30_000;

function forgetIfIdle(guildId, state) {
  if (!state.active && !state.pending && !state.timer && guilds.get(guildId) === state) guilds.delete(guildId);
}

function releaseLease(guildId, state, lease) {
  if (guilds.get(guildId) !== state || state.active !== lease) return;
  state.active = null;
  if (state.pending) {
    state.timer = startTimeout({
      label: `reward_games:${guildId}:queue`,
      ms: QUEUE_DELAY_MS,
      fn: () => {
        state.timer = null;
        const job = state.pending;
        state.pending = null;
        if (job) void startReserved(guildId, state, job, true);
        else forgetIfIdle(guildId, state);
      },
    });
  } else forgetIfIdle(guildId, state);
}

async function startReserved(guildId, state, job, queued) {
  const lease = { gameId: job.gameId };
  state.active = lease;
  const release = () => releaseLease(guildId, state, lease);
  let result;
  try {
    result = await job.start({ release, queued });
  } catch (error) {
    logger.error("reward_games.start.failed", { guildId, gameId: job.gameId, error: logger.serializeError(error) });
    result = { ok: false, reason: "start_failed" };
  }
  result ??= { ok: false, reason: "start_failed" };
  // A database write can fail after the public message and expiry timer exist.
  // Keep that lease until the actual round's completion callback releases it.
  if (!result.ok && !job.isActive?.()) release();
  if (queued && !result.ok && job.onQueuedFailure) {
    try {
      await job.onQueuedFailure(result);
    } catch (error) {
      logger.warn("reward_games.queue_reschedule.failed", { guildId, gameId: job.gameId, error: logger.serializeError(error) });
    }
  }
  return result;
}

export async function requestGameStart({ guildId, gameId, start, isActive, onQueuedFailure }) {
  guildId = String(guildId || "");
  if (!guildId || !games.has(gameId) || typeof start !== "function") throw new TypeError("Invalid reward game request.");
  let state = guilds.get(guildId);
  if (!state) {
    state = { active: null, pending: null, timer: null };
    guilds.set(guildId, state);
  }
  if (state.active?.gameId === gameId) return { ok: false, reason: "already_active" };
  if (state.pending?.gameId === gameId) return { ok: false, reason: "queued" };
  const job = { gameId, start, isActive, onQueuedFailure };
  if (state.active || state.pending || state.timer) {
    if (state.pending) return { ok: false, reason: "queue_full" };
    state.pending = job;
    return { ok: false, reason: "queued" };
  }
  // Reserve synchronously, before fetching a channel or posting a message.
  return startReserved(guildId, state, job, false);
}

export function cancelQueuedGame({ guildId, gameId }) {
  guildId = String(guildId);
  const state = guilds.get(guildId);
  if (state?.pending?.gameId !== gameId) return false;
  state.pending = null;
  clearTimer(state.timer, `reward_games:${guildId}:queue`);
  state.timer = null;
  forgetIfIdle(guildId, state);
  return true;
}

export function clearGameRequests(gameId) {
  for (const [guildId, state] of guilds) {
    cancelQueuedGame({ guildId, gameId });
    if (state.active?.gameId === gameId) releaseLease(guildId, state, state.active);
  }
}

export function getGameQueueState(guildId) {
  const state = guilds.get(String(guildId));
  return { activeGameId: state?.active?.gameId ?? null, queuedGameId: state?.pending?.gameId ?? null };
}

export const __testables = { guildCount: () => guilds.size };
