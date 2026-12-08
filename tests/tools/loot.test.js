import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import { EVENT_ACCENTS } from "../../shared/event_cards.js";
import { buttonsOf, componentsOf, textOf } from "../helpers/discord_components.js";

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

  it.each([
    ["first", "The first person to claim wins.", "1 point for the winner"],
    ["random", "One claimant will be selected at random.", "1 point for the winner"],
    ["all", "Everyone who claims in time wins.", "1 point per claimant"],
  ])("renders a complete active %s chest card", (mode, rule, reward) => {
    const payload = renderDrop({ mode, endsAtMs: 30_000, token: "test-token" });
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload).not.toHaveProperty("content");
    expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(componentsOf(payload, ComponentType.Container)[0].accent_color).toBe(EVENT_ACCENTS.loot);
    expect(componentsOf(payload, ComponentType.Separator)).toHaveLength(1);
    expect(textOf(payload)).toContain("## Treasure chest");
    expect(textOf(payload)).toContain("Press **Claim chest**");
    expect(textOf(payload)).toContain(rule);
    expect(textOf(payload)).toContain(`**Reward:** ${reward}`);
    expect(textOf(payload)).toContain("**Ends:** <t:30:R>");
    expect(buttonsOf(payload)).toMatchObject([{
      custom_id: "loot:claim:test-token", label: "Claim chest", style: ButtonStyle.Success, disabled: false,
    }]);
  });

  it("explains that a random claim enters the draw rather than granting a point", () => {
    const payload = renderDrop({ mode: "random", endsAtMs: 30_000 });
    expect(textOf(payload)).toContain("enter the draw");
    expect(textOf(payload)).not.toContain("Claiming successfully adds");
    expect(buttonsOf(payload)).toHaveLength(0);
  });

  it("renders each winner's reward and disables the closed chest button", () => {
    const payload = renderResult({ mode: "all", winners: claimants.slice(0, 2), claimCount: 2, token: "closed" });
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload).not.toHaveProperty("content");
    expect(textOf(payload)).toContain("**Chest claimed**");
    expect(textOf(payload)).toContain("<@1>, <@2> earned **1 point each**!");
    expect(buttonsOf(payload)).toMatchObject([{ custom_id: "loot:claim:closed", label: "Claim chest", disabled: true }]);
  });

  it("shows the random draw's eligible count after it ends", () => {
    const payload = renderResult({ mode: "random", winners: [claimants[0]], claimCount: 3 });
    expect(textOf(payload)).toContain("<@1> earned **1 point**!");
    expect(textOf(payload)).toContain("Eligible claims: **3**");
    expect(textOf(payload)).not.toContain("Ends:");
    expect(buttonsOf(payload)).toHaveLength(0);
  });

  it("shows an expired chest without implying that anyone earned a point", () => {
    const payload = renderResult({ mode: "random", winners: [], claimCount: 0 });
    expect(textOf(payload)).toContain("**Chest expired**");
    expect(textOf(payload)).toContain("Nobody claimed the chest in time.");
    expect(textOf(payload)).toContain("Eligible claims: **0**");
    expect(textOf(payload)).not.toContain("earned");
  });

  it("keeps a large all-mode recap bounded", () => {
    const winners = Array.from({ length: 50 }, (_, index) => ({ userId: String(index + 1) }));
    const payload = renderResult({ mode: "all", winners, claimCount: 50 });
    expect(textOf(payload)).toContain("<@20>");
    expect(textOf(payload)).not.toContain("<@21>");
    expect(textOf(payload)).toContain("and **30 more**");
  });

  it("marks an award failure without promising saved points", () => {
    const payload = renderResult({ mode: "first", winners: [claimants[0]], claimCount: 1, awardFailed: true });
    expect(componentsOf(payload, ComponentType.Container)[0].accent_color).toBe(EVENT_ACCENTS.error);
    expect(textOf(payload)).toContain("points could not be saved. Please ask staff for help.");
    expect(textOf(payload)).not.toContain("earned");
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
    resultMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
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
    vi.restoreAllMocks();
  });

  async function startDrop(mode = "first") {
    await command({ message: { guildId: "loot-wallet", channelId: "channel", author: { id: "host" }, reply: vi.fn(),
      client: { channels: { fetch: vi.fn(async () => channel) } } }, rest: `run now ${mode}`, cmd: "!loot" });
    return buttonsOf(channel.send.mock.lastCall[0])[0].custom_id;
  }

  const click = (customId, userId) => ({ interaction: { customId, guildId: "loot-wallet",
    isButton: () => true, user: { id: userId, username: userId }, reply: vi.fn(async () => {}) } });

  it("credits the first claimant once through the shared wallet award helper", async () => {
    const customId = await startDrop();
    const first = click(customId, "first");
    await Promise.all([claim(first), claim(click(customId, "second"))]);
    expect(first.interaction.reply).toHaveBeenCalledWith({ content: "You claimed the loot first!", flags: MessageFlags.Ephemeral });
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "first", displayName: "first" }], points: 1 });
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("earned **1 point**");
    expect(buttonsOf(resultMessage.edit.mock.lastCall[0])).toMatchObject([{ custom_id: customId, disabled: true }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("credits all eligible claimants together in all mode", async () => {
    const customId = await startDrop("all");
    const first = click(customId, "first");
    const second = click(customId, "second");
    await claim(first);
    await claim(second);
    expect(first.interaction.reply).toHaveBeenCalledWith({ content: "Loot claimed!", flags: MessageFlags.Ephemeral });
    expect(second.interaction.reply).toHaveBeenCalledWith({ content: "Loot claimed!", flags: MessageFlags.Ephemeral });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "first", displayName: "first" }, { userId: "second", displayName: "second" }], points: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("awards all four Unicode-named claimants once per round across repeated all-mode drops", async () => {
    const winners = [
      { userId: "first", displayName: "ᶠₐᶜₑ" },
      { userId: "second", displayName: "Trainer 🦊" },
      { userId: "third", displayName: "ポケモン" },
      { userId: "fourth", displayName: "Café" },
    ];
    const tokens = [];
    for (let round = 0; round < 3; round += 1) {
      const customId = await startDrop("all");
      tokens.push(customId);
      for (const winner of winners) {
        const response = click(customId, winner.userId);
        response.interaction.member = { displayName: winner.displayName };
        await claim(response);
        expect(response.interaction.reply).toHaveBeenCalledWith({ content: "Loot claimed!", flags: MessageFlags.Ephemeral });
      }
      expect(mocks.awardPoints).toHaveBeenCalledTimes(round);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mocks.awardPoints).toHaveBeenCalledTimes(round + 1);
      expect(mocks.awardPoints).toHaveBeenNthCalledWith(round + 1, {
        guildId: "loot-wallet", source: "loot", winners, points: 1,
      });
      const result = resultMessage.edit.mock.lastCall[0];
      expect(textOf(result)).toContain("<@first>, <@second>, <@third>, <@fourth> earned **1 point each**!");
      expect(buttonsOf(result)).toMatchObject([{ custom_id: customId, disabled: true }]);
    }
    expect(new Set(tokens).size).toBe(3);
    expect(channel.send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("reports an all-mode award failure for four Unicode-named winners without claiming points were earned", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    const customId = await startDrop("all");
    const winners = [
      { userId: "first", displayName: "ᶠₐᶜₑ" },
      { userId: "second", displayName: "Trainer 🦊" },
      { userId: "third", displayName: "ポケモン" },
      { userId: "fourth", displayName: "Café" },
    ];
    for (const winner of winners) {
      const response = click(customId, winner.userId);
      response.interaction.member = { displayName: winner.displayName };
      await claim(response);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot", winners, points: 1 });
    const result = resultMessage.edit.mock.lastCall[0];
    expect(textOf(result)).toContain("<@first>, <@second>, <@third>, <@fourth> won, but points could not be saved");
    expect(textOf(result)).not.toContain("earned");
    expect(buttonsOf(result)).toMatchObject([{ custom_id: customId, disabled: true }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await startDrop("all");
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("enters random claimants privately and awards only the selected winner at timeout", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const customId = await startDrop("random");
    const first = click(customId, "first");
    await claim(first);
    await claim(click(customId, "second"));
    expect(first.interaction.reply).toHaveBeenCalledWith({ content: "You entered the random loot draw!", flags: MessageFlags.Ephemeral });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "second", displayName: "second" }], points: 1 });
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("Eligible claims: **2**");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("keeps duplicate and ended claims private and ineligible", async () => {
    const customId = await startDrop("all");
    await claim(click(customId, "first"));
    const duplicate = click(customId, "first");
    await claim(duplicate);
    expect(duplicate.interaction.reply).toHaveBeenCalledWith({ content: "You already claimed this loot drop.", flags: MessageFlags.Ephemeral });
    await vi.advanceTimersByTimeAsync(30_000);
    const late = click(customId, "late");
    await claim(late);
    expect(late.interaction.reply).toHaveBeenCalledWith({ content: "This loot drop has ended.", flags: MessageFlags.Ephemeral });
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot",
      winners: [{ userId: "first", displayName: "first" }], points: 1 });
  });

  it.each(["random", "first", "all"])("deletes an unclaimed %s chest five seconds after closing its original card", async (mode) => {
    const customId = await startDrop(mode);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(resultMessage.edit).not.toHaveBeenCalled();
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const payload = resultMessage.edit.mock.lastCall[0];
    expect(textOf(payload)).toContain("Nobody claimed the chest in time.");
    expect(buttonsOf(payload)).toMatchObject([{ custom_id: customId, disabled: true }]);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "loot-wallet", source: "loot", winners: [], points: 1 });
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("starts the cleanup delay only after the expired result is shown", async () => {
    let showResult;
    resultMessage.edit.mockImplementationOnce(() => new Promise((resolve) => { showResult = resolve; }));
    await startDrop("random");
    await vi.advanceTimersByTimeAsync(35_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    showResult();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
  });

  it.each(["rejected", "thrown", "missing", "non-promise"])("handles %s deletion without affecting the next active chest", async (failure) => {
    const expiredMessage = resultMessage;
    const deleteMessage = expiredMessage.delete;
    const error = new Error("Missing permissions");
    if (failure === "missing") delete expiredMessage.delete;
    else deleteMessage.mockImplementationOnce(failure === "thrown"
      ? () => { throw error; }
      : failure === "rejected" ? async () => { throw error; } : () => undefined);
    await startDrop("random");
    await vi.advanceTimersByTimeAsync(30_000);
    const nextMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel.send.mockResolvedValueOnce(nextMessage);
    const nextCustomId = await startDrop("all");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deleteMessage).toHaveBeenCalledTimes(failure === "missing" ? 0 : 1);
    expect(nextMessage.delete).not.toHaveBeenCalled();
    expect(nextMessage.edit).not.toHaveBeenCalled();
    await claim(click(nextCustomId, "next-winner"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(textOf(nextMessage.edit.mock.lastCall[0])).toContain("<@next-winner> earned");
    expect(nextMessage.delete).not.toHaveBeenCalled();
  });

  it("still cleans up an unclaimed chest five seconds after its closed result edit fails", async () => {
    resultMessage.edit.mockRejectedValueOnce(new Error("Missing permissions"));
    await startDrop("random");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
    await startDrop();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("retains an empty chest if awarding points fails", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    await startDrop("random");
    await vi.advanceTimersByTimeAsync(35_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("credits every all-mode winner even when the public recap is shortened", async () => {
    const customId = await startDrop("all");
    for (let index = 1; index <= 25; index += 1) await claim(click(customId, String(index)));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints.mock.lastCall[0].winners).toHaveLength(25);
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("and **5 more**");
  });

  it("reports an award failure honestly and lets the next drop start", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    const customId = await startDrop();
    await claim(click(customId, "first"));
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("points could not be saved");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).not.toContain("earned");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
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
