import { describe, expect, it, vi } from "vitest";
import { ensureTriviaHistoryRetentionIndex, TRIVIA_HISTORY_SCHEMA } from "../../tools/trivia_history_schema.js";

describe("trivia history retention index", () => {
  it("includes the timestamp index for new databases", () => {
    expect(TRIVIA_HISTORY_SCHEMA[0]).toContain("KEY trivia_history_last_asked (last_asked_at_ms)");
  });

  it("adds the retention index to an existing table only when it is missing", async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ total: 0 }]]).mockResolvedValueOnce([{}]);
    await ensureTriviaHistoryRetentionIndex({ execute });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][0]).toMatch(/TABLE_SCHEMA = DATABASE\(\).*TABLE_NAME = 'trivia_question_history'/s);
    expect(execute.mock.calls[1][0]).toBe("ALTER TABLE trivia_question_history ADD INDEX trivia_history_last_asked (last_asked_at_ms)");
    execute.mockClear().mockResolvedValueOnce([[{ total: 1 }]]);
    await ensureTriviaHistoryRetentionIndex({ execute });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("accepts a concurrent index creation but surfaces other database failures", async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ total: 0 }]])
      .mockRejectedValueOnce(Object.assign(new Error("Duplicate index"), { code: "ER_DUP_KEYNAME" }));
    await expect(ensureTriviaHistoryRetentionIndex({ execute })).resolves.toBeUndefined();
    const failure = new Error("access denied");
    execute.mockResolvedValueOnce([[{ total: 0 }]]).mockRejectedValueOnce(failure);
    await expect(ensureTriviaHistoryRetentionIndex({ execute })).rejects.toBe(failure);
  });
});
