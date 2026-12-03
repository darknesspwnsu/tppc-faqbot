import { getDb } from "../db.js";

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

export async function loadTriviaQuestionHistory(guildId) {
  validateId(guildId, "guildId", 32);
  const [rows] = await getDb().execute(
    `SELECT question_id, last_asked_at_ms
     FROM trivia_question_history
     WHERE guild_id = ?`,
    [guildId]
  );
  const history = new Map();
  // Keep older entries so exhausted pools can fall back to the oldest question.
  for (const row of rows || []) {
    const askedAtMs = Number(row.last_asked_at_ms);
    validateTimestamp(askedAtMs);
    history.set(String(row.question_id), askedAtMs);
  }
  return history;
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
