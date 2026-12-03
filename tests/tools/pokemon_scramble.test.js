import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComponentType, MessageFlags } from "discord.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));

import { __testables, registerPokemonScramble } from "../../tools/pokemon_scramble.js";
import { EVENT_ACCENTS } from "../../shared/event_cards.js";
import { componentsOf, textOf } from "../helpers/discord_components.js";

const {
  normalizeGuess,
  scrambleWord,
  isEligiblePokemonName,
  loadPokemonNames,
  choosePokemonName,
  parseMinutes,
  parseSeconds,
  buildCadencePatch,
  renderChallenge,
  renderSuccess,
  renderFailure,
} = __testables;

describe("pokemon scramble helpers", () => {
  it("normalizes guesses case-insensitively and ignores punctuation", () => {
    expect(normalizeGuess("Mr. Mime")).toBe("MRMIME");
    expect(normalizeGuess("far-fetch'd")).toBe("FARFETCHD");
  });

  it("filters out forms and multi-word names from the automatic pool", () => {
    expect(isEligiblePokemonName("Pikachu")).toBe(true);
    expect(isEligiblePokemonName("Abra")).toBe(false);
    expect(isEligiblePokemonName("Mew")).toBe(false);
    expect(isEligiblePokemonName("Unown")).toBe(false);
    expect(isEligiblePokemonName("Charizard (Mega X)")).toBe(false);
    expect(isEligiblePokemonName("Mr. Mime")).toBe(false);
    expect(isEligiblePokemonName("Ho-Oh")).toBe(false);
    expect(isEligiblePokemonName("Porygon-Z")).toBe(false);
    expect(isEligiblePokemonName("Porygon2")).toBe(false);
    expect(isEligiblePokemonName("Type: Null")).toBe(false);
    expect(isEligiblePokemonName("GoldenPikachu")).toBe(false);
  });

  it("loads a non-empty single-token Pokemon pool", () => {
    const names = loadPokemonNames();
    expect(names.length).toBeGreaterThan(100);
    expect(names).toContain("Pikachu");
    expect(names).not.toContain("Unown");
    expect(names).not.toContain("Ho-Oh");
    expect(names).not.toContain("Charizard (Mega X)");
  });

  it("chooses lowercase names for display and scrambling", () => {
    const name = choosePokemonName();
    expect(name).toBe(name.toLowerCase());
    expect(/^[a-z]+$/.test(name)).toBe(true);
  });

  it("scrambles without changing the normalized answer", () => {
    const word = "Pikachu";
    const scrambled = scrambleWord(word);
    expect(normalizeGuess(scrambled).split("").sort().join("")).toBe(
      normalizeGuess(word).split("").sort().join("")
    );
  });

  it("parses cadence minutes and challenge seconds", () => {
    expect(parseMinutes("2h")).toBe(120);
    expect(parseMinutes("45")).toBe(45);
    expect(parseSeconds("30s")).toBe(30);
    expect(parseSeconds("30")).toBe(30);
  });

  it("reschedules the next run when cadence changes while enabled", () => {
    expect(buildCadencePatch({ minutes: 5, enabled: true, nowMs: 1_000 })).toEqual({
      cadenceMinutes: 5,
      nextRunAtMs: 301_000,
    });
    expect(buildCadencePatch({ minutes: 5, enabled: false, nowMs: 1_000 })).toEqual({
      cadenceMinutes: 5,
    });
  });

  it("renders a native card with a prominent puzzle, chat instructions, reward, and relative deadline", () => {
    const card = renderChallenge({ scramble: "KIPACHU", durationSeconds: 30, endsAtMs: 30_000 });
    expect(card.flags).toBe(MessageFlags.IsComponentsV2);
    expect(card).not.toHaveProperty("content");
    expect(card).not.toHaveProperty("embeds");
    expect(card.allowedMentions).toEqual({ parse: [], repliedUser: false });
    expect(componentsOf(card, ComponentType.Container)[0].accent_color).toBe(EVENT_ACCENTS.scramble);
    expect(componentsOf(card, ComponentType.Separator)).toHaveLength(1);
    expect(textOf(card)).toContain("Pokémon Word Challenge");
    expect(textOf(card)).toContain("# KIPACHU");
    expect(textOf(card)).toContain("Type your answer in this channel. The first correct answer wins.");
    expect(textOf(card)).toContain("**Reward:** 1 point");
    expect(textOf(card)).toContain("**Ends:** <t:30:R>");
    expect(textOf(renderChallenge({ scramble: "KIPACHU", durationSeconds: 30 }))).toContain("30s");
  });

  it("renders matching solved and expired cards that reveal the answer and remove the active deadline", () => {
    const solved = renderSuccess({ word: "Pikachu", userId: "123" });
    const expired = renderFailure({ word: "Pikachu" });
    for (const card of [solved, expired]) {
      expect(card.flags).toBe(MessageFlags.IsComponentsV2);
      expect(componentsOf(card, ComponentType.Container)[0].accent_color).toBe(EVENT_ACCENTS.scramble);
      expect(componentsOf(card, ComponentType.Separator)).toHaveLength(1);
      expect(textOf(card)).toContain("# Pikachu");
      expect(textOf(card)).not.toContain("**Ends:**");
      expect(textOf(card)).not.toContain("Type your answer");
    }
    expect(textOf(solved)).toContain("Pokémon Word Challenge — Solved");
    expect(textOf(solved)).toContain("<@123> solved it and earned **1 point**!");
    expect(textOf(expired)).toContain("Pokémon Word Challenge — Time’s up");
    expect(textOf(expired)).toContain("Nobody managed to unscramble");
    expect(textOf(expired)).toContain("No points awarded");
  });

  it("distinguishes a solved puzzle with an unsaved reward without claiming points were earned", () => {
    const card = renderSuccess({ word: "Pikachu", userId: "123", awardFailed: true });
    expect(card.flags).toBe(MessageFlags.IsComponentsV2);
    expect(componentsOf(card, ComponentType.Container)[0].accent_color).toBe(EVENT_ACCENTS.error);
    expect(textOf(card)).toContain("<@123> solved it.");
    expect(textOf(card)).toContain("points could not be saved");
    expect(textOf(card)).toContain("Please ask staff for help");
    expect(textOf(card)).not.toContain("earned");
    expect(textOf(card)).not.toContain("added to their wallet");
  });
});

