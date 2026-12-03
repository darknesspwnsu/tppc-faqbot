import { getDb } from "../db.js";
import { TRIVIA_QUESTION_COOLDOWN_MS } from "../configs/trivia.js";

export const TRIVIA_HISTORY_PRUNE_BATCH_SIZE = 1000;

function validateId(value, name, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new TypeError(`${name} must be a non-empty string of at most ${maxLength} characters.`);
  }
}

function validateTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("Trivia question timestamps must be non-negative safe integers.");
  }
}

export async function loadTriviaQuestionHistory(guildId, { nowMs = Date.now() } = {}) {
  validateId(guildId, "guildId", 32);
  validateTimestamp(nowMs);
  const [rows] = await getDb().execute(
    `SELECT question_id, last_asked_at_ms
     FROM trivia_question_history
     WHERE guild_id = ? AND last_asked_at_ms > ?`,
    [guildId, nowMs - TRIVIA_QUESTION_COOLDOWN_MS]
  );
  const history = new Map();
  // Only the cooldown window matters. Once older questions are eligible again,
  // their exact timestamp is unnecessary even for the exhausted-pool fallback.
  for (const row of rows || []) {
    const askedAtMs = Number(row.last_asked_at_ms);
    validateTimestamp(askedAtMs);
    history.set(String(row.question_id), askedAtMs);
  }
  return history;
}

export async function pruneExpiredTriviaQuestionHistory({
  nowMs = Date.now(), limit = TRIVIA_HISTORY_PRUNE_BATCH_SIZE,
} = {}) {
  validateTimestamp(nowMs);
  if (!Number.isInteger(limit) || limit < 1 || limit > TRIVIA_HISTORY_PRUNE_BATCH_SIZE) {
    throw new RangeError(`Trivia history cleanup batches must contain 1–${TRIVIA_HISTORY_PRUNE_BATCH_SIZE} rows.`);
  }
  // MySQL 8.0.27 rejects mysql2's numeric LIMIT binding; this integer is validated above.
  const [result] = await getDb().execute(
    `DELETE FROM trivia_question_history
     WHERE last_asked_at_ms <= ?
     ORDER BY last_asked_at_ms
     LIMIT ${limit}`,
    [nowMs - TRIVIA_QUESTION_COOLDOWN_MS]
  );
  return Number(result?.affectedRows || 0);
}

export async function recordTriviaQuestionShown({ guildId, questionId, askedAtMs } = {}) {
  validateId(guildId, "guildId", 32);
  validateId(questionId, "questionId", 128);
  validateTimestamp(askedAtMs);
  await getDb().execute(
    `INSERT INTO trivia_question_history (guild_id, question_id, last_asked_at_ms)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE
       last_asked_at_ms = GREATEST(last_asked_at_ms, VALUES(last_asked_at_ms))`,
    [guildId, questionId, askedAtMs]
  );
}
