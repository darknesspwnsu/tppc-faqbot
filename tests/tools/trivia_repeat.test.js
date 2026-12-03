import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TRIVIA_QUESTION_COOLDOWN_MS } from "../../configs/trivia.js";
import { textOf } from "../helpers/discord_components.js";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(), awardPoints: vi.fn(), logError: vi.fn(), logWarn: vi.fn(),
}));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../shared/logger.js", () => ({ logger: {
  error: mocks.logError, warn: mocks.logWarn, serializeError: (error) => ({ message: error.message }),
} }));

const NOW_MS = Date.parse("2026-12-03T12:00:00Z");

describe("trivia repeat selection and posting", () => {
  let trivia;
  let command;
  let historyByGuild;
  let errors;
  let channel;
  let client;

  async function boot() {
    vi.resetModules();
    const module = await import("../../tools/trivia.js");
    trivia = module.__testables;
    module.registerTrivia({
      listener: (handler) => handler({ message: { client } }),
      component: () => {},
      expose: ({ handler }) => { command = handler; },
    });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    historyByGuild = new Map();
    errors = { load: false, record: false };
    mocks.awardPoints.mockResolvedValue(undefined);
    mocks.execute.mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT question_id")) {
        if (errors.load) throw new Error("History read unavailable");
        return [[...(historyByGuild.get(params[0]) || new Map())]
          .map(([question_id, last_asked_at_ms]) => ({ question_id, last_asked_at_ms }))];
      }
      if (sql.includes("INSERT INTO trivia_question_history")) {
        if (errors.record) throw new Error("History write unavailable");
        const [guildId, questionId, askedAtMs] = params;
        const history = historyByGuild.get(guildId) || new Map();
        history.set(questionId, Math.max(history.get(questionId) ?? 0, askedAtMs));
        historyByGuild.set(guildId, history);
      }
      if (sql.includes("SELECT guild_id")) {
        return [[{ guild_id: params[0], channel_id: "channel", duration_seconds: 30,
          category: "tppc", difficulty: "easy" }]];
      }
      return [{ affectedRows: 1 }];
    });
    channel = {
      isTextBased: vi.fn(() => true),
      send: vi.fn(async () => ({ edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) })),
    };
    client = { channels: { fetch: vi.fn(async () => channel) } };
    await boot();
  });

  afterEach(() => {
    trivia.stopScheduler();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setting(guildId = "guild-a", overrides = {}) {
    return { guildId, channelId: "channel", category: "tppc", difficulty: "easy",
      durationSeconds: 30, cadenceMinutes: 180, ...overrides };
  }

  function recentHistory() {
    return new Map(trivia.loadCuratedQuestions().map((question) => [question.id, NOW_MS - 1]));
  }

  it("uses a 14-day cooldown and admits questions exactly at the boundary", () => {
    expect(TRIVIA_QUESTION_COOLDOWN_MS).toBe(14 * 24 * 60 * 60 * 1000);
    const candidates = ["unseen", "old", "boundary", "recent"].map((id) => ({ id }));
    const boundary = NOW_MS - TRIVIA_QUESTION_COOLDOWN_MS;
    const history = new Map([["old", boundary - 1], ["boundary", boundary], ["recent", boundary + 1]]);
    expect(trivia.questionCandidates(candidates, { history, nowMs: NOW_MS })).toEqual({
      questions: candidates.slice(0, 3), cooldownExhausted: false,
    });
    expect(trivia.questionCandidates([], { history, nowMs: NOW_MS }).questions).toEqual([]);
  });

  it("uses the oldest question when the group is exhausted even if it remains in RAM history", () => {
    const candidates = ["oldest", "middle", "latest"].map((id) => ({ id }));
    const history = new Map([["oldest", NOW_MS - 300], ["middle", NOW_MS - 200], ["latest", NOW_MS - 100]]);
    expect(trivia.questionCandidates(candidates, {
      history, nowMs: NOW_MS, recentIds: candidates.map((question) => question.id),
    })).toEqual({ questions: [candidates[0]], cooldownExhausted: true });
    expect(trivia.questionCandidates([candidates[0]], {
      history, nowMs: NOW_MS, recentIds: ["oldest"],
    }).questions).toEqual([candidates[0]]);
  });

  it("leaves oldest ties available for random selection while avoiding the last question", () => {
    const candidates = ["a", "b", "c"].map((id) => ({ id }));
    const history = new Map(candidates.map((question) => [question.id, NOW_MS - 100]));
    expect(trivia.questionCandidates(candidates, { history, nowMs: NOW_MS, recentIds: ["c"] }).questions)
      .toEqual(candidates.slice(0, 2));
    const bank = trivia.loadCuratedQuestions().filter((question) => question.category === "tppc" && question.difficulty === "easy");
    const tiedHistory = new Map(bank.map((question) => [question.id, NOW_MS - 100]));
    const random = vi.spyOn(Math, "random");
    for (const [index, question] of bank.entries()) {
      random.mockReturnValue((index + 0.5) / bank.length);
      expect(trivia.resolveQuestionSelection({ category: "tppc", difficulty: "easy", history: tiedHistory }).id)
        .toBe(question.id);
    }
  });

  it.each([[0, "easy"], [1 / 3, "medium"], [2 / 3, "hard"], [0.999999, "hard"]])(
    "draws all-difficulty uniformly before consulting history at %s", (draw, difficulty) => {
      vi.spyOn(Math, "random").mockReturnValue(0.5).mockReturnValueOnce(draw);
      expect(trivia.resolveQuestionSelection({ category: "tppc", history: recentHistory() }).difficulty).toBe(difficulty);
    }
  );

  it.each([[0, "tppc"], [0.599999, "tppc"], [0.6, "pokemon"], [0.999999, "pokemon"]])(
    "retains the mixed-category probability under exhaustion at %s", (draw, category) => {
      vi.spyOn(Math, "random").mockReturnValue(0.5).mockReturnValueOnce(draw);
      expect(trivia.resolveQuestionSelection({ category: "all", difficulty: "medium", history: recentHistory() }).category)
        .toBe(category);
    }
  );

  it.each([[0.149999, true], [0.15, false]])("retains the dex probability under exhaustion at %s", (draw, isDex) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5).mockReturnValueOnce(draw);
    const question = trivia.buildPokemonQuestion("medium", [], { history: recentHistory() });
    expect(question.topic === "pokedex").toBe(isDex);
  });

  it("balances eligible general Pokemon topics and lets LRU take priority under exhaustion", () => {
    const general = trivia.loadCuratedQuestions().filter((question) =>
      question.category === "pokemon" && question.difficulty === "medium" && question.topic !== "pokedex");
    const first = general[0];
    const second = general.find((question) => question.topic !== first.topic);
    const history = recentHistory();
    history.set(first.id, NOW_MS - TRIVIA_QUESTION_COOLDOWN_MS);
    history.set(second.id, NOW_MS - TRIVIA_QUESTION_COOLDOWN_MS);
    const random = vi.spyOn(Math, "random");
    for (const [topicDraw, expected] of [[0, first], [0.999, second]]) {
      random.mockReturnValue(0.5).mockReturnValueOnce(0.5).mockReturnValueOnce(topicDraw);
      expect(trivia.buildPokemonQuestion("medium", [], { history }).id).toBe(expected.id);
    }
    history.set(first.id, NOW_MS - 200);
    history.set(second.id, NOW_MS - 100);
    random.mockReturnValue(0.999);
    expect(trivia.buildPokemonQuestion("medium", general.map((question) => question.id), { history }).id).toBe(first.id);
  });

  it("merges local fallback timestamps monotonically without changing loaded history", () => {
    const persisted = new Map([["a", 10], ["b", 30]]);
    expect(trivia.mergeQuestionHistory(persisted, new Map([["a", 20], ["b", 10], ["c", 40]])))
      .toEqual(new Map([["a", 20], ["b", 30], ["c", 40]]));
    expect(persisted).toEqual(new Map([["a", 10], ["b", 30]]));
  });

  it("records unanswered public posts and keeps each server's history independent", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const first = await trivia.postTrivia(setting());
    expect(first.ok).toBe(true);
    expect(historyByGuild.get("guild-a").get(first.question.id)).toBe(NOW_MS);
    const independent = await trivia.postTrivia(setting("guild-b"));
    expect(independent.question.id).toBe(first.question.id);
    await vi.advanceTimersByTimeAsync(35_000);
    const next = await trivia.postTrivia(setting());
    expect(next.question.id).not.toBe(first.question.id);
    expect(channel.send).toHaveBeenCalledTimes(3);
  });

  it("reloads persisted history after module restart and a trivia score reset", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const first = await trivia.postTrivia(setting());
    await vi.advanceTimersByTimeAsync(35_000);
    await command({ message: { guildId: "guild-a", reply: vi.fn() }, rest: "reset scores", cmd: "!trivia" });
    expect(historyByGuild.get("guild-a").has(first.question.id)).toBe(true);
    trivia.stopScheduler();
    await boot();
    const afterRestart = await trivia.postTrivia(setting());
    expect(afterRestart.question.id).not.toBe(first.question.id);
    expect(historyByGuild.get("guild-a").size).toBe(2);
  });

  it("does not consume a failed send and releases the posting lock for a retry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    channel.send.mockRejectedValueOnce(new Error("Discord unavailable"));
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "send_failed" });
    expect(historyByGuild.size).toBe(0);
    expect(mocks.execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO trivia_question_history"))).toBe(false);
    const retry = await trivia.postTrivia(setting());
    expect(retry.ok).toBe(true);
    expect(textOf(channel.send.mock.calls[0][0])).toContain(retry.question.question);
    expect(historyByGuild.get("guild-a").size).toBe(1);
  });

  it("fails closed on a history read error and releases the lock", async () => {
    errors.load = true;
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "history_unavailable" });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith("trivia.history_load.failed", expect.objectContaining({ guildId: "guild-a" }));
    const reply = vi.fn();
    await command({ message: { guildId: "guild-a", channelId: "channel", author: { id: "host" }, reply },
      rest: "run now tppc easy", cmd: "!trivia" });
    expect(reply).toHaveBeenCalledWith("Trivia question history is unavailable. Please try again later.");
    errors.load = false;
    expect((await trivia.postTrivia(setting())).ok).toBe(true);
  });

  it("keeps a successfully posted question locally when history recording fails", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    errors.record = true;
    const first = await trivia.postTrivia(setting());
    expect(first.ok).toBe(true);
    expect(historyByGuild.size).toBe(0);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "already_active" });
    expect(mocks.logError).toHaveBeenCalledWith("trivia.history_record.failed", expect.objectContaining({ questionId: first.question.id }));
    await vi.advanceTimersByTimeAsync(35_000);
    errors.record = false;
    expect((await trivia.postTrivia(setting())).question.id).not.toBe(first.question.id);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("locks the guild before awaiting history while allowing another guild to post", async () => {
    let releaseHistory;
    mocks.execute.mockImplementationOnce(() => new Promise((resolve) => { releaseHistory = resolve; }));
    const first = trivia.postTrivia(setting());
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "already_active" });
    expect(channel.send).not.toHaveBeenCalled();
    expect((await trivia.postTrivia(setting("guild-b"))).ok).toBe(true);
    releaseHistory([[]]);
    expect((await first).ok).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(historyByGuild.get("guild-a").size).toBe(1);
    expect(historyByGuild.get("guild-b").size).toBe(1);
  });

  it("keeps the lock while the public send is pending", async () => {
    let releaseSend;
    channel.send.mockImplementationOnce(() => new Promise((resolve) => { releaseSend = resolve; }));
    const first = trivia.postTrivia(setting());
    await vi.advanceTimersByTimeAsync(0);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "already_active" });
    releaseSend({ edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) });
    expect((await first).ok).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("releases the lock after an invalid channel or an empty selection", async () => {
    channel.isTextBased.mockReturnValueOnce(false);
    expect(await trivia.postTrivia(setting())).toEqual({ ok: false, reason: "invalid_channel" });
    expect(await trivia.postTrivia(setting("guild-a", { difficulty: "missing" })))
      .toEqual({ ok: false, reason: "no_question" });
    expect((await trivia.postTrivia(setting())).ok).toBe(true);
  });

  it("runs global retention hourly and drains full batches on the next minute", async () => {
    const deletes = () => mocks.execute.mock.calls.filter(([sql]) => sql.includes("DELETE FROM trivia_question_history"));
    await trivia.pruneHistoryIfDue(NOW_MS);
    await trivia.pruneHistoryIfDue(NOW_MS + 3_599_999);
    expect(deletes()).toHaveLength(1);
    mocks.execute.mockResolvedValueOnce([{ affectedRows: 1000 }]);
    await trivia.pruneHistoryIfDue(NOW_MS + 3_600_000);
    await trivia.pruneHistoryIfDue(NOW_MS + 3_659_999);
    expect(deletes()).toHaveLength(2);
    await trivia.pruneHistoryIfDue(NOW_MS + 3_660_000);
    expect(deletes()).toHaveLength(3);
    for (const [sql, params] of deletes()) {
      expect(sql).toMatch(/LIMIT 1000\s*$/);
      expect(params).toHaveLength(1);
    }
  });

  it("allows only one cleanup in flight and retries failures on the next minute", async () => {
    let rejectCleanup;
    mocks.execute.mockImplementationOnce(() => new Promise((_, reject) => { rejectCleanup = reject; }));
    const cleanup = trivia.pruneHistoryIfDue(NOW_MS);
    await trivia.pruneHistoryIfDue(NOW_MS);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    rejectCleanup(new Error("cleanup unavailable"));
    await cleanup;
    expect(mocks.logWarn).toHaveBeenCalledWith("trivia.history_prune.failed", expect.any(Object));
    await trivia.pruneHistoryIfDue(NOW_MS + 60_000);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
});
