// tools/trivia.js
//
// Scheduled multiple-choice Pokemon and TPPC trivia with independent scores.

import fs from "node:fs";
import path from "node:path";

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} from "discord.js";

import { isAdminOrPrivileged } from "../auth.js";
import { getDb } from "../db.js";
import { awardPoints } from "./points_store.js";
import { loadTriviaQuestionHistory, pruneExpiredTriviaQuestionHistory, recordTriviaQuestionShown } from "./trivia_history_store.js";
import { TriviaHistoryMemory } from "./trivia_history_memory.js";
import { logger } from "../shared/logger.js";
import { registerScheduler } from "../shared/scheduler_registry.js";
import { clearTimer, startInterval, startTimeout } from "../shared/timer_utils.js";
import { parseDurationSeconds } from "../shared/time_utils.js";
import { EVENT_ACCENTS, eventCard, eventWinners } from "../shared/event_cards.js";
import { buildLeaderboardReply } from "../shared/leaderboard_embed.js";
import { formatGameCadence, nextGameRunAtMs, parseGameCadence, parseGameEnabled } from "../shared/game_cadence.js";
import { cancelQueuedGame, clearGameRequests, getGameQueueState, requestGameStart } from "../shared/reward_game_queue.js";
import { POKEMON_DEX_CHANCE, POKEMON_DEX_LANDMARKS, TPPC_CATEGORY_CHANCE, TRIVIA_QUESTION_COOLDOWN_MS } from "../configs/trivia.js";

const CURATED_FILES = [
  "data/trivia_questions.json",
  "data/pokemon_trivia_questions.json",
  "data/pokemon_hard_trivia_questions.json",
  "data/opentdb_pokemon_questions.json",
].map((file) => path.resolve(file));

const DEFAULT_CADENCE_MINUTES = 180;
const DEFAULT_DURATION_SECONDS = 30;
const DEFAULT_CATEGORY = "all";
const DEFAULT_DIFFICULTY = "all";
const SCHEDULER_TICK_MS = 60_000;
const STARTUP_DELAY_MS = 5_000;
const UNWON_RESULT_DELETE_DELAY_MS = 5_000;
const MIN_DURATION_SECONDS = 10;
const MAX_DURATION_SECONDS = 120;
const MAX_LEADERBOARD_LIMIT = 25;

const CATEGORIES = new Set(["all", "pokemon", "tppc"]);
const DIFFICULTIES = new Set(["all", "easy", "medium", "hard"]);
const LETTERS = ["A", "B", "C", "D"];
const POINTS_BY_DIFFICULTY = { easy: 1, medium: 2, hard: 2 };

const activeByGuild = new Map();
const postingByGuild = new Set();
let historyMemory = null;
let historyPruneInFlight = null;
let nextHistoryPruneAtMs = 0;

let clientRef = null;
let schedulerBooted = false;
let schedulerTimer = null;
let startupTimer = null;
let tickInFlight = false;
let curatedCache = null;

function chooseOne(items) {
  if (!Array.isArray(items) || !items.length) return null;
  return items[Math.floor(Math.random() * items.length)];
}

function shuffle(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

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

function pointsForDifficulty(difficulty) {
  return POINTS_BY_DIFFICULTY[String(difficulty || "").toLowerCase()] || 1;
}

function normalizeQuestion(raw) {
  if (!raw || !Array.isArray(raw.choices) || raw.choices.length !== 4) return null;
  const answerIndex = Number(raw.answerIndex);
  if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex > 3) return null;
  const difficulty = String(raw.difficulty || "").toLowerCase();
  const category = String(raw.category || "").toLowerCase();
  if (!DIFFICULTIES.has(difficulty) || difficulty === "all") return null;
  if (!CATEGORIES.has(category) || category === "all") return null;
  if (!String(raw.question || "").trim()) return null;
  const choices = raw.choices.map((choice) => String(choice).trim());
  if (choices.some((choice) => !choice) || new Set(choices.map((choice) => choice.toLowerCase())).size !== 4) return null;
  const topic = String(raw.topic || "general");
  if (topic === "pokedex" && (category !== "pokemon" ||
      !POKEMON_DEX_LANDMARKS[raw.dexDirection]?.[difficulty]?.includes(raw.dexNumber))) return null;

  return {
    id: String(raw.id || `${category}:${difficulty}:${raw.question}`),
    category,
    difficulty,
    question: String(raw.question).trim(),
    choices,
    answerIndex,
    topic,
    ...(topic === "pokedex" ? { dexNumber: raw.dexNumber, dexDirection: raw.dexDirection } : {}),
    ...(raw.source ? { source: raw.source } : {}),
  };
}

