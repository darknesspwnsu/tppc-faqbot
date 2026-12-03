import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import { TRIVIA_QUESTION_COOLDOWN_MS } from "../../configs/trivia.js";
import { ensureTriviaHistoryRetentionIndex, TRIVIA_HISTORY_SCHEMA } from "../../tools/trivia_history_schema.js";
import { loadTriviaQuestionHistory, pruneExpiredTriviaQuestionHistory, recordTriviaQuestionShown } from "../../tools/trivia_history_store.js";

// Explicit opt-in and a dedicated test database are both required.
const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guild = "trivia_history_test_guild";
const otherGuild = "trivia_history_test_other";
const BASE_MS = Date.now() - 60_000;

describe.skipIf(!enabled)("persistent trivia question history with MySQL", () => {
  let db;
  let initialized = false;

  async function cleanup() {
    for (const table of ["trivia_question_history", "trivia_scores"]) {
      await db.execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guild, otherGuild]);
    }
  }

  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated DB_NAME ending in _test.");
    db = getDb();
    await initDb();
    initialized = true;
  }, 30_000);

  beforeEach(cleanup);

  afterAll(async () => {
    if (!db) return;
    try {
      if (initialized) await cleanup();
    } finally {
      await db.end();
    }
  });

  it("can initialize the history schema repeatedly without losing recorded questions", async () => {
    await recordTriviaQuestionShown({ guildId: guild, questionId: "tppc:first", askedAtMs: BASE_MS });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const sql of TRIVIA_HISTORY_SCHEMA) await db.execute(sql);
    }
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["tppc:first", BASE_MS]]));
  });

  it("keeps the newest timestamp while separating guilds and question IDs", async () => {
    const shown = (guildId, questionId, offset) => recordTriviaQuestionShown({ guildId, questionId, askedAtMs: BASE_MS + offset });
    await shown(guild, "pokemon:shared", 200);
    await shown(guild, "pokemon:shared", 100);
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["pokemon:shared", BASE_MS + 200]]));
    await shown(guild, "pokemon:shared", 300);
    await shown(guild, "tppc:distinct", 150);
    await shown(otherGuild, "pokemon:shared", 50);

    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([
      ["pokemon:shared", BASE_MS + 300], ["tppc:distinct", BASE_MS + 150],
    ]));
    expect(await loadTriviaQuestionHistory(otherGuild)).toEqual(new Map([["pokemon:shared", BASE_MS + 50]]));
    const [rows] = await db.execute(
      "SELECT COUNT(*) AS total FROM trivia_question_history WHERE guild_id IN (?, ?)", [guild, otherGuild]
    );
    expect(Number(rows[0].total)).toBe(3);
  });

  it("persists shown questions for a fresh database read without relying on store memory", async () => {
    const askedAtMs = BASE_MS + 123;
    await recordTriviaQuestionShown({ guildId: guild, questionId: "pokemon:persisted", askedAtMs });
    const connection = await db.getConnection();
    try {
      const [rows] = await connection.execute(
        "SELECT question_id, last_asked_at_ms FROM trivia_question_history WHERE guild_id = ?", [guild]
      );
      expect(rows.map(row => [row.question_id, Number(row.last_asked_at_ms)]))
        .toEqual([["pokemon:persisted", askedAtMs]]);
    } finally {
      connection.release();
    }
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["pokemon:persisted", askedAtMs]]));
  });

  it("retains question history when the trivia leaderboard is reset", async () => {
    await recordTriviaQuestionShown({ guildId: guild, questionId: "pokemon:keep", askedAtMs: BASE_MS + 123 });
    await recordTriviaQuestionShown({ guildId: otherGuild, questionId: "pokemon:keep", askedAtMs: BASE_MS + 456 });
    await db.execute(
      "INSERT INTO trivia_scores (guild_id, user_id, display_name, score, last_win_at_ms) VALUES (?, ?, ?, ?, ?)",
      [guild, "history-test-player", "History test player", 10, 100]
    );
    const [result] = await db.execute("DELETE FROM trivia_scores WHERE guild_id = ?", [guild]);

    expect(Number(result.affectedRows)).toBe(1);
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["pokemon:keep", BASE_MS + 123]]));
    expect(await loadTriviaQuestionHistory(otherGuild)).toEqual(new Map([["pokemon:keep", BASE_MS + 456]]));
  });

  it("migrates the expiration index on an existing table and can run the migration again", async () => {
    await db.execute("ALTER TABLE trivia_question_history DROP INDEX trivia_history_last_asked");
    await ensureTriviaHistoryRetentionIndex(db);
    await ensureTriviaHistoryRetentionIndex(db);
    const [rows] = await db.execute(
      `SELECT COLUMN_NAME FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trivia_question_history'
         AND INDEX_NAME = 'trivia_history_last_asked'`
    );
    expect(rows.map(row => row.COLUMN_NAME)).toEqual(["last_asked_at_ms"]);
  });

  it("bounds reads to fourteen days and purges expired rows across guilds in small batches", async () => {
    const nowMs = Date.now();
    const cutoff = nowMs - TRIVIA_QUESTION_COOLDOWN_MS;
    await recordTriviaQuestionShown({ guildId: guild, questionId: "old", askedAtMs: cutoff - 1 });
    await recordTriviaQuestionShown({ guildId: otherGuild, questionId: "boundary", askedAtMs: cutoff });
    await recordTriviaQuestionShown({ guildId: guild, questionId: "recent", askedAtMs: cutoff + 1 });
    await recordTriviaQuestionShown({ guildId: otherGuild, questionId: "recent", askedAtMs: nowMs });

    expect(await loadTriviaQuestionHistory(guild, { nowMs })).toEqual(new Map([["recent", cutoff + 1]]));
    expect(await loadTriviaQuestionHistory(otherGuild, { nowMs })).toEqual(new Map([["recent", nowMs]]));
    expect(await pruneExpiredTriviaQuestionHistory({ nowMs, limit: 1 })).toBe(1);
    const [remainingOld] = await db.execute(
      "SELECT question_id FROM trivia_question_history WHERE last_asked_at_ms <= ?", [cutoff]
    );
    expect(remainingOld.map(row => row.question_id)).toEqual(["boundary"]);
    expect(await pruneExpiredTriviaQuestionHistory({ nowMs, limit: 1 })).toBe(1);
    expect(await pruneExpiredTriviaQuestionHistory({ nowMs, limit: 1 })).toBe(0);
    expect(await loadTriviaQuestionHistory(guild, { nowMs })).toEqual(new Map([["recent", cutoff + 1]]));
    expect(await loadTriviaQuestionHistory(otherGuild, { nowMs })).toEqual(new Map([["recent", nowMs]]));
  });
});
