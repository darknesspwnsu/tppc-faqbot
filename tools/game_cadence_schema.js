export const GAME_CADENCE_SETTINGS_TABLES = Object.freeze([
  "trivia_settings", "loot_settings", "pokemon_scramble_settings",
]);

// CREATE TABLE IF NOT EXISTS leaves installed settings tables unchanged.
// A NULL maximum preserves every existing fixed cadence without rewriting rows.
export async function ensureGameCadenceColumns(db) {
  for (const table of GAME_CADENCE_SETTINGS_TABLES) {
    const [rows] = await db.execute(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
         AND COLUMN_NAME = 'cadence_max_minutes'`,
      [table]
    );
    if (Number(rows?.[0]?.total || 0) > 0) continue;
    try {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN cadence_max_minutes INT UNSIGNED NULL AFTER cadence_minutes`);
    } catch (error) {
      // Two processes can both observe a missing column during initialization.
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
}
