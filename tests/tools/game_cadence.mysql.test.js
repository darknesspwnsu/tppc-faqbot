import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import { ensureGameCadenceColumns, GAME_CADENCE_SETTINGS_TABLES } from "../../tools/game_cadence_schema.js";

const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guildId = "game_cadence_schema_test";

describe.skipIf(!enabled)("game cadence schema with MySQL", () => {
  let db;
  let initialized = false;

  async function cleanup() {
    for (const table of GAME_CADENCE_SETTINGS_TABLES) {
      await db.execute(`DELETE FROM ${table} WHERE guild_id = ?`, [guildId]);
    }
  }

  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated DB_NAME ending in _test.");
    db = getDb();
    await initDb();
    initialized = true;
    await cleanup();
  }, 30_000);

  afterAll(async () => {
    if (!db) return;
    try {
      if (initialized) {
        await ensureGameCadenceColumns(db);
        await cleanup();
      }
    } finally {
      await db.end();
    }
  });

  it("creates nullable unsigned maximums for new installations", async () => {
    const [rows] = await db.execute(
      `SELECT TABLE_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?, ?)
         AND COLUMN_NAME = 'cadence_max_minutes'`,
      [...GAME_CADENCE_SETTINGS_TABLES]
    );
    expect(rows.map(row => row.TABLE_NAME).sort()).toEqual([...GAME_CADENCE_SETTINGS_TABLES].sort());
    for (const row of rows) {
      expect(row.DATA_TYPE).toBe("int");
      expect(row.COLUMN_TYPE).toContain("unsigned");
      expect(row.IS_NULLABLE).toBe("YES");
      expect(row.COLUMN_DEFAULT).toBeNull();
    }
  });

  it("migrates old tables repeatedly while preserving all existing fixed cadences", async () => {
    for (const [index, table] of GAME_CADENCE_SETTINGS_TABLES.entries()) {
      await db.execute(`ALTER TABLE ${table} DROP COLUMN cadence_max_minutes`);
      await db.execute(`INSERT INTO ${table} (guild_id, enabled, cadence_minutes, next_run_at_ms) VALUES (?, ?, ?, ?)`,
        [guildId, 1, 90 + index, 1_700_000_000_000 + index]);
    }
    await ensureGameCadenceColumns(db);
    await ensureGameCadenceColumns(db);
    // Exercise the production initialization path after a restart as well.
    await initDb();
    for (const [index, table] of GAME_CADENCE_SETTINGS_TABLES.entries()) {
      const [rows] = await db.execute(
        `SELECT enabled, cadence_minutes, cadence_max_minutes, next_run_at_ms FROM ${table} WHERE guild_id = ?`, [guildId]
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].enabled)).toBe(1);
      expect(Number(rows[0].cadence_minutes)).toBe(90 + index);
      expect(rows[0].cadence_max_minutes).toBeNull();
      expect(Number(rows[0].next_run_at_ms)).toBe(1_700_000_000_000 + index);
    }
  }, 30_000);
});
