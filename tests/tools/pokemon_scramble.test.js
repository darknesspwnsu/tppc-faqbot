import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));

import { __testables, registerPokemonScramble } from "../../tools/pokemon_scramble.js";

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

  it("renders challenge states", () => {
    expect(renderChallenge({ scramble: "KIPACHU", durationSeconds: 30 })).toContain("30s");
    expect(renderChallenge({ scramble: "KIPACHU", durationSeconds: 30, endsAtMs: 30_000 })).toContain("<t:30:R>");
    expect(renderSuccess({ word: "Pikachu", userId: "123" })).toContain("<@123>");
    expect(renderFailure({ word: "Pikachu" })).toContain("Nobody managed to unscramble");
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
    expect(resultMessage.edit.mock.lastCall[0]).toContain("earned **1 point**");
  });

  it("reports an award failure and still permits the next challenge", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    await guess(await startChallenge());
    expect(resultMessage.edit.mock.lastCall[0]).toContain("points could not be saved");
    expect(resultMessage.edit.mock.lastCall[0]).not.toContain("earned");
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
