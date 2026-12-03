import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));

import { __testables, registerLoot } from "../../tools/loot.js";

const { chooseLootWinners, modeDescription, renderDrop, renderResult } = __testables;

const claimants = [
  { userId: "1", displayName: "One" },
  { userId: "2", displayName: "Two" },
  { userId: "3", displayName: "Three" },
];

describe("loot helpers", () => {
  it("selects the first claimant in first mode", () => {
    expect(chooseLootWinners({ mode: "first", claimants })).toEqual([claimants[0]]);
  });

  it("selects every claimant in all mode", () => {
    expect(chooseLootWinners({ mode: "all", claimants })).toEqual(claimants);
  });

  it("selects one random claimant in random mode", () => {
    expect(chooseLootWinners({ mode: "random", claimants, random: () => 0 })).toEqual([claimants[0]]);
    expect(chooseLootWinners({ mode: "random", claimants, random: () => 0.99 })).toEqual([claimants[2]]);
  });

  it("returns no winners when nobody claims", () => {
    expect(chooseLootWinners({ mode: "random", claimants: [] })).toEqual([]);
    expect(chooseLootWinners({ mode: "all", claimants: [] })).toEqual([]);
  });

  it("describes each mode clearly", () => {
    expect(modeDescription("first")).toContain("first person");
    expect(modeDescription("random")).toContain("random");
    expect(modeDescription("all")).toContain("Everyone");
  });

  it("renders the Discord deadline and winners", () => {
    expect(renderDrop({ mode: "random", endsAtMs: 30_000 })).toContain("<t:30:R>");
    const result = renderResult({ mode: "all", winners: claimants.slice(0, 2), claimCount: 2 });
    expect(result).toContain("<@1>, <@2>");
    expect(result).toContain("1 point");
  });
});

describe("loot wallet rewards", () => {
  let command;
  let claim;
  let channel;
  let resultMessage;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.awardPoints.mockReset().mockResolvedValue(undefined);
    mocks.execute.mockReset().mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT guild_id")) {
        return [[{ guild_id: params[0], channel_id: "channel", claim_seconds: 30, mode: "first" }]];
      }
      return [{ affectedRows: 1 }];
    });
    resultMessage = { edit: vi.fn(async () => {}) };
    channel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    registerLoot({
      listener: () => {},
      component: (_prefix, handler) => { claim = handler; },
      expose: ({ handler }) => { command = handler; },
    });
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function startDrop(mode = "first") {
    await command({ message: { guildId: "loot-wallet", channelId: "channel", author: { id: "host" }, reply: vi.fn(),
      client: { channels: { fetch: vi.fn(async () => channel) } } }, rest: `run now ${mode}`, cmd: "!loot" });
    return channel.send.mock.lastCall[0].components[0].components[0].data.custom_id;
  }

  const click = (customId, userId) => ({ interaction: { customId, guildId: "loot-wallet",
    isButton: () => true, user: { id: userId, username: userId }, reply: vi.fn(async () => {}) } });

  it("credits the first claimant once through the shared wallet award helper", async () => {
    const customId = await startDrop();
    await Promise.all([claim(click(customId, "first")), claim(click(customId, "second"))]);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "first", displayName: "first" }], points: 1 });
    expect(resultMessage.edit.mock.lastCall[0].content).toContain("earned **1 point**");
  });

  it("credits all eligible claimants together in all mode", async () => {
    const customId = await startDrop("all");
    await claim(click(customId, "first"));
    await claim(click(customId, "second"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "first", displayName: "first" }, { userId: "second", displayName: "second" }], points: 1 });
  });

  it("reports an award failure honestly and lets the next drop start", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    const customId = await startDrop();
    await claim(click(customId, "first"));
    expect(resultMessage.edit.mock.lastCall[0].content).toContain("points could not be saved");
    expect(resultMessage.edit.mock.lastCall[0].content).not.toContain("earned");
    await startDrop();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("resets only the leaderboard and keeps wallet points unchanged", async () => {
    const reply = vi.fn();
    await command({ message: { guildId: "loot-wallet", reply }, rest: "reset scores", cmd: "!loot" });
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith("DELETE FROM loot_scores WHERE guild_id = ?", ["loot-wallet"]);
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(reply.mock.lastCall[0]).toContain("Wallet points are unchanged");
  });
});