describe("pokemon scramble wallet rewards", () => {
  let command;
  let guess;
  let channel;
  let resultMessage;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.awardPoints.mockReset().mockResolvedValue(undefined);
    mocks.execute.mockReset().mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT guild_id")) {
        return [[{ guild_id: params[0], channel_id: "channel", duration_seconds: 30 }]];
      }
      return [{ affectedRows: 1 }];
    });
    resultMessage = { id: "challenge", edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    registerPokemonScramble({
      listener: () => {},
      onMessage: handler => { guess = handler; },
      expose: ({ handler }) => { command = handler; },
    });
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function startChallenge() {
    const word = choosePokemonName();
    await command({ message: { guildId: "scramble-wallet", channelId: "channel", author: { id: "host" }, reply: vi.fn(),
      client: { channels: { fetch: vi.fn(async () => channel) } } }, rest: "run now", cmd: "!pokeword" });
    return { message: { guildId: "scramble-wallet", channelId: "channel", content: word,
      author: { id: "winner", username: "Winner" }, member: { displayName: "Winner Name" } } };
  }

  it("credits the first correct guess to the shared wallet once", async () => {
    const winningGuess = await startChallenge();
    await Promise.all([guess(winningGuess), guess(winningGuess)]);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "scramble-wallet", source: "scramble",
      winners: [{ userId: "winner", displayName: "Winner Name" }], points: 1 });
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("earned **1 point**");
    expect(channel.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(resultMessage.delete).not.toHaveBeenCalled();
  });

  it("reports an award failure and still permits the next challenge", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    await guess(await startChallenge());
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("points could not be saved");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).not.toContain("earned");
    await startChallenge();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("accepts normalized guesses only from non-bots in the challenge channel", async () => {
    const winningGuess = await startChallenge();
    await guess({ message: { ...winningGuess.message, channelId: "elsewhere" } });
    await guess({ message: { ...winningGuess.message, guildId: "another-guild" } });
    await guess({ message: { ...winningGuess.message, author: { ...winningGuess.message.author, bot: true } } });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(resultMessage.edit).not.toHaveBeenCalled();
    await guess({ message: { ...winningGuess.message, content: winningGuess.message.content.toUpperCase().split("").join("-") } });
    expect(mocks.awardPoints).toHaveBeenCalledOnce();
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("Solved");
  });

  it("edits the original card at expiry and deletes it five seconds later without awarding points", async () => {
    const lateGuess = await startChallenge();
    expect(textOf(channel.send.mock.calls[0][0])).toContain("**Ends:** <t:");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(resultMessage.edit).not.toHaveBeenCalled();
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.edit).toHaveBeenCalledOnce();
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("Time’s up");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain(lateGuess.message.content);
    expect(channel.send).toHaveBeenCalledOnce();
    await guess(lateGuess);
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(resultMessage.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resultMessage.delete).toHaveBeenCalledOnce();
    await startChallenge();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("resets only the scramble leaderboard and keeps wallet points unchanged", async () => {
    const reply = vi.fn();
    await command({ message: { guildId: "scramble-wallet", reply }, rest: "reset scores", cmd: "!pokeword" });
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith("DELETE FROM pokemon_scramble_scores WHERE guild_id = ?", ["scramble-wallet"]);
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(reply.mock.lastCall[0]).toContain("Wallet points are unchanged");
  });
});
