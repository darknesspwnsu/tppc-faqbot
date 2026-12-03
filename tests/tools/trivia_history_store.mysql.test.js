import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import { TRIVIA_HISTORY_SCHEMA } from "../../tools/trivia_history_schema.js";
import { loadTriviaQuestionHistory, recordTriviaQuestionShown } from "../../tools/trivia_history_store.js";

// Explicit opt-in and a dedicated test database are both required.
const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guild = "trivia_history_test_guild";
const otherGuild = "trivia_history_test_other";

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
    await recordTriviaQuestionShown({ guildId: guild, questionId: "tppc:first", askedAtMs: 1_700_000_000_000 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const sql of TRIVIA_HISTORY_SCHEMA) await db.execute(sql);
    }
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["tppc:first", 1_700_000_000_000]]));
  });

  it("keeps the newest timestamp while separating guilds and question IDs", async () => {
    const shown = (guildId, questionId, askedAtMs) => recordTriviaQuestionShown({ guildId, questionId, askedAtMs });
    await shown(guild, "pokemon:shared", 200);
    await shown(guild, "pokemon:shared", 100);
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["pokemon:shared", 200]]));
    await shown(guild, "pokemon:shared", 300);
    await shown(guild, "tppc:distinct", 150);
    await shown(otherGuild, "pokemon:shared", 50);

    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([
      ["pokemon:shared", 300], ["tppc:distinct", 150],
    ]));
    expect(await loadTriviaQuestionHistory(otherGuild)).toEqual(new Map([["pokemon:shared", 50]]));
    const [rows] = await db.execute(
      "SELECT COUNT(*) AS total FROM trivia_question_history WHERE guild_id IN (?, ?)", [guild, otherGuild]
    );
    expect(Number(rows[0].total)).toBe(3);
  });

  it("persists shown questions for a fresh database read without relying on store memory", async () => {
    const askedAtMs = 1_700_000_000_123;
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
    await recordTriviaQuestionShown({ guildId: guild, questionId: "pokemon:keep", askedAtMs: 123 });
    await recordTriviaQuestionShown({ guildId: otherGuild, questionId: "pokemon:keep", askedAtMs: 456 });
    await db.execute(
      "INSERT INTO trivia_scores (guild_id, user_id, display_name, score, last_win_at_ms) VALUES (?, ?, ?, ?, ?)",
      [guild, "history-test-player", "History test player", 10, 100]
    );
    const [result] = await db.execute("DELETE FROM trivia_scores WHERE guild_id = ?", [guild]);

    expect(Number(result.affectedRows)).toBe(1);
    expect(await loadTriviaQuestionHistory(guild)).toEqual(new Map([["pokemon:keep", 123]]));
    expect(await loadTriviaQuestionHistory(otherGuild)).toEqual(new Map([["pokemon:keep", 456]]));
  });
});
