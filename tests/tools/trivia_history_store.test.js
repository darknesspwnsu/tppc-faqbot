import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));

import { TRIVIA_QUESTION_COOLDOWN_MS } from "../../configs/trivia.js";
import { loadTriviaQuestionHistory, pruneExpiredTriviaQuestionHistory, recordTriviaQuestionShown, TRIVIA_HISTORY_PRUNE_BATCH_SIZE } from "../../tools/trivia_history_store.js";

beforeEach(() => { mocks.execute.mockReset(); });

describe("persistent trivia question history", () => {
  it("loads only the cooldown window and normalizes timestamps without dropping future history", async () => {
    const nowMs = Date.now();
    const future = nowMs + 86_400_000;
    mocks.execute.mockResolvedValueOnce([[
      { question_id: "earlier", last_asked_at_ms: String(nowMs - 86_400_000) },
      { question_id: "recent", last_asked_at_ms: nowMs - 123_456 },
      { question_id: "future", last_asked_at_ms: String(future) },
    ]]);

    expect(await loadTriviaQuestionHistory("guild-a", { nowMs })).toEqual(new Map([
      ["earlier", nowMs - 86_400_000], ["recent", nowMs - 123_456], ["future", future],
    ]));
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FROM trivia_question_history\s+WHERE guild_id = \? AND last_asked_at_ms > \?\s*$/),
      ["guild-a", nowMs - TRIVIA_QUESTION_COOLDOWN_MS]
    );
  });

  it("uses a separate guild parameter on every load and returns an empty map for new guilds", async () => {
    const nowMs = Date.now();
    mocks.execute.mockResolvedValueOnce([[{ question_id: "shared-id", last_asked_at_ms: String(nowMs) }]])
      .mockResolvedValueOnce([[]]);

    expect(await loadTriviaQuestionHistory("guild-a", { nowMs })).toEqual(new Map([["shared-id", nowMs]]));
    expect(await loadTriviaQuestionHistory("guild-b", { nowMs })).toEqual(new Map());
    expect(mocks.execute.mock.calls.map(([, params]) => params)).toEqual([
      ["guild-a", nowMs - TRIVIA_QUESTION_COOLDOWN_MS], ["guild-b", nowMs - TRIVIA_QUESTION_COOLDOWN_MS],
    ]);
  });

  it("upserts the guild and question together without allowing a delayed write to move time backwards", async () => {
    mocks.execute.mockResolvedValue([{}]);
    await recordTriviaQuestionShown({ guildId: "guild-a", questionId: "pokemon:test", askedAtMs: 200 });
    await recordTriviaQuestionShown({ guildId: "guild-a", questionId: "pokemon:test", askedAtMs: 100 });
    await recordTriviaQuestionShown({ guildId: "guild-b", questionId: "pokemon:test", askedAtMs: 300 });

    expect(mocks.execute.mock.calls.map(([, params]) => params)).toEqual([
      ["guild-a", "pokemon:test", 200], ["guild-a", "pokemon:test", 100], ["guild-b", "pokemon:test", 300],
    ]);
    for (const [sql] of mocks.execute.mock.calls) {
      expect(sql).toMatch(/INSERT INTO trivia_question_history \(guild_id, question_id, last_asked_at_ms\)/);
      expect(sql).toMatch(/last_asked_at_ms = GREATEST\(last_asked_at_ms, VALUES\(last_asked_at_ms\)\)/);
      expect(sql).not.toMatch(/trivia_scores|DELETE|TRUNCATE/i);
    }
  });

  it.each([undefined, null, "", " ", "g".repeat(33), 123])("rejects invalid guild IDs before querying (%s)", async guildId => {
    await expect(loadTriviaQuestionHistory(guildId)).rejects.toThrow(TypeError);
    await expect(recordTriviaQuestionShown({ guildId, questionId: "q", askedAtMs: 1 })).rejects.toThrow(TypeError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", " ", "q".repeat(129), 123])("rejects invalid question IDs before writing (%s)", async questionId => {
    await expect(recordTriviaQuestionShown({ guildId: "g", questionId, askedAtMs: 1 })).rejects.toThrow(TypeError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "100", -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid timestamps before writing (%s)", async askedAtMs => {
      await expect(recordTriviaQuestionShown({ guildId: "g", questionId: "q", askedAtMs })).rejects.toThrow(RangeError);
      expect(mocks.execute).not.toHaveBeenCalled();
    }
  );

  it("surfaces unavailable storage instead of returning an empty history or swallowing a failed save", async () => {
    const failure = new Error("database unavailable");
    mocks.execute.mockRejectedValue(failure);
    await expect(loadTriviaQuestionHistory("guild")).rejects.toBe(failure);
    await expect(recordTriviaQuestionShown({ guildId: "guild", questionId: "q", askedAtMs: 1 }))
      .rejects.toBe(failure);
  });

  it("rejects out-of-range stored timestamps rather than silently losing precision", async () => {
    mocks.execute.mockResolvedValueOnce([[{ question_id: "q", last_asked_at_ms: "9007199254740992" }]]);
    await expect(loadTriviaQuestionHistory("guild")).rejects.toThrow(RangeError);
  });

  it("cleans expired rows across all guilds in timestamp order with a fixed maximum batch", async () => {
    const nowMs = Date.now();
    mocks.execute.mockResolvedValueOnce([{ affectedRows: 1000 }]);
    expect(await pruneExpiredTriviaQuestionHistory({ nowMs })).toBe(1000);
    expect(TRIVIA_HISTORY_PRUNE_BATCH_SIZE).toBe(1000);
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/DELETE FROM trivia_question_history\s+WHERE last_asked_at_ms <= \?\s+ORDER BY last_asked_at_ms\s+LIMIT 1000\s*$/),
      [nowMs - TRIVIA_QUESTION_COOLDOWN_MS]
    );
    expect(mocks.execute.mock.calls[0][0]).not.toContain("guild_id");
  });

  it.each([0, -1, 1.5, 1001, "1000", NaN])("rejects oversized or invalid cleanup batches (%s)", async limit => {
    await expect(pruneExpiredTriviaQuestionHistory({ limit })).rejects.toThrow(RangeError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("rejects an invalid read or cleanup clock before touching storage", async () => {
    await expect(loadTriviaQuestionHistory("guild", { nowMs: NaN })).rejects.toThrow(RangeError);
    await expect(pruneExpiredTriviaQuestionHistory({ nowMs: -1 })).rejects.toThrow(RangeError);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("surfaces cleanup failure so the scheduler can log and retry it", async () => {
    const failure = new Error("database unavailable");
    mocks.execute.mockRejectedValue(failure);
    await expect(pruneExpiredTriviaQuestionHistory()).rejects.toBe(failure);
  });
});