function randomizeChoices(question) {
  const tagged = question.choices.map((choice, index) => ({
    choice,
    correct: index === question.answerIndex,
  }));
  const mixed = shuffle(tagged);
  return {
    ...question,
    choices: mixed.map((entry) => entry.choice),
    answerIndex: mixed.findIndex((entry) => entry.correct),
  };
}

function loadCuratedQuestions() {
  if (curatedCache) return curatedCache;
  curatedCache = CURATED_FILES.flatMap((file) => {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return (Array.isArray(parsed) ? parsed : []).map(normalizeQuestion).filter(Boolean);
  });
  return curatedCache;
}

function availableQuestions(candidates, recentIds = []) {
  const recent = new Set(recentIds);
  const fresh = candidates.filter((question) => !recent.has(question.id));
  if (fresh.length) return fresh;
  // Small filtered pools can run out; still avoid the immediately previous round.
  const withoutLast = candidates.filter((question) => question.id !== recentIds.at(-1));
  return withoutLast.length ? withoutLast : candidates;
}

function questionCandidates(candidates, {
  history = new Map(), nowMs = Date.now(), cooldownMs = TRIVIA_QUESTION_COOLDOWN_MS, recentIds = [],
} = {}) {
  const eligible = candidates.filter((question) => {
    const lastAskedAtMs = history.get(question.id);
    return lastAskedAtMs == null || lastAskedAtMs <= nowMs - cooldownMs;
  });
  if (eligible.length) {
    return { questions: availableQuestions(eligible, recentIds), cooldownExhausted: false };
  }
  if (!candidates.length) return { questions: [], cooldownExhausted: false };

  // The cooldown is a soft target. Do not let the RAM guard or topic balancing
  // override the least-recently-shown fallback in a small exhausted group.
  const oldestMs = Math.min(...candidates.map((question) => history.get(question.id)));
  const oldest = candidates.filter((question) => history.get(question.id) === oldestMs);
  const withoutLast = oldest.filter((question) => question.id !== recentIds.at(-1));
  return { questions: withoutLast.length ? withoutLast : oldest, cooldownExhausted: true };
}

function mergeQuestionHistory(persisted, local = new Map()) {
  const merged = new Map(persisted);
  for (const [questionId, askedAtMs] of local) {
    merged.set(questionId, Math.max(merged.get(questionId) ?? 0, askedAtMs));
  }
  return merged;
}

function getHistoryMemory() {
  historyMemory ??= new TriviaHistoryMemory(loadCuratedQuestions().map(question => question.id));
  return historyMemory;
}

async function pruneHistoryIfDue(nowMs = Date.now()) {
  if (historyPruneInFlight || nowMs < nextHistoryPruneAtMs) return;
  // One bounded batch; retry on the next tick if it fills or storage fails.
  nextHistoryPruneAtMs = nowMs + SCHEDULER_TICK_MS;
  historyPruneInFlight = pruneExpiredTriviaQuestionHistory({ nowMs, limit: 1000 })
    .then(count => {
      nextHistoryPruneAtMs = nowMs + (count >= 1000 ? SCHEDULER_TICK_MS : 60 * SCHEDULER_TICK_MS);
    })
    .catch(error => logger.warn("trivia.history_prune.failed", { error: logger.serializeError(error) }))
    .finally(() => { historyPruneInFlight = null; });
  await historyPruneInFlight;
}

function buildPokemonQuestion(difficulty, recentIds = [], selection = {}) {
  const candidates = loadCuratedQuestions().filter(
    (question) => question.category === "pokemon" && question.difficulty === difficulty
  );
  const dex = candidates.filter((question) => question.topic === "pokedex");
  const general = candidates.filter((question) => question.topic !== "pokedex");
  // Pick the group before filtering history: exhausting a small general pool
  // must not turn the next round into a guaranteed dex question.
  if (dex.length && (!general.length || Math.random() < POKEMON_DEX_CHANCE)) {
    return randomizeChoices(chooseOne(questionCandidates(dex, { ...selection, recentIds }).questions));
  }
  if (!general.length) return null;
  const { questions: available, cooldownExhausted } = questionCandidates(general, { ...selection, recentIds });
  if (cooldownExhausted) return randomizeChoices(chooseOne(available));
  // A large trainer or type sub-pool must not drown out the other topics.
  const topic = chooseOne([...new Set(available.map((question) => question.topic))]);
  return randomizeChoices(chooseOne(available.filter((question) => question.topic === topic)));
}

