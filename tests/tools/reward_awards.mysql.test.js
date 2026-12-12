import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import "dotenv/config";

const fixture = vi.hoisted(() => ({ pool: null }));
vi.mock("../../db.js", () => ({ getDb: () => fixture.pool }));

import { getDb } from "../../db.js";
import { awardPoints, SCORE_TABLES } from "../../tools/points_store.js";
import { ensureRewardScoreStorage, POINTS_SCHEMA, RICHARD_ROLE_SCHEMA } from "../../tools/points_schema.js";

// Explicit opt-in: this suite owns its tables in an EMPTY dedicated *_test DB.
// It never connects to Discord or runs the bot, and refuses pre-existing tables.
const enabled = process.env.REWARDS_TEST_MYSQL === "1";
const tables = [...Object.values(SCORE_TABLES), "points_wallets", "richard_role_settings"];
const guildId = "reward_regression";
const winners = [
  { userId: "01", displayName: "Commander MatTR" },
  { userId: "02", displayName: "Vecna" },
  { userId: "03", displayName: "Mightnare" },
  { userId: "04", displayName: "ᶠₐᶜₑ" },
];

describe.skipIf(!enabled)("Unicode and multiple-winner rewards with MySQL", () => {
  let ownsTables = false;

  function createPool() {
    return mysql.createPool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD || "",
      database: process.env.DB_NAME,
      charset: "utf8mb4",
      connectionLimit: 2,
    });
  }

  async function dropTables() {
    for (const table of tables) await getDb().execute(`DROP TABLE IF EXISTS ${table}`);
  }

  async function snapshot(source) {
    const [scores] = await getDb().execute(`SELECT user_id, display_name, score
      FROM ${SCORE_TABLES[source]} WHERE guild_id = ? ORDER BY user_id`, [guildId]);
    const [wallets] = await getDb().execute(`SELECT user_id, balance
      FROM points_wallets WHERE guild_id = ? ORDER BY user_id`, [guildId]);
    return {
      scores: scores.map(row => ({ ...row, score: Number(row.score) })),
      wallets: wallets.map(row => ({ ...row, balance: Number(row.balance) })),
    };
  }

  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use an empty dedicated DB_NAME ending in _test.");
    fixture.pool = createPool();
    try {
      const [existing] = await getDb().execute(`SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()`);
      if (existing.length) throw new Error("Reward regressions require an empty dedicated test database; existing tables were left untouched.");
      ownsTables = true;
    } catch (error) {
      await getDb().end();
      throw error;
    }
  });

  beforeEach(async () => {
    // A new pool also models startup repair before any award is prepared. Old
    // MySQL versions can cache parameter collations across DROP/CREATE TABLE.
    await getDb().end();
    fixture.pool = createPool();
    await dropTables();
    await getDb().execute(POINTS_SCHEMA[0]);
    await getDb().execute(RICHARD_ROLE_SCHEMA);
    for (const table of Object.values(SCORE_TABLES)) {
      await getDb().execute(`CREATE TABLE ${table} (
        guild_id VARCHAR(32) NOT NULL,
        user_id VARCHAR(32) NOT NULL,
        display_name VARCHAR(128) NOT NULL,
        score INT UNSIGNED NOT NULL DEFAULT 0,
        last_win_at_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=latin1`);
    }
  });

  afterAll(async () => {
    if (ownsTables) {
      await dropTables();
      await getDb().end();
    }
  });

  it("saves four ordinary names across repeated rounds before any charset repair", async () => {
    const asciiWinners = winners.map((winner, index) => ({ ...winner,
      displayName: index === 3 ? "face" : winner.displayName }));
    for (let round = 0; round < 2; round += 1) {
      await awardPoints({ guildId, source: "loot", winners: asciiWinners });
    }
    expect(await snapshot("loot")).toEqual({
      scores: asciiWinners.map(winner => ({ user_id: winner.userId, display_name: winner.displayName, score: 2 })),
      wallets: asciiWinners.map(winner => ({ user_id: winner.userId, balance: 2 })),
    });
  });

  it.each(["loot", "trivia"])("reproduces the styled-name failure for a single %s winner in a legacy table", async source => {
    await expect(awardPoints({ guildId, source, winners: [winners[3]] }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^ER_(TRUNCATED_WRONG_VALUE_FOR_FIELD|IMPOSSIBLE_STRING_CONVERSION)$/) });
    expect(await snapshot(source)).toEqual({ scores: [], wallets: [] });
  });

  it.each(["loot", "trivia"])("rolls back all four %s winners when the last name cannot be encoded", async source => {
    await expect(awardPoints({ guildId, source, winners }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^ER_(TRUNCATED_WRONG_VALUE_FOR_FIELD|IMPOSSIBLE_STRING_CONVERSION)$/) });
    expect(await snapshot(source)).toEqual({ scores: [], wallets: [] });
  });

  it.each(Object.keys(SCORE_TABLES))("preserves all names and exact %s credits across repaired repeated awards", async source => {
    await ensureRewardScoreStorage(getDb());
    const points = source === "trivia" ? 2 : 1;
    await awardPoints({ guildId, source, winners: [winners[3]], points });
    for (let round = 0; round < 2; round += 1) {
      await awardPoints({ guildId, source, winners: [...winners, winners[3]], points });
    }
    const total = userId => (userId === "04" ? 3 : 2) * points;
    const expected = {
      scores: winners.map(winner => ({ user_id: winner.userId, display_name: winner.displayName, score: total(winner.userId) })),
      wallets: winners.map(winner => ({ user_id: winner.userId, balance: total(winner.userId) })),
    };
    expect(await snapshot(source)).toEqual(expected);
    await ensureRewardScoreStorage(getDb());
    expect(await snapshot(source)).toEqual(expected);
  });

  it("converts legacy MyISAM tables before relying on transactional awards", async () => {
    await getDb().execute("ALTER TABLE loot_scores ENGINE=MyISAM");
    await ensureRewardScoreStorage(getDb());
    const [rows] = await getDb().execute(`SELECT ENGINE, TABLE_COLLATION
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'loot_scores'`);
    expect(rows[0]).toMatchObject({ ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_unicode_ci" });
    await awardPoints({ guildId, source: "loot", winners });
    expect((await snapshot("loot")).wallets).toHaveLength(4);
  });

  it("repairs legacy name columns even when the table default already says utf8mb4", async () => {
    await getDb().execute("ALTER TABLE trivia_scores DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await ensureRewardScoreStorage(getDb());
    await awardPoints({ guildId, source: "trivia", winners, points: 2 });
    expect((await snapshot("trivia")).scores[3]).toMatchObject({ display_name: "ᶠₐᶜₑ", score: 2 });
  });

  it.each(["loot", "trivia"])("keeps every existing %s balance and score unchanged if the last wallet insert fails", async source => {
    await ensureRewardScoreStorage(getDb());
    await awardPoints({ guildId, source, winners, points: 2 });
    const before = await snapshot(source);
    await getDb().query(`CREATE TRIGGER reward_test_wallet_failure
      BEFORE INSERT ON points_wallets FOR EACH ROW
      BEGIN
        IF NEW.user_id = '04' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected last-winner failure';
        END IF;
      END`);
    await expect(awardPoints({ guildId, source, winners }))
      .rejects.toThrow("Injected last-winner failure");
    expect(await snapshot(source)).toEqual(before);
  });

  it("saves a four-byte emoji at the display-name limit after repair", async () => {
    await ensureRewardScoreStorage(getDb());
    const displayName = `${"x".repeat(127)}🦊`;
    await awardPoints({ guildId, source: "scramble", winners: [{ userId: "emoji", displayName }] });
    expect((await snapshot("scramble")).scores).toEqual([
      { user_id: "emoji", display_name: displayName, score: 1 },
    ]);
  });
});
