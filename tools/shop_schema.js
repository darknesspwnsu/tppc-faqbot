export const SHOP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS shop_items (
    guild_id VARCHAR(32) NOT NULL,
    item_id VARCHAR(32) NOT NULL,
    role_id VARCHAR(32) NULL,
    name VARCHAR(80) NOT NULL,
    price INT UNSIGNED NOT NULL,
    currency VARCHAR(16) NOT NULL,
    refund_percent INT UNSIGNED NOT NULL DEFAULT 100,
    category VARCHAR(16) NULL DEFAULT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    updated_by VARCHAR(32) NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (guild_id, item_id),
    UNIQUE KEY shop_role (guild_id, role_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS shop_purchases (
    guild_id VARCHAR(32) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    item_id VARCHAR(32) NOT NULL,
    role_id VARCHAR(32) NOT NULL,
    price INT UNSIGNED NOT NULL,
    currency VARCHAR(16) NOT NULL,
    refund_percent INT UNSIGNED NOT NULL,
    state VARCHAR(20) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (guild_id, user_id, item_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS shop_events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    guild_id VARCHAR(32) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    item_id VARCHAR(32) NOT NULL,
    action VARCHAR(20) NOT NULL,
    currency VARCHAR(16) NOT NULL,
    amount INT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS shop_inventory_lots (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    guild_id VARCHAR(32) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    item_id VARCHAR(32) NOT NULL,
    name VARCHAR(80) NOT NULL,
    price INT UNSIGNED NOT NULL,
    refund_percent INT UNSIGNED NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    UNIQUE KEY inventory_terms (guild_id, user_id, item_id, price, refund_percent),
    KEY inventory_listing (guild_id, item_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS shop_inventory_events (
    guild_id VARCHAR(32) NOT NULL,
    request_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(32) NOT NULL,
    actor_id VARCHAR(32) NOT NULL,
    item_id VARCHAR(32) NOT NULL,
    action VARCHAR(16) NOT NULL,
    quantity INT UNSIGNED NOT NULL,
    amount INT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (guild_id, request_id),
    KEY inventory_user_events (guild_id, user_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

export async function ensureOptionalShopRole(db) {
  const [rows] = await db.execute(`SELECT IS_NULLABLE FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shop_items' AND COLUMN_NAME = 'role_id'`);
  if (rows[0]?.IS_NULLABLE === "NO") {
    await db.execute("ALTER TABLE shop_items MODIFY role_id VARCHAR(32) NULL");
  }
}

// Existing listings keep NULL so the catalogue can retain its preset fallback.
export async function ensureShopItemCategoryColumn(db) {
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shop_items'
       AND COLUMN_NAME = 'category'`
  );
  if (Number(rows?.[0]?.total || 0) > 0) return;
  try {
    await db.execute("ALTER TABLE shop_items ADD COLUMN category VARCHAR(16) NULL DEFAULT NULL AFTER refund_percent");
  } catch (error) {
    // Two bot processes can both observe a missing column during startup.
    if (error.code !== "ER_DUP_FIELDNAME") throw error;
  }
}