function resolveQuestionSelection({
  category = "all", difficulty = "all", recentIds = [], history = new Map(), nowMs = Date.now(),
  cooldownMs = TRIVIA_QUESTION_COOLDOWN_MS,
} = {}) {
  const selectedDifficulty = difficulty === "all"
    ? chooseOne(["easy", "medium", "hard"])
    : difficulty;
  const selectedCategory = category === "all"
    ? (Math.random() < TPPC_CATEGORY_CHANCE ? "tppc" : "pokemon")
    : category;

  if (selectedCategory === "pokemon") {
    return buildPokemonQuestion(selectedDifficulty, recentIds, { history, nowMs, cooldownMs });
  }

  const candidates = loadCuratedQuestions().filter(
    (question) => question.category === "tppc" && question.difficulty === selectedDifficulty
  );
  const picked = chooseOne(questionCandidates(candidates, { history, nowMs, cooldownMs, recentIds }).questions);
  return picked ? randomizeChoices(picked) : null;
}

function toSettings(row) {
  return {
    guildId: String(row.guild_id),
    channelId: row.channel_id ? String(row.channel_id) : null,
    enabled: Boolean(Number(row.enabled || 0)),
    cadenceMinutes: Number(row.cadence_minutes || DEFAULT_CADENCE_MINUTES),
    cadenceMaxMinutes: row.cadence_max_minutes == null ? null : Number(row.cadence_max_minutes),
    durationSeconds: Number(row.duration_seconds || DEFAULT_DURATION_SECONDS),
    category: CATEGORIES.has(String(row.category)) ? String(row.category) : DEFAULT_CATEGORY,
    difficulty: DIFFICULTIES.has(String(row.difficulty)) ? String(row.difficulty) : DEFAULT_DIFFICULTY,
    nextRunAtMs: Number(row.next_run_at_ms || 0),
    updatedBy: row.updated_by ? String(row.updated_by) : null,
  };
}

async function ensureSettings({ guildId, channelId = null, updatedBy = "system" }) {
  const db = getDb();
  await db.execute(
    `
    INSERT INTO trivia_settings (
      guild_id, channel_id, enabled, cadence_minutes, duration_seconds,
      category, difficulty, next_run_at_ms, updated_by
    ) VALUES (?, ?, 0, ?, ?, ?, ?, 0, ?)
    ON DUPLICATE KEY UPDATE guild_id = VALUES(guild_id)
    `,
    [
      String(guildId),
      channelId ? String(channelId) : null,
      DEFAULT_CADENCE_MINUTES,
      DEFAULT_DURATION_SECONDS,
      DEFAULT_CATEGORY,
      DEFAULT_DIFFICULTY,
      String(updatedBy || "system"),
    ]
  );
}

async function getSettings({ guildId }) {
  const db = getDb();
  const [rows] = await db.execute(
    `
    SELECT guild_id, channel_id, enabled, cadence_minutes, cadence_max_minutes, duration_seconds,
           category, difficulty, next_run_at_ms, updated_by
    FROM trivia_settings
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
    durationSeconds: "duration_seconds",
    category: "category",
    difficulty: "difficulty",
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
  await getDb().execute(`UPDATE trivia_settings SET ${fields.join(", ")} WHERE guild_id = ?`, params);
  return getSettings({ guildId });
}

async function listDueSettings(nowMs) {
  const [rows] = await getDb().execute(
    `
    SELECT guild_id, channel_id, enabled, cadence_minutes, cadence_max_minutes, duration_seconds,
           category, difficulty, next_run_at_ms, updated_by
    FROM trivia_settings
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

async function addScores({ guildId, winners, points }) {
  await awardPoints({ guildId, source: "trivia", winners, points });
}

async function listScores({ guildId, limit = 10 }) {
  const capped = Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Number(limit || 10)));
  const [rows] = await getDb().execute(
    `
    SELECT user_id, display_name, score, last_win_at_ms
    FROM trivia_scores
    WHERE guild_id = ?
    ORDER BY score DESC, last_win_at_ms ASC
    LIMIT ${capped}
    `,
    [String(guildId)]
  );
  return rows || [];
}

async function resetScores(guildId) {
  const [result] = await getDb().execute("DELETE FROM trivia_scores WHERE guild_id = ?", [String(guildId)]);
  return Number(result?.affectedRows || 0);
}

