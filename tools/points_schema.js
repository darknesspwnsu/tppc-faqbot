export const RICHARD_ROLE_SCHEMA = `CREATE TABLE IF NOT EXISTS richard_role_settings (
  guild_id VARCHAR(32) NOT NULL PRIMARY KEY,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
  role_id VARCHAR(32) NULL,
  cleanup_role_id VARCHAR(32) NULL,
  holder_id VARCHAR(32) NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  pending TINYINT(1) NOT NULL DEFAULT 0,
  last_error VARCHAR(512) NULL,
  KEY pending_guilds (pending, guild_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export const POINTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS points_wallets (
    guild_id VARCHAR(32) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    balance BIGINT UNSIGNED NOT NULL DEFAULT 0,
    reached_order BIGINT UNSIGNED NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (guild_id, user_id),
    KEY guild_balance (guild_id, balance)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS points_migrations (
    migration_id VARCHAR(64) NOT NULL PRIMARY KEY,
    completed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS points_adjustments (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    guild_id VARCHAR(32) NOT NULL,
    actor_id VARCHAR(32) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    action VARCHAR(20) NOT NULL,
    counterparty_id VARCHAR(32) NULL,
    amount BIGINT UNSIGNED NOT NULL,
    reason VARCHAR(500) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY points_adjustments_member (guild_id, user_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  RICHARD_ROLE_SCHEMA,
];

// Adding these leaves the original updated_at intact for balances predating
// exact commit ordering. DDL is separate so interrupted migrations can resume.
export async function ensureWalletRanking(db) {
  const [columns] = await db.execute(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'points_wallets' AND COLUMN_NAME = 'reached_order'`);
  if (!columns.length) {
    try {
      await db.execute("ALTER TABLE points_wallets ADD COLUMN reached_order BIGINT UNSIGNED NOT NULL DEFAULT 0");
    } catch (err) { if (err.code !== "ER_DUP_FIELDNAME") throw err; }
  }
  const [indexes] = await db.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'points_wallets' AND INDEX_NAME = 'guild_balance'`);
  if (!indexes.length) {
    try {
      await db.execute("ALTER TABLE points_wallets ADD INDEX guild_balance (guild_id, balance)");
    } catch (err) { if (err.code !== "ER_DUP_KEYNAME") throw err; }
  }
}

// Older score tables inherited the database's charset and storage engine.
// Repair them before rewards or the one-time wallet seed can use those tables.
export async function ensureRewardScoreStorage(db) {
  const tables = ["loot_scores", "trivia_scores", "pokemon_scramble_scores"];
  const [storage] = await db.execute(`SELECT TABLE_NAME AS table_name,
      ENGINE AS engine, TABLE_COLLATION AS table_collation
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('loot_scores', 'trivia_scores', 'pokemon_scramble_scores')`);
  const [columns] = await db.execute(`SELECT DISTINCT TABLE_NAME AS table_name
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME IN ('loot_scores', 'trivia_scores', 'pokemon_scramble_scores')
      AND CHARACTER_SET_NAME IS NOT NULL AND CHARACTER_SET_NAME <> 'utf8mb4'`);
  const byTable = new Map((storage || []).map(row => [row.table_name, row]));
  const legacyColumns = new Set((columns || []).map(row => row.table_name));

  for (const table of tables) {
    const current = byTable.get(table);
    if (!current) continue; // initDb creates all three tables before this check.
    const changes = [];
    if (String(current.engine).toLowerCase() !== "innodb") changes.push("ENGINE=InnoDB");
    if (legacyColumns.has(table) || !String(current.table_collation).startsWith("utf8mb4_")) {
      changes.push("CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    }
    // Identifiers come only from the fixed list above. DDL must run outside an
    // awards transaction because MySQL implicitly commits ALTER TABLE.
    if (changes.length) await db.execute(`ALTER TABLE ${table} ${changes.join(", ")}`);
  }
}
