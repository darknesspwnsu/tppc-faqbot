import { describe, expect, it, vi } from "vitest";
import { ensureGameCadenceColumns, GAME_CADENCE_SETTINGS_TABLES } from "../../tools/game_cadence_schema.js";

describe("game cadence maximum migration", () => {
  it("migrates only the three existing game settings tables and preserves rows", async () => {
    const existing = new Set(["loot_settings"]);
    const execute = vi.fn(async (sql, params) => {
      if (sql.includes("information_schema.COLUMNS")) return [[{ total: Number(existing.has(params[0])) }]];
      const table = /^ALTER TABLE (\w+)/.exec(sql)[1];
      existing.add(table);
      return [{}];
    });
    await ensureGameCadenceColumns({ execute });
    expect(execute.mock.calls.filter(([sql]) => sql.startsWith("ALTER TABLE")).map(([sql]) => sql)).toEqual([
      "ALTER TABLE trivia_settings ADD COLUMN cadence_max_minutes INT UNSIGNED NULL AFTER cadence_minutes",
      "ALTER TABLE pokemon_scramble_settings ADD COLUMN cadence_max_minutes INT UNSIGNED NULL AFTER cadence_minutes",
    ]);
    expect(GAME_CADENCE_SETTINGS_TABLES).toEqual(["trivia_settings", "loot_settings", "pokemon_scramble_settings"]);
    expect(execute.mock.calls.filter(([sql]) => sql.includes("information_schema.COLUMNS")).map(([, params]) => params))
      .toEqual(GAME_CADENCE_SETTINGS_TABLES.map(table => [table]));

    execute.mockClear();
    await ensureGameCadenceColumns({ execute });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls.every(([sql]) => sql.includes("information_schema.COLUMNS"))).toBe(true);
  });

  it("accepts a concurrent migration of the same column", async () => {
    const execute = vi.fn(async (sql) => {
      if (sql.includes("information_schema.COLUMNS")) return [[{ total: 0 }]];
      throw Object.assign(new Error("Duplicate column"), { code: "ER_DUP_FIELDNAME" });
    });
    await expect(ensureGameCadenceColumns({ execute })).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it("surfaces database failures instead of hiding incomplete migrations", async () => {
    const failure = new Error("access denied");
    const execute = vi.fn().mockResolvedValueOnce([[{ total: 0 }]]).mockRejectedValueOnce(failure);
    await expect(ensureGameCadenceColumns({ execute })).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