function buildButtons({ token, disabled = false, answerIndex = null }) {
  const buttons = LETTERS.map((letter, index) => {
    const style = disabled && index === answerIndex ? ButtonStyle.Success : ButtonStyle.Primary;
    return new ButtonBuilder()
      .setCustomId(`trivia:answer:${token}:${index}`)
      .setLabel(letter)
      .setStyle(style)
      .setDisabled(disabled);
  });
  return new ActionRowBuilder().addComponents(buttons);
}

function triviaTitle(question) {
  return question.category === "tppc" ? "TPPC Trivia" : "Pokémon Trivia";
}

function renderQuestion(question, endsAtMs, { token } = {}) {
  const points = pointsForDifficulty(question.difficulty);
  return eventCard({
    title: `❓ ${triviaTitle(question)}`,
    accent: EVENT_ACCENTS.trivia,
    body: [
      `### ${question.question}`,
      "",
      ...question.choices.map((choice, index) => `**${LETTERS[index]}.** ${choice}`),
      "",
      "Choose A–D below. Your first answer is final.",
    ].join("\n"),
    footer: [
      `**Difficulty:** ${question.difficulty} · **Reward:** ${points} point${points === 1 ? "" : "s"}`,
      `**Ends:** <t:${Math.floor(endsAtMs / 1000)}:R>`,
    ].join("\n"),
    actions: token ? [buildButtons({ token })] : [],
  });
}

function renderResult({ question, winners, responseCount, awardFailed = false, token }) {
  const answer = `${LETTERS[question.answerIndex]}. ${question.choices[question.answerIndex]}`;
  const points = pointsForDifficulty(question.difficulty);
  const lines = [
    `### ${question.question}`,
    "",
    `✅ The answer was: **${answer}**`,
  ];
  if (winners.length) {
    lines.push(
      awardFailed
        ? `⚠️ ${eventWinners(winners)} answered correctly, but points could not be saved. Please ask staff for help.`
        : `🎉 ${eventWinners(winners)} earned **${points} point${points === 1 ? "" : "s"}${winners.length > 1 ? " each" : ""}**!`
    );
  } else {
    lines.push(responseCount ? "❌ Nobody answered correctly in time." : "No answers were submitted.");
  }
  const footer = [`Responses: **${responseCount}**`];
  if (question.source) {
    const { name, url, license } = question.source;
    const reference = url ? `[${name}](${url})` : name;
    footer.push(`Source: ${reference}${license === "CC BY-SA 4.0" ? " (adapted; [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/))." : "."}`);
  }
  return eventCard({
    title: `❓ ${triviaTitle(question)} — ended`,
    accent: awardFailed ? EVENT_ACCENTS.error : EVENT_ACCENTS.trivia,
    body: lines.join("\n"),
    footer: footer.join("\n"),
    actions: token ? [buildButtons({ token, disabled: true, answerIndex: question.answerIndex })] : [],
  });
}

async function finishTrivia(state) {
  if (!state || state.finished) return;
  state.finished = true;
  clearTimer(state.expireTimer, `trivia:${state.guildId}:expire`);

  const winners = [...state.answers.entries()]
    .filter(([, answer]) => answer.choiceIndex === state.question.answerIndex)
    .map(([userId, answer]) => ({ userId, displayName: answer.displayName }));

  let awardFailed = false;
  try {
    await addScores({
      guildId: state.guildId,
      winners,
      points: pointsForDifficulty(state.question.difficulty),
    });
  } catch (err) {
    awardFailed = true;
    logger.error("trivia.score.failed", { guildId: state.guildId, error: logger.serializeError(err) });
  }

  try {
    await state.message.edit(renderResult({
      question: state.question,
      winners,
      responseCount: state.answers.size,
      awardFailed,
      token: state.token,
    }));
  } catch (err) {
    logger.warn("trivia.result_edit.failed", { guildId: state.guildId, error: logger.serializeError(err) });
  } finally {
    if (activeByGuild.get(String(state.guildId)) === state) activeByGuild.delete(String(state.guildId));
    state.releaseGame?.();
  }

  if (!winners.length && !awardFailed) {
    startTimeout({
      label: `trivia:${state.guildId}:delete_unwon`,
      ms: UNWON_RESULT_DELETE_DELAY_MS,
      fn: async () => {
        try {
          await state.message.delete?.();
        } catch (err) {
          logger.warn("trivia.unwon_delete.failed", { guildId: state.guildId, error: logger.serializeError(err) });
        }
      },
    });
  }
}

