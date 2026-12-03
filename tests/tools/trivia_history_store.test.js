import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));

import { loadTriviaQuestionHistory, recordTriviaQuestionShown } from "../../tools/trivia_history_store.js";

beforeEach(() => { mocks.execute.mockReset(); });

describe("persistent trivia question history", () => {
  it("loads every timestamp as a number without dropping old or future history", async () => {
    const future = Date.now() + 86_400_000;
    mocks.execute.mockResolvedValueOnce([[
      { question_id: "old", last_asked_at_ms: "1" },
      { question_id: "recent", last_asked_at_ms: 123_456 },
      { question_id: "future", last_asked_at_ms: String(future) },
    ]]);

    expect(await loadTriviaQuestionHistory("guild-a")).toEqual(new Map([
      ["old", 1], ["recent", 123_456], ["future", future],
    ]));
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FROM trivia_question_history\s+WHERE guild_id = \?\s*$/), ["guild-a"]
    );
  });

  it("uses a separate guild parameter on every load and returns an empty map for new guilds", async () => {
    mocks.execute.mockResolvedValueOnce([[{ question_id: "shared-id", last_asked_at_ms: "10" }]])
      .mockResolvedValueOnce([[]]);

    expect(await loadTriviaQuestionHistory("guild-a")).toEqual(new Map([["shared-id", 10]]));
    expect(await loadTriviaQuestionHistory("guild-b")).toEqual(new Map());
    expect(mocks.execute.mock.calls.map(([, params]) => params)).toEqual([["guild-a"], ["guild-b"]]);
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
});
