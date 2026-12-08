import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));

import { __testables, registerTrivia } from "../../tools/trivia.js";
import { buttonsOf, textOf } from "../helpers/discord_components.js";

describe("trivia answer locking", () => {
  let command;
  let answer;
  let channel;
  let fetchChannel;
  let resultMessage;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-17T12:00:00Z"));
    mocks.awardPoints.mockReset().mockResolvedValue(undefined);
    mocks.execute.mockReset().mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT question_id")) return [[]];
      if (sql.includes("SELECT guild_id")) {
        return [[{ guild_id: params[0], channel_id: "channel", duration_seconds: 30,
          category: "pokemon", difficulty: "easy" }]];
      }
      return [{ affectedRows: 1 }];
    });
    resultMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    fetchChannel = vi.fn(async (channelId) => channelId === "channel" ? channel : null);
    registerTrivia({
      listener: () => {},
      component: (_prefix, handler) => { answer = handler; },
      expose: ({ handler }) => { command = handler; },
    });
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function startRound(guildId = "guild", difficulty = "easy") {
    await command({
      message: { guildId, channelId: "channel", author: { id: "host" }, reply: vi.fn(),
        client: { channels: { fetch: (...args) => fetchChannel(...args) } } },
      rest: `run now pokemon ${difficulty}`, cmd: "!trivia",
    });
    return buttonsOf(channel.send.mock.lastCall[0]).map((button) => button.custom_id);
  }

  function click(customId, userId = "user", guildId = "guild", reply = vi.fn(async () => {})) {
    return { interaction: { customId, guildId, user: { id: userId, username: userId },
      isButton: () => true, reply } };
  }

  it("locks the first answer even when two different clicks arrive together", async () => {
    const buttons = await startRound();
    const first = click(buttons[0]);
    const second = click(buttons[1]);
    await Promise.all([answer(first), answer(second)]);
    expect(first.interaction.reply.mock.lastCall[0].content).toContain("Answer recorded: **A**. Your answer is final.");
    expect(second.interaction.reply.mock.lastCall[0].content).toContain("Your answer is locked: **A**");
    expect(first.interaction.reply.mock.lastCall[0].flags).toBe(64);
    expect(second.interaction.reply.mock.lastCall[0].flags).toBe(64);
    expect(resultMessage.edit).not.toHaveBeenCalled();
    expect(channel.send.mock.lastCall[0].allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(textOf(channel.send.mock.lastCall[0])).not.toContain("<@user>");

    await vi.advanceTimersByTimeAsync(30_000);
    const result = resultMessage.edit.mock.lastCall[0];
    const firstWasCorrect = buttonsOf(result)[0].style === 3;
    expect(textOf(result)).toContain("Responses: **1**");
    expect(textOf(result).includes("<@user>")).toBe(firstWasCorrect);
  });

  it("rejects repeated clicks while allowing another participant and another guild", async () => {
    const buttons = await startRound();
    await answer(click(buttons[0]));
    const repeat = click(buttons[0]);
    await answer(repeat);
    expect(repeat.interaction.reply.mock.lastCall[0].content).toContain("locked: **A**");
    const otherUser = click(buttons[1], "other");
    await answer(otherUser);
    expect(otherUser.interaction.reply.mock.lastCall[0].content).toContain("Answer recorded: **B**");
    const otherGuildButtons = await startRound("other-guild");
    const otherGuild = click(otherGuildButtons[2], "user", "other-guild");
    await answer(otherGuild);
    expect(otherGuild.interaction.reply.mock.lastCall[0].content).toContain("Answer recorded: **C**");
  });

  it("rejects old buttons and answers at the deadline", async () => {
    const buttons = await startRound();
    const stale = click("trivia:answer:old-round:0");
    await answer(stale);
    expect(stale.interaction.reply.mock.lastCall[0].content).toContain("has ended");
    vi.setSystemTime(Date.now() + 30_000);
    const late = click(buttons[0]);
    await answer(late);
    expect(late.interaction.reply.mock.lastCall[0].content).toContain("has ended");
  });

  it("initializes new servers with a 30-second window and documents the rules", async () => {
    const reply = vi.fn(async () => {});
    await command({ message: { guildId: "new-guild", channelId: "channel", reply }, rest: "status", cmd: "!trivia" });
    const insert = mocks.execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO trivia_settings"));
    expect(insert[1][3]).toBe(30);
    await command({ message: { guildId: "guild", reply }, rest: "help", cmd: "!trivia" });
    expect(reply.mock.lastCall[0]).toContain("Your first answer is final. The default answer window is 30 seconds.");
  });

  it.each([["easy", 1], ["medium", 2], ["hard", 2]])("credits correct %s answers to the shared wallet using the configured reward", async (difficulty, points) => {
    const buttons = await startRound("guild", difficulty);
    for (const [index, customId] of buttons.entries()) await answer(click(customId, `user-${index}`));
    await vi.advanceTimersByTimeAsync(30_000);
    const result = resultMessage.edit.mock.lastCall[0];
    const correctIndex = buttonsOf(result).findIndex(button => button.style === 3);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "guild", source: "trivia",
      winners: [{ userId: `user-${correctIndex}`, displayName: `user-${correctIndex}` }], points });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("awards multiple Unicode-named winners in the configured channel when staff start from another channel", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const guildId = "cross-channel-rewards";
    const configuredChannelId = "trivia-channel";
    mocks.execute.mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT question_id")) return [[]];
      if (sql.includes("SELECT guild_id")) {
        return [[{ guild_id: params[0], channel_id: configuredChannelId, duration_seconds: 30,
          category: "all", difficulty: "medium" }]];
      }
      return [{ affectedRows: 1 }];
    });
    const question = __testables.resolveQuestionSelection({ category: "pokemon", difficulty: "medium" });
    const sourceChannel = { send: vi.fn() };
    fetchChannel.mockImplementation(async (channelId) => channelId === configuredChannelId ? channel : null);
    const reply = vi.fn();
    await command({
      message: { guildId, channelId: "staff-channel", channel: sourceChannel, author: { id: "host" }, reply,
        client: { channels: { fetch: (...args) => fetchChannel(...args) } } },
      rest: "run now pokemon", cmd: "!trivia",
    });
    expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(configuredChannelId);
    expect(sourceChannel.send).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    const posted = channel.send.mock.lastCall[0];
    expect(textOf(posted)).toContain(question.question);
    expect(textOf(posted)).toContain("**Difficulty:** medium · **Reward:** 2 points");
    const correctButton = buttonsOf(posted)[question.answerIndex].custom_id;
    const winners = [
      { userId: "unicode-winner", displayName: "ᶠₐᶜₑ" },
      { userId: "emoji-winner", displayName: "Trainer 🦊" },
    ];
    for (const winner of winners) {
      const response = click(correctButton, winner.userId, guildId);
      response.interaction.channelId = configuredChannelId;
      response.interaction.member = { displayName: winner.displayName };
      await answer(response);
    }
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId, source: "trivia", winners, points: 2 });
    const result = resultMessage.edit.mock.lastCall[0];
    expect(textOf(result)).toContain("<@unicode-winner>, <@emoji-winner> earned **2 points each**!");
    expect(textOf(result)).toContain("Responses: **2**");
    expect(buttonsOf(result).every(button => button.disabled)).toBe(true);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("deletes unanswered trivia five seconds after closing its original card", async () => {
    const buttons = await startRound();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(resultMessage.edit).not.toHaveBeenCalled();
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const result = resultMessage.edit.mock.lastCall[0];
    expect(textOf(result)).toContain("No answers were submitted.");
    expect(buttonsOf(result).map((button) => button.custom_id)).toEqual(buttons);
    expect(buttonsOf(result).every((button) => button.disabled)).toBe(true);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "guild", source: "trivia", winners: [], points: 1 });
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("also deletes trivia with only wrong answers five seconds after closing", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const question = __testables.resolveQuestionSelection({ category: "pokemon", difficulty: "easy" });
    const guildId = "wrong-only-cleanup";
    const buttons = await startRound(guildId);
    expect(textOf(channel.send.mock.lastCall[0])).toContain(question.question);
    await answer(click(buttons[(question.answerIndex + 1) % 4], "wrong-user", guildId));
    await vi.advanceTimersByTimeAsync(30_000);
    const result = resultMessage.edit.mock.lastCall[0];
    expect(textOf(result)).toContain("Nobody answered correctly in time.");
    expect(textOf(result)).toContain("Responses: **1**");
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId, source: "trivia", winners: [], points: 1 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
  });

  it("starts the cleanup delay only after the ended result is shown", async () => {
    let showResult;
    resultMessage.edit.mockImplementationOnce(() => new Promise((resolve) => { showResult = resolve; }));
    await startRound();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    showResult();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
  });

  it.each(["rejected", "thrown", "missing", "non-promise"])("handles %s deletion without affecting the next active trivia round", async (failure) => {
    const expiredMessage = resultMessage;
    const deleteMessage = expiredMessage.delete;
    const error = new Error("Missing permissions");
    if (failure === "missing") delete expiredMessage.delete;
    else deleteMessage.mockImplementationOnce(failure === "thrown"
      ? () => { throw error; }
      : failure === "rejected" ? async () => { throw error; } : () => undefined);
    await startRound();
    await vi.advanceTimersByTimeAsync(30_000);
    const nextMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel.send.mockResolvedValueOnce(nextMessage);
    const nextButtons = await startRound();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deleteMessage).toHaveBeenCalledTimes(failure === "missing" ? 0 : 1);
    expect(nextMessage.delete).not.toHaveBeenCalled();
    expect(nextMessage.edit).not.toHaveBeenCalled();
    for (const [index, customId] of nextButtons.entries()) await answer(click(customId, `next-user-${index}`));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(textOf(nextMessage.edit.mock.lastCall[0])).toContain("earned **1 point**");
    expect(nextMessage.delete).not.toHaveBeenCalled();
  });

  it("still cleans up unwon trivia five seconds after its ended result edit fails", async () => {
    resultMessage.edit.mockRejectedValueOnce(new Error("Missing permissions"));
    await startRound();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledTimes(1);
    await startRound();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("retains unwon trivia if awarding points fails", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    await startRound();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(resultMessage.edit).toHaveBeenCalledTimes(1);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("reports a wallet award failure while still finishing the round", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    const guildId = "failed-unicode-award";
    const question = __testables.resolveQuestionSelection({ category: "pokemon", difficulty: "easy" });
    const buttons = await startRound(guildId);
    const winners = [
      { userId: "unicode-winner", displayName: "ᶠₐᶜₑ" },
      { userId: "emoji-winner", displayName: "Trainer 🦊" },
    ];
    for (const winner of winners) {
      const response = click(buttons[question.answerIndex], winner.userId, guildId);
      response.interaction.member = { displayName: winner.displayName };
      await answer(response);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId, source: "trivia", winners, points: 1 });
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("<@unicode-winner>, <@emoji-winner> answered correctly");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("points could not be saved");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).not.toContain("earned");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await startRound(guildId);
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("credits every correct participant when the recap shortens the public winner list", async () => {
    const buttons = await startRound();
    for (let index = 0; index < 100; index += 1) {
      await answer(click(buttons[index % 4], `user-${index}`));
    }
    await vi.advanceTimersByTimeAsync(30_000);
    const result = resultMessage.edit.mock.lastCall[0];
    const correctIndex = buttonsOf(result).findIndex(button => button.style === 3);
    const winners = Array.from({ length: 100 }, (_, index) => index)
      .filter(index => index % 4 === correctIndex)
      .map(index => ({ userId: `user-${index}`, displayName: `user-${index}` }));
    expect(winners).toHaveLength(25);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "guild", source: "trivia", winners, points: 1 });
    expect(textOf(result)).toContain("Responses: **100**");
    expect(textOf(result).match(/<@user-\d+>/g)).toHaveLength(20);
    expect(textOf(result)).toContain("and **5 more**");
    expect(result.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(buttonsOf(result).every(button => button.disabled)).toBe(true);
  });

  it("resets only trivia leaderboard scores and keeps wallet points unchanged", async () => {
    const reply = vi.fn();
    await command({ message: { guildId: "guild", reply }, rest: "reset scores", cmd: "!trivia" });
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith("DELETE FROM trivia_scores WHERE guild_id = ?", ["guild"]);
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(reply.mock.lastCall[0]).toContain("Wallet points are unchanged");
  });

  it("remembers twenty posted questions per guild independently", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    for (const difficulty of ["easy", "hard"]) {
      const posted = [];
      for (let round = 0; round < 21; round += 1) {
        await startRound(`variety-guild-${difficulty}`, difficulty);
        const question = textOf(channel.send.mock.lastCall[0]).split("\n").find((line) => line.startsWith("### "));
        expect(posted.slice(-20)).not.toContain(question);
        posted.push(question);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      await startRound(`independent-guild-${difficulty}`, difficulty);
      expect(textOf(channel.send.mock.lastCall[0]).split("\n").find((line) => line.startsWith("### "))).toBe(posted[0]);
    }
  });
});