async function rescheduleTrivia(setting, nowMs = Date.now()) {
  return updateSettings({
    guildId: setting.guildId,
    patch: { nextRunAtMs: nextGameRunAtMs(setting, { nowMs }) },
    updatedBy: setting.updatedBy || "scheduler",
  });
}

async function postTrivia(setting, overrides = {}, { scheduled = false } = {}) {
  const guildId = String(setting.guildId);
  if (!clientRef) return { ok: false, reason: "missing_client" };
  const result = await requestGameStart({
    guildId, gameId: "trivia",
    isActive: () => activeByGuild.has(guildId),
    start: async ({ release, queued }) => {
      let current = setting;
      if (queued) {
        const latest = await getSettings({ guildId });
        if (!latest || (scheduled && !latest.enabled)) return { ok: false, reason: "disabled" };
        current = { ...latest, channelId: latest.channelId || setting.channelId, updatedBy: setting.updatedBy };
      }
      return postTriviaNow(current, overrides, release);
    },
    onQueuedFailure: async () => {
      const latest = await getSettings({ guildId });
      if (latest?.enabled) await rescheduleTrivia(latest);
    },
  });
  if (scheduled && result.reason === "queue_full") await rescheduleTrivia(setting);
  return result;
}

async function postTriviaNow(setting, overrides, releaseGame) {
  const guildId = String(setting.guildId);
  if (!clientRef) return { ok: false, reason: "missing_client" };
  if (activeByGuild.has(guildId) || postingByGuild.has(guildId)) return { ok: false, reason: "already_active" };
  // Acquire before the first await so manual and scheduled starts cannot race.
  postingByGuild.add(guildId);
  try {
    const memory = getHistoryMemory();
    const { recentIds, pendingHistory } = memory.get(guildId);
    let history;
    try {
      history = mergeQuestionHistory(await loadTriviaQuestionHistory(guildId), pendingHistory);
    } catch (err) {
      logger.error("trivia.history_load.failed", { guildId, error: logger.serializeError(err) });
      return { ok: false, reason: "history_unavailable" };
    }

    const category = CATEGORIES.has(overrides.category) ? overrides.category : setting.category;
    const difficulty = DIFFICULTIES.has(overrides.difficulty) ? overrides.difficulty : setting.difficulty;
    const question = resolveQuestionSelection({
      category, difficulty, recentIds, history,
    });
    if (!question) return { ok: false, reason: "no_question" };

    const channel = await clientRef.channels.fetch(setting.channelId).catch(() => null);
    if (!channel?.isTextBased?.() || typeof channel.send !== "function") {
      return { ok: false, reason: "invalid_channel" };
    }

    const durationSeconds = Math.max(
      MIN_DURATION_SECONDS,
      Math.min(MAX_DURATION_SECONDS, Number(setting.durationSeconds || DEFAULT_DURATION_SECONDS))
    );
    const endsAtMs = Date.now() + durationSeconds * 1000;
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    let message;
    try {
      message = await channel.send(renderQuestion(question, endsAtMs, { token }));
    } catch (err) {
      logger.warn("trivia.send.failed", { guildId, error: logger.serializeError(err) });
      return { ok: false, reason: "send_failed" };
    }

    // A public post consumes the question even if nobody answers or persistence
    // fails. Retain the timestamp locally before awaiting the durable write.
    const askedAtMs = Date.now();
    memory.recordShown({ guildId, questionId: question.id, askedAtMs });

    const state = {
      guildId,
      channelId: String(setting.channelId),
      token,
      question,
      answers: new Map(),
      message,
      endsAtMs,
      expireTimer: null,
      finished: false,
      releaseGame,
    };
    state.expireTimer = startTimeout({
      label: `trivia:${guildId}:expire`,
      ms: durationSeconds * 1000,
      fn: () => void finishTrivia(state),
    });
    activeByGuild.set(guildId, state);

    try {
      await recordTriviaQuestionShown({ guildId, questionId: question.id, askedAtMs });
      memory.markSaved(guildId, question.id, askedAtMs);
    } catch (err) {
      logger.error("trivia.history_record.failed", { guildId, questionId: question.id, error: logger.serializeError(err) });
    }

    try {
      await rescheduleTrivia(setting);
    } catch (error) {
      logger.error("trivia.next_schedule.failed", { guildId, error: logger.serializeError(error) });
    }
    return { ok: true, question };
  } finally {
    postingByGuild.delete(guildId);
  }
}

