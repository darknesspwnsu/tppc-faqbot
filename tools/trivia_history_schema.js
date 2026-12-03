export const TRIVIA_HISTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS trivia_question_history (
    guild_id VARCHAR(32) NOT NULL,
    question_id VARCHAR(128) NOT NULL,
    last_asked_at_ms BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (guild_id, question_id),
    KEY trivia_history_last_asked (last_asked_at_ms)
  )`,
];

// CREATE TABLE IF NOT EXISTS does not add indexes to an existing installation.
export async function ensureTriviaHistoryRetentionIndex(db) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS total FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trivia_question_history'
       AND INDEX_NAME = 'trivia_history_last_asked'`
  );
  if (Number(rows?.[0]?.total || 0) > 0) return;
  try {
    await db.execute("ALTER TABLE trivia_question_history ADD INDEX trivia_history_last_asked (last_asked_at_ms)");
  } catch (error) {
    // Another bot process may have initialized this same database concurrently.
    if (error.code !== "ER_DUP_KEYNAME") throw error;
  }
}
