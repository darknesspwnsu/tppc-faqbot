export const TRIVIA_HISTORY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS trivia_question_history (
    guild_id VARCHAR(32) NOT NULL,
    question_id VARCHAR(128) NOT NULL,
    last_asked_at_ms BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (guild_id, question_id)
  )`,
];