async function schedulerTick() {
  if (tickInFlight) return;
  tickInFlight = true;
  // Retention also runs when automatic rounds are disabled, without delaying a round.
  void pruneHistoryIfDue();
  try {
    const nowMs = Date.now();
    const settings = await listDueSettings(nowMs);
    for (const setting of settings) {
      // eslint-disable-next-line no-await-in-loop
      const result = await postTrivia(setting, {}, { scheduled: true });
      if (!result.ok && !["already_active", "queued", "queue_full"].includes(result.reason)) {
        // eslint-disable-next-line no-await-in-loop
        await rescheduleTrivia(setting, nowMs);
      }
    }
  } finally {
    tickInFlight = false;
  }
}

function runSchedulerTick() {
  void schedulerTick().catch((err) => {
    logger.error("trivia.scheduler.failed", { error: logger.serializeError(err) });
  });
}

function startScheduler(context = {}) {
  if (context.client) clientRef = context.client;
  if (schedulerBooted) return;
  schedulerBooted = true;
  schedulerTimer = startInterval({ label: "trivia:scheduler", ms: SCHEDULER_TICK_MS, fn: runSchedulerTick });
  startupTimer = startTimeout({ label: "trivia:startup", ms: STARTUP_DELAY_MS, fn: runSchedulerTick });
}

function stopScheduler() {
  schedulerBooted = false;
  clearTimer(schedulerTimer, "trivia:scheduler");
  clearTimer(startupTimer, "trivia:startup");
  schedulerTimer = null;
  startupTimer = null;
  for (const state of activeByGuild.values()) {
    clearTimer(state.expireTimer, `trivia:${state.guildId}:expire`);
  }
  activeByGuild.clear();
  clearGameRequests("trivia");
}

function commandPrefix(cmd) {
  return String(cmd || "!").startsWith("?") ? "?" : "!";
}

function helpText(prefix) {
  return [
    "**Trivia Commands**",
    `• \`${prefix}trivia help\``,
    `• \`${prefix}trivia leaderboard [limit]\` (shortcut: \`${prefix}trivia lb [limit]\`)`,
    "",
    "**Admin/Privileged**",
    `• \`${prefix}trivia status\``,
    `• \`${prefix}trivia config channel <#channel|channel_id>\``,
    `• \`${prefix}trivia config enabled <on|off> [delay]\``,
    `• \`${prefix}trivia config cadence <minimum> [maximum]\``,
    `• \`${prefix}trivia config duration <30s>\``,
    `• \`${prefix}trivia config category <all|pokemon|tppc>\``,
    `• \`${prefix}trivia config difficulty <all|easy|medium|hard>\``,
    `• \`${prefix}trivia run now [category] [difficulty]\``,
    `• \`${prefix}trivia reset scores\``,
    "",
    "Easy questions award 1 point. Medium and hard questions award 2 points.",
    "Every correct participant within the answer window earns points in their wallet.",
    "Resetting trivia scores affects only the leaderboard; wallet points stay unchanged.",
    "Your first answer is final. The default answer window is 30 seconds.",
  ].join("\n");
}

async function handleStatus(message) {
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  const settings = await getSettings({ guildId: message.guildId });
  const nextRun = settings.enabled && settings.nextRunAtMs
    ? `<t:${Math.floor(settings.nextRunAtMs / 1000)}:R>`
    : "Not scheduled";
  await message.reply([
    "**Trivia Status**",
    `Enabled: **${settings.enabled ? "Yes" : "No"}**`,
    `Channel: ${settings.channelId ? `<#${settings.channelId}>` : "Not set"}`,
    `Cadence: **${formatGameCadence(settings)}**`,
    `Answer Window: **${settings.durationSeconds}s**`,
    `Category: **${settings.category}**`,
    `Difficulty: **${settings.difficulty}**`,
    `Next Run: **${nextRun}**`,
    `Active Question: **${activeByGuild.has(String(message.guildId)) ? "Yes" : "No"}**`,
    `Queued: **${getGameQueueState(message.guildId).queuedGameId === "trivia" ? "Yes" : "No"}**`,
  ].join("\n"));
}

async function handleLeaderboard(message, tokens) {
  const limit = Math.min(MAX_LEADERBOARD_LIMIT, parsePositiveInt(tokens[0]) || 10);
  const rows = await listScores({ guildId: message.guildId, limit });
  await message.reply(buildLeaderboardReply({
    title: "Trivia leaderboard",
    leaderboardType: "trivia",
    rows: rows.map(row => ({ userId: row.user_id, name: row.display_name, value: row.score })),
    unit: "points",
    emptyText: "No trivia scores yet.",
    footer: "Game scores · This server",
  }));
}

