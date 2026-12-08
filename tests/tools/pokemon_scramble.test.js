import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComponentType, MessageFlags } from "discord.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn(), isAdmin: vi.fn(() => true) }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.isAdmin }));

import { __testables, registerPokemonScramble } from "../../tools/pokemon_scramble.js";
import { EVENT_ACCENTS } from "../../shared/event_cards.js";
import { componentsOf, textOf } from "../helpers/discord_components.js";
import { clearGameRequests, getGameQueueState, requestGameStart } from "../../shared/reward_game_queue.js";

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

  it("accepts accented, decomposed, and unaccented spellings without dropping letters", () => {
    for (const name of ["Flabébé", "Flabe\u0301be\u0301", "flabebe"]) {
      expect(normalizeGuess(name)).toBe("FLABEBE");
    }
    for (const name of ["Pokémon", "Poke\u0301mon", "Pokemon"]) {
      expect(normalizeGuess(name)).toBe("POKEMON");
    }
    expect(normalizeGuess("Pokmon")).not.toBe(normalizeGuess("Pokémon"));
  });

  it("filters out forms and multi-word names from the automatic pool", () => {
    expect(isEligiblePokemonName("Pikachu")).toBe(true);
    expect(isEligiblePokemonName("Flabébé")).toBe(true);
    expect(isEligiblePokemonName("Flabe\u0301be\u0301")).toBe(true);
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
    expect(isEligiblePokemonName("GoldenFlabébé")).toBe(false);
    expect(isEligiblePokemonName("Pikachu🦊")).toBe(false);
    expect(isEligiblePokemonName("ピカチュウ")).toBe(false);
  });

  it("loads a non-empty single-token Pokemon pool", () => {
    const names = loadPokemonNames();
    expect(names.length).toBeGreaterThan(100);
    expect(names).toContain("Pikachu");
    expect(names).toContain("Flabébé");
    expect(names).not.toContain("Unown");
    expect(names).not.toContain("Ho-Oh");
    expect(names).not.toContain("Charizard (Mega X)");
  });

  it("chooses lowercase names for display and scrambling", () => {
    const name = choosePokemonName();
    expect(name).toBe(name.toLowerCase());
    expect(/^[\p{L}\p{M}]+$/u.test(name)).toBe(true);
  });

  it("scrambles without changing the normalized answer", () => {
    const word = "Pikachu";
    const scrambled = scrambleWord(word);
    expect(normalizeGuess(scrambled).split("").sort().join("")).toBe(
      normalizeGuess(word).split("").sort().join("")
    );
  });

  it("keeps accents attached when scrambling decomposed Pokémon names", () => {
    const scrambled = scrambleWord("Flabe\u0301be\u0301");
    expect(Array.from(scrambled).sort()).toEqual(Array.from("Flabébé").sort());
    expect(scrambled).toBe(scrambled.normalize("NFC"));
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
    mocks.isAdmin.mockReturnValue(true);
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

  it.each(["flabebe", "FLABÉBÉ", "Flabe\u0301be\u0301"])("awards an accented Pokémon round for the guess %s", async content => {
    const names = loadPokemonNames();
    const index = names.indexOf("Flabébé");
    expect(index).toBeGreaterThanOrEqual(0);
    vi.mocked(Math.random).mockReturnValue((index + 0.5) / names.length);
    const winningGuess = await startChallenge();
    expect(winningGuess.message.content).toBe("flabébé");
    await guess({ message: { ...winningGuess.message, content: "flabb" } });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    await Promise.all([
      guess({ message: { ...winningGuess.message, content } }),
      guess({ message: { ...winningGuess.message, content: "flabebe", author: { id: "late-winner" } } }),
    ]);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith({ guildId: "scramble-wallet", source: "scramble",
      winners: [{ userId: "winner", displayName: "Winner Name" }], points: 1 });
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("flabébé");
  });

  it("reports an award failure and still permits the next challenge", async () => {
    mocks.awardPoints.mockRejectedValueOnce(new Error("Database unavailable"));
    await guess(await startChallenge());
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("points could not be saved");
    expect(textOf(resultMessage.edit.mock.lastCall[0])).not.toContain("earned");
    await startChallenge();
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("keeps a posted challenge active when saving its next run fails", async () => {
    const execute = mocks.execute.getMockImplementation();
    mocks.execute.mockImplementation(async (sql, params) => {
      if (sql.startsWith("UPDATE pokemon_scramble_settings")) throw new Error("Next run unavailable");
      return execute(sql, params);
    });
    const winningGuess = await startChallenge();
    expect(channel.send).toHaveBeenCalledOnce();
    expect(getGameQueueState("scramble-wallet").activeGameId).toBe("pokeword");
    await startChallenge();
    expect(channel.send).toHaveBeenCalledOnce();
    await guess(winningGuess);
    expect(mocks.awardPoints).toHaveBeenCalledOnce();
    expect(getGameQueueState("scramble-wallet").activeGameId).toBeNull();
  });

  it("keeps a newer challenge active when an older challenge finishes after a scheduler restart", async () => {
    const oldGuess = await startChallenge();
    let finishAward;
    mocks.awardPoints.mockImplementationOnce(() => new Promise(resolve => { finishAward = resolve; }));
    const oldFinish = guess(oldGuess);
    __testables.stopScheduler();
    const newGuess = await startChallenge();
    expect(channel.send).toHaveBeenCalledTimes(2);
    finishAward();
    await oldFinish;
    await guess(newGuess);
    expect(mocks.awardPoints).toHaveBeenCalledTimes(2);
    expect(getGameQueueState("scramble-wallet").activeGameId).toBeNull();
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

describe("pokemon scramble cadence and controls", () => {
  let command;
  let guess;
  let row;
  let message;
  let channel;
  let resultMessage;
  let fetchChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.isAdmin.mockReturnValue(true);
    mocks.awardPoints.mockReset().mockResolvedValue(undefined);
    row = {
      guild_id: "scramble-controls", channel_id: "channel", enabled: 0,
      cadence_minutes: 120, cadence_max_minutes: null, duration_seconds: 30,
      next_run_at_ms: 0, updated_by: "host",
    };
    mocks.execute.mockReset().mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT guild_id")) {
        if (sql.includes("WHERE enabled = 1")) {
          return [[...(row.enabled && row.channel_id && row.next_run_at_ms <= params[0] ? [{ ...row }] : [])]];
        }
        return [[{ ...row }]];
      }
      if (sql.startsWith("UPDATE pokemon_scramble_settings")) {
        const columns = sql.match(/ SET (.+) WHERE/)[1].split(", ").map(field => field.split(" = ")[0]);
        columns.forEach((column, index) => { row[column] = params[index]; });
      }
      return [{ affectedRows: 1 }];
    });
    resultMessage = { id: "challenge-controls", edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    fetchChannel = vi.fn(async () => channel);
    message = { guildId: row.guild_id, channelId: "channel", author: { id: "host" }, reply: vi.fn(),
      client: { channels: { fetch: fetchChannel } } };
    registerPokemonScramble({
      listener: () => {},
      onMessage: handler => { guess = handler; },
      expose: ({ handler }) => { command = handler; },
    });
    // Set this test's client while exercising scheduler ticks explicitly.
    __testables.startScheduler({ client: message.client });
    __testables.stopScheduler();
  });

  afterEach(() => {
    clearGameRequests("loot");
    clearGameRequests("trivia");
    __testables.stopScheduler();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(rest) {
    await command({ message, rest, cmd: "!pokeword" });
  }

  it("denies regular users status and config show before reading or creating settings", async () => {
    mocks.isAdmin.mockReturnValue(false);
    await run("status");
    await run("config show");
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(message.reply.mock.calls.flat().join(" ")).toContain("permission");
    expect(message.reply.mock.calls.flat().join(" ")).not.toContain("Next Run");
  });

  it("stores a cadence range, reschedules it, and clears the maximum for a later fixed cadence", async () => {
    row.enabled = 1;
    Math.random.mockReturnValue(0.5);
    await run("config cadence 2h 4h");
    expect(row.cadence_minutes).toBe(120);
    expect(row.cadence_max_minutes).toBe(240);
    expect(row.next_run_at_ms).toBe(Date.now() + 180 * 60_000);
    expect(message.reply.mock.lastCall[0]).toContain("120–240 minutes (random)");
    await run("status");
    expect(message.reply.mock.lastCall[0]).toContain("120–240 minutes (random)");

    await run("config cadence 2h");
    expect(row.cadence_max_minutes).toBeNull();
    expect(row.next_run_at_ms).toBe(Date.now() + 120 * 60_000);
    await run("config show");
    expect(message.reply.mock.lastCall[0]).toContain("Cadence: **120 minutes**");
    expect(message.reply.mock.lastCall[0]).not.toContain("(random)");
  });

  it("rejects reversed or extra cadence arguments without updating settings", async () => {
    await run("config cadence 4h 2h");
    await run("config cadence 2h 4h extra");
    await run("config cadence 4m");
    expect(mocks.execute.mock.calls.filter(([sql]) => sql.startsWith("UPDATE"))).toHaveLength(0);
    expect(row.cadence_minutes).toBe(120);
    expect(message.reply).toHaveBeenCalledTimes(3);
  });

  it("persists an optional enable delay and starts only when it becomes due", async () => {
    const nowMs = Date.now();
    await run("config enabled on 1h");
    expect(row.enabled).toBe(1);
    expect(row.next_run_at_ms).toBe(nowMs + 3_600_000);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_599_999);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await __testables.schedulerTick();
    expect(channel.send).toHaveBeenCalledOnce();
  });

  it("enables without a delay as soon as possible and samples a new range for each challenge", async () => {
    row.cadence_max_minutes = 240;
    await run("config enabled on");
    await vi.advanceTimersByTimeAsync(0);
    expect(channel.send).toHaveBeenCalledOnce();
    expect(row.next_run_at_ms).toBe(Date.now() + 120 * 60_000);
    await guess({ message: { ...message, content: choosePokemonName() } });
    Math.random.mockReturnValue(0.99);
    await run("run now");
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(row.next_run_at_ms).toBe(Date.now() + 239 * 60_000);
  });

  it("disabling cancels a queued word and lets an active challenge finish and award its point", async () => {
    let releaseLoot;
    await requestGameStart({ guildId: row.guild_id, gameId: "loot", start: async ({ release }) => {
      releaseLoot = release;
      return { ok: true };
    } });
    row.enabled = 1;
    await __testables.schedulerTick();
    expect(getGameQueueState(row.guild_id).queuedGameId).toBe("pokeword");
    await run("config enabled off");
    expect(row.enabled).toBe(0);
    expect(row.next_run_at_ms).toBe(0);
    expect(getGameQueueState(row.guild_id).queuedGameId).toBeNull();
    releaseLoot();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();

    await run("run now");
    const answer = choosePokemonName();
    await run("config enabled off");
    expect(resultMessage.edit).not.toHaveBeenCalled();
    await guess({ message: { ...message, content: answer } });
    expect(mocks.awardPoints).toHaveBeenCalledOnce();
    expect(textOf(resultMessage.edit.mock.lastCall[0])).toContain("earned **1 point**");
  });

  it.each([
    ["config enabled on 1h", 60],
    ["config cadence 2h 4h", 120],
  ])("replaces a queued scheduled challenge when %s moves the next run into the future", async (rest, minutes) => {
    let releaseLoot;
    await requestGameStart({ guildId: row.guild_id, gameId: "loot", start: async ({ release }) => {
      releaseLoot = release;
      return { ok: true };
    } });
    row.enabled = 1;
    await __testables.schedulerTick();
    expect(getGameQueueState(row.guild_id).queuedGameId).toBe("pokeword");
    const reconfiguredAtMs = Date.now();
    await run(rest);
    expect(row.next_run_at_ms).toBe(reconfiguredAtMs + minutes * 60_000);
    expect(getGameQueueState(row.guild_id).queuedGameId).toBeNull();
    releaseLoot();
    await vi.advanceTimersByTimeAsync(30_000);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 30_000);
    await __testables.schedulerTick();
    expect(channel.send).toHaveBeenCalledOnce();
  });

  it("reloads settings when a queued manual challenge starts while automatic games are disabled", async () => {
    let releaseLoot;
    await requestGameStart({ guildId: row.guild_id, gameId: "loot", start: async ({ release }) => {
      releaseLoot = release;
      return { ok: true };
    } });
    await run("run now");
    expect(message.reply.mock.lastCall[0]).toContain("30 seconds after the active game finishes");
    row.channel_id = "new-channel";
    row.duration_seconds = 60;
    releaseLoot();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchChannel).toHaveBeenCalledExactlyOnceWith("new-channel");
    expect(channel.send).toHaveBeenCalledOnce();
    expect(textOf(channel.send.mock.lastCall[0])).toContain(`<t:${Math.floor((Date.now() + 60_000) / 1000)}:R>`);
  });
});
