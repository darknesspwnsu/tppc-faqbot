import { describe, expect, it, vi } from "vitest";
import { ensureRewardScoreStorage } from "../../tools/points_schema.js";

const scoreTables = ["loot_scores", "trivia_scores", "pokemon_scramble_scores"];

function metadataDatabase(initial) {
  const metadata = structuredClone(initial);
  const execute = vi.fn(async (sql) => {
    if (sql.includes("FROM information_schema.TABLES")) {
      return [Object.entries(metadata).map(([table_name, storage]) => ({ table_name, ...storage }))];
    }
    if (sql.includes("FROM information_schema.COLUMNS")) {
      return [Object.entries(metadata).filter(([, storage]) => storage.legacyColumns)
        .map(([table_name]) => ({ table_name }))];
    }
    const match = /^ALTER TABLE (\S+) (.+)$/.exec(sql);
    if (!match || !metadata[match[1]]) throw new Error(`Unexpected statement: ${sql}`);
    const storage = metadata[match[1]];
    if (match[2].includes("ENGINE=InnoDB")) storage.engine = "InnoDB";
    if (match[2].includes("CONVERT TO CHARACTER SET utf8mb4")) {
      storage.table_collation = "utf8mb4_unicode_ci";
      storage.legacyColumns = false;
    }
    return [{}];
  });
  return { execute, metadata, alterations: () => execute.mock.calls.filter(([sql]) => sql.startsWith("ALTER TABLE")).map(([sql]) => sql) };
}

function storageForAll(overrides = {}) {
  return Object.fromEntries(scoreTables.map(table => [table, {
    engine: "InnoDB", table_collation: "utf8mb4_unicode_ci", legacyColumns: false, ...overrides,
  }]));
}

describe("reward score storage migration", () => {
  it("leaves healthy utf8mb4/InnoDB tables untouched", async () => {
    const db = metadataDatabase(storageForAll());
    db.metadata.trivia_scores.engine = "INNODB";
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toEqual([]);
    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(db.execute.mock.calls.every(([sql]) => sql.includes("TABLE_SCHEMA = DATABASE()"))).toBe(true);
  });

  it("converts all legacy latin1/MyISAM source tables to utf8mb4 and InnoDB", async () => {
    const db = metadataDatabase(storageForAll({ engine: "MyISAM", table_collation: "latin1_swedish_ci", legacyColumns: true }));
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toEqual(scoreTables.map(table =>
      `ALTER TABLE ${table} ENGINE=InnoDB, CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`));
    expect(db.metadata).toEqual(storageForAll());
  });

  it("converts legacy utf8mb3 columns even when the table default is already utf8mb4", async () => {
    const db = metadataDatabase(storageForAll());
    db.metadata.trivia_scores.legacyColumns = true;
    await ensureRewardScoreStorage(db);
    expect(db.execute.mock.calls[1][0]).toContain("CHARACTER_SET_NAME <> 'utf8mb4'");
    expect(db.alterations()).toEqual([
      "ALTER TABLE trivia_scores CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    ]);
    expect(db.metadata.trivia_scores).toEqual(storageForAll().trivia_scores);
  });

  it("converts the storage engine without changing an existing utf8mb4 collation", async () => {
    const db = metadataDatabase(storageForAll());
    db.metadata.loot_scores = { engine: "MyISAM", table_collation: "utf8mb4_general_ci", legacyColumns: false };
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toEqual(["ALTER TABLE loot_scores ENGINE=InnoDB"]);
    expect(db.metadata.loot_scores).toEqual({ engine: "InnoDB", table_collation: "utf8mb4_general_ci", legacyColumns: false });
  });

  it("never alters unexpected table names returned by metadata queries", async () => {
    const unexpected = ["user_ids", "loot_scores; DROP TABLE points_wallets"];
    const metadata = storageForAll();
    for (const table of unexpected) metadata[table] = { engine: "MyISAM", table_collation: "latin1_swedish_ci", legacyColumns: true };
    const db = metadataDatabase(metadata);
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toEqual([]);
    for (const [sql] of db.execute.mock.calls) {
      expect(sql).toContain("TABLE_NAME IN ('loot_scores', 'trivia_scores', 'pokemon_scramble_scores')");
      for (const table of unexpected) expect(sql).not.toContain(table);
    }
  });

  it("does not repeat ALTER statements after the repaired metadata is rechecked", async () => {
    const db = metadataDatabase(storageForAll({ engine: "MyISAM", table_collation: "latin1_swedish_ci", legacyColumns: true }));
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toHaveLength(3);
    db.execute.mockClear();
    await ensureRewardScoreStorage(db);
    expect(db.alterations()).toEqual([]);
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it("propagates migration failures instead of continuing with unsafe source storage", async () => {
    const failure = new Error("ALTER TABLE denied");
    const execute = vi.fn()
      .mockResolvedValueOnce([[{ table_name: "loot_scores", engine: "MyISAM", table_collation: "latin1_swedish_ci" }]])
      .mockResolvedValueOnce([[{ table_name: "loot_scores" }]])
      .mockRejectedValueOnce(failure);
    await expect(ensureRewardScoreStorage({ execute })).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledTimes(3);
  });
});