async function handleConfig(message, tokens, prefix) {
  const field = String(tokens.shift() || "show").toLowerCase();
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  if (field === "show") return handleStatus(message);

  if (field === "channel") {
    const channelId = parseChannelId(tokens[0]);
    if (!channelId) return message.reply(`Usage: \`${prefix}trivia config channel <#channel|channel_id>\``);
    await updateSettings({ guildId: message.guildId, patch: { channelId }, updatedBy: message.author?.id });
    await message.reply(`Trivia channel set to <#${channelId}>.`);
    return;
  }

  if (field === "enabled") {
    const parsed = parseGameEnabled(tokens);
    if (!parsed) return message.reply(`Usage: \`${prefix}trivia config enabled <on|off> [delay]\`, e.g. \`on 1h\`.`);
    const { enabled, delayMs } = parsed;
    await updateSettings({
      guildId: message.guildId,
      patch: { enabled: enabled ? 1 : 0, nextRunAtMs: enabled ? Date.now() + delayMs : 0 },
      updatedBy: message.author?.id,
    });
    cancelQueuedGame({ guildId: message.guildId, gameId: "trivia" });
    await message.reply(`Trivia is now **${enabled ? "enabled" : "disabled"}**.`);
    if (enabled && delayMs === 0) runSchedulerTick();
    return;
  }

  if (field === "cadence") {
    const cadence = parseGameCadence(tokens);
    if (!cadence) {
      return message.reply("Cadence must be between 5 minutes and 7 days. Use `3h` for fixed timing or `2h 4h` for a random range.");
    }
    const current = await getSettings({ guildId: message.guildId });
    const patch = { ...cadence };
    if (current.enabled) patch.nextRunAtMs = nextGameRunAtMs(cadence);
    await updateSettings({ guildId: message.guildId, patch, updatedBy: message.author?.id });
    if (current.enabled) cancelQueuedGame({ guildId: message.guildId, gameId: "trivia" });
    await message.reply(`Trivia cadence set to **${formatGameCadence(cadence)}**.`);
    return;
  }

  if (field === "duration") {
    const seconds = parseSeconds(tokens.join(" "));
    if (!seconds || seconds < MIN_DURATION_SECONDS || seconds > MAX_DURATION_SECONDS) {
      return message.reply("Duration must be between 10 and 120 seconds.");
    }
    await updateSettings({ guildId: message.guildId, patch: { durationSeconds: seconds }, updatedBy: message.author?.id });
    await message.reply(`Trivia answer window set to **${seconds}s**.`);
    return;
  }

  if (field === "category") {
    const category = String(tokens[0] || "").toLowerCase();
    if (!CATEGORIES.has(category)) return message.reply("Category must be `all`, `pokemon`, or `tppc`.");
    await updateSettings({ guildId: message.guildId, patch: { category }, updatedBy: message.author?.id });
    await message.reply(`Trivia category set to **${category}**.`);
    return;
  }

  if (field === "difficulty") {
    const difficulty = String(tokens[0] || "").toLowerCase();
    if (!DIFFICULTIES.has(difficulty)) return message.reply("Difficulty must be `all`, `easy`, `medium`, or `hard`.");
    await updateSettings({ guildId: message.guildId, patch: { difficulty }, updatedBy: message.author?.id });
    await message.reply(`Trivia difficulty set to **${difficulty}**.`);
    return;
  }

  await message.reply(`Unknown config field. Try \`${prefix}trivia help\`.`);
}

function parseRunOverrides(tokens) {
  let category = null;
  let difficulty = null;
  for (const token of tokens.map((item) => String(item).toLowerCase())) {
    if (token === "all") {
      if (category == null) category = token;
      else if (difficulty == null) difficulty = token;
      else return { ok: false };
    } else if (CATEGORIES.has(token) && category == null) {
      category = token;
    } else if (DIFFICULTIES.has(token) && difficulty == null) {
      difficulty = token;
    } else {
      return { ok: false };
    }
  }
  return { ok: true, category, difficulty };
}

async function handleRunNow(message, tokens, prefix) {
  const overrides = parseRunOverrides(tokens);
  if (!overrides.ok) {
    await message.reply(`Usage: \`${prefix}trivia run now [all|pokemon|tppc] [all|easy|medium|hard]\``);
    return;
  }
  await ensureSettings({ guildId: message.guildId, channelId: message.channelId, updatedBy: message.author?.id });
  const settings = await getSettings({ guildId: message.guildId });
  const result = await postTrivia(
    { ...settings, channelId: settings.channelId || message.channelId, updatedBy: message.author?.id },
    overrides
  );
  if (result.ok) return;
  const messages = {
    already_active: "A trivia question is already active.",
    invalid_channel: "The configured trivia channel is unavailable.",
    no_question: "No trivia question matched that category and difficulty.",
    history_unavailable: "Trivia question history is unavailable. Please try again later.",
    send_failed: "Discord rejected the trivia message. Check the bot's channel permissions.",
    queued: "Trivia is queued. It will start 30 seconds after the current game ends.",
    queue_full: "Skipped this trivia round: another game is active and one game is already queued.",
  };
  await message.reply(messages[result.reason] || `Could not start trivia (${result.reason || "unknown error"}).`);
}

export function registerTriviaScheduler() {
  registerScheduler("trivia", startScheduler, stopScheduler);
}

export function registerTrivia(register) {
  register.listener?.(({ message }) => {
    if (message?.client && !clientRef) clientRef = message.client;
  });

  register.component("trivia:answer:", async ({ interaction }) => {
    if (!interaction.isButton?.() || !interaction.guildId) return;
    const parts = String(interaction.customId || "").split(":");
    const token = parts[2];
    const choiceIndex = Number(parts[3]);
    const state = activeByGuild.get(String(interaction.guildId));
    if (!state || state.token !== token || state.finished || Date.now() >= state.endsAtMs) {
      await interaction.reply({ content: "This trivia question has ended.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex > 3) return;

    const userId = String(interaction.user?.id || "");
    const existingAnswer = state.answers.get(userId);
    if (existingAnswer) {
      await interaction.reply({
        content: `Your answer is locked: **${LETTERS[existingAnswer.choiceIndex]}**. You cannot change it.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const displayName = interaction.member?.displayName || interaction.user?.globalName || interaction.user?.username || userId;
    state.answers.set(userId, { choiceIndex, displayName: String(displayName) });
    await interaction.reply({
      content: `Answer recorded: **${LETTERS[choiceIndex]}**. Your answer is final.`,
      flags: MessageFlags.Ephemeral,
    });
  });

  register.expose({
    logicalId: "trivia.main",
    name: "trivia",
    handler: async ({ message, rest, cmd }) => {
      if (!message?.guildId) return;
      if (message.client && !clientRef) clientRef = message.client;
      const prefix = commandPrefix(cmd);
      const tokens = tokenizeArgs(rest);
      const sub = String(tokens.shift() || "help").toLowerCase();

      if (sub === "help") return message.reply(helpText(prefix));
      if (sub === "status") {
        if (!isAdminOrPrivileged(message)) return message.reply("Trivia status is restricted to admins and privileged users.");
        return handleStatus(message);
      }
      if (sub === "leaderboard" || sub === "lb") return handleLeaderboard(message, tokens);

      if (!isAdminOrPrivileged(message)) {
        await message.reply("You do not have permission to manage trivia.");
        return;
      }
      if (sub === "config") return handleConfig(message, tokens, prefix);
      if (sub === "run") {
        if (String(tokens.shift() || "").toLowerCase() !== "now") {
          return message.reply(`Usage: \`${prefix}trivia run now [category] [difficulty]\``);
        }
        return handleRunNow(message, tokens, prefix);
      }
      if (sub === "reset") {
        if (String(tokens.shift() || "").toLowerCase() !== "scores") {
          return message.reply(`Usage: \`${prefix}trivia reset scores\``);
        }
        const count = await resetScores(message.guildId);
        await message.reply(`Reset trivia scores for **${count}** player(s). Wallet points are unchanged.`);
        return;
      }
      await message.reply(helpText(prefix));
    },
    help: "!trivia — scheduled Pokemon and TPPC trivia",
    opts: { helpTier: "normal" },
  });
}

export const __testables = {
  pointsForDifficulty,
  normalizeQuestion,
  randomizeChoices,
  loadCuratedQuestions,
  availableQuestions,
  questionCandidates,
  mergeQuestionHistory,
  pruneHistoryIfDue,
  buildPokemonQuestion,
  resolveQuestionSelection,
  postTrivia,
  schedulerTick,
  stopScheduler,
  parseRunOverrides,
  renderQuestion,
  renderResult,
};
