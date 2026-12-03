import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buttonsOf } from "../helpers/discord_components.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn(), privileged: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.privileged }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), serializeError: error => ({ message: error.message }) } }));

const NOW = Date.UTC(2026, 11, 3, 15);
const GUILD = "three-game-scheduling";
const tableByGame = { trivia: "trivia_settings", loot: "loot_settings", pokeword: "pokemon_scramble_settings" };

describe("scheduling across trivia, loot and word challenges", () => {
  let modules, commands, handlers, rows, channels, queue, failHistory;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    failHistory = false;
    rows = Object.fromEntries(Object.entries(tableByGame).map(([game, table]) => [table, {
      guild_id: GUILD, channel_id: game, enabled: 0, cadence_minutes: 180, cadence_max_minutes: null,
      duration_seconds: 30, claim_seconds: 30, mode: "first", category: "tppc", difficulty: "easy",
      next_run_at_ms: 0, updated_by: "host",
    }]));
    mocks.privileged.mockReturnValue(true);
    mocks.awardPoints.mockResolvedValue(undefined);
    mocks.execute.mockImplementation(async (sql, params = []) => {
      const table = Object.values(tableByGame).find(name => sql.includes(`FROM ${name}`));
      if (sql.includes("SELECT guild_id") && table) {
        const row = rows[table];
        if (sql.includes("WHERE enabled = 1")) return [row.enabled && row.next_run_at_ms <= params[0] ? [{ ...row }] : []];
        return [[{ ...row }]];
      }
      const update = /^UPDATE (\w+_settings) SET/.exec(sql);
      if (update) {
        const fields = [...sql.matchAll(/(\w+) = \?/g)].slice(0, -1);
        fields.forEach(([, field], index) => { rows[update[1]][field] = params[index]; });
      }
      if (sql.includes("SELECT question_id")) {
        if (failHistory) throw new Error("History unavailable");
        return [[]];
      }
      return [{ affectedRows: 1 }];
    });
    channels = Object.fromEntries(Object.keys(tableByGame).map(game => [game, {
      isTextBased: () => true,
      send: vi.fn(async () => ({ id: game, edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) })),
    }]));
    const client = { channels: { fetch: vi.fn(async id => channels[id]) } };
    commands = {}; handlers = {};
    const register = game => ({
      listener: callback => callback({ message: { guildId: GUILD, client } }),
      component: (_id, callback) => { handlers[game] = callback; },
      onMessage: callback => { handlers[game] = callback; },
      expose: ({ handler }) => { commands[game] = handler; },
    });
    const [trivia, loot, word] = await Promise.all([
      import("../../tools/trivia.js"), import("../../tools/loot.js"), import("../../tools/pokemon_scramble.js"),
    ]);
    trivia.registerTrivia(register("trivia"));
    loot.registerLoot(register("loot"));
    word.registerPokemonScramble(register("pokeword"));
    modules = { trivia: trivia.__testables, loot: loot.__testables, pokeword: word.__testables };
    queue = await import("../../shared/reward_game_queue.js");
  });

  afterEach(() => {
    for (const module of Object.values(modules)) module.stopScheduler();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setting(game) {
    const row = rows[tableByGame[game]];
    return { guildId: GUILD, channelId: game, enabled: !!row.enabled,
      cadenceMinutes: row.cadence_minutes, cadenceMaxMinutes: row.cadence_max_minutes,
      durationSeconds: 30, claimSeconds: 30, mode: "first", category: "tppc", difficulty: "easy", updatedBy: "host" };
  }

  async function run(game, rest) {
    const message = { guildId: GUILD, channelId: game, author: { id: "host" }, reply: vi.fn(async () => {}) };
    await commands[game]({ message, rest, cmd: `!${game}` });
    return message;
  }

  async function finishChest() {
    const customId = buttonsOf(channels.loot.send.mock.lastCall[0])[0].custom_id;
    await handlers.loot({ interaction: { guildId: GUILD, customId, isButton: () => true,
      user: { id: "winner", username: "Winner" }, reply: vi.fn(async () => {}) } });
  }

  it("queues the second game across different channels, skips the third round, and respects an early win", async () => {
    Object.values(rows).forEach(row => { row.enabled = 1; });
    expect(await modules.loot.postLoot(setting("loot"), {}, { scheduled: true })).toMatchObject({ ok: true });
    expect(await modules.trivia.postTrivia(setting("trivia"), {}, { scheduled: true })).toMatchObject({ reason: "queued" });
    await modules.pokeword.schedulerTick();
    expect(rows.pokemon_scramble_settings.next_run_at_ms).toBe(NOW + 180 * 60_000);
    await modules.trivia.schedulerTick();
    expect(rows.trivia_settings.next_run_at_ms).toBe(0);
    expect(channels.trivia.send).not.toHaveBeenCalled();
    expect(channels.pokeword.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    await finishChest();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(channels.trivia.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(channels.trivia.send).toHaveBeenCalledOnce();
    expect(rows.trivia_settings.next_run_at_ms).toBe(NOW + 35_000 + 180 * 60_000);
    expect(channels.pokeword.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(queue.__testables.guildCount()).toBe(0);
  });

  it("releases a failed queued trivia start and schedules its next attempt without consuming a question", async () => {
    rows.trivia_settings.enabled = 1;
    await modules.loot.postLoot(setting("loot"));
    await modules.trivia.postTrivia(setting("trivia"), {}, { scheduled: true });
    failHistory = true;
    await finishChest();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channels.trivia.send).not.toHaveBeenCalled();
    expect(rows.trivia_settings.next_run_at_ms).toBe(NOW + 30_000 + 180 * 60_000);
    expect(mocks.execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO trivia_question_history"))).toBe(false);
    expect(queue.__testables.guildCount()).toBe(0);
  });

  it.each([
    ["trivia", "pokeword", "loot"],
    ["pokeword", "loot", "trivia"],
  ])("serializes simultaneous scheduler ticks in order %s, %s, %s", async (first, second, third) => {
    Object.values(rows).forEach(row => { row.enabled = 1; });
    await Promise.all([first, second, third].map(game => modules[game].schedulerTick()));
    expect(channels[first].send).toHaveBeenCalledOnce();
    expect(channels[second].send).not.toHaveBeenCalled();
    expect(channels[third].send).not.toHaveBeenCalled();
    expect(queue.getGameQueueState(GUILD)).toEqual({ activeGameId: first, queuedGameId: second });
    expect(rows[tableByGame[third]].next_run_at_ms).toBe(NOW + 180 * 60_000);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(channels[second].send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(channels[second].send).toHaveBeenCalledOnce();
    expect(channels[third].send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(queue.__testables.guildCount()).toBe(0);
  });

  it.each(["trivia", "loot", "pokeword"])("restricts %s status before any settings access", async game => {
    mocks.privileged.mockReturnValue(false);
    const message = await run(game, "status");
    expect(message.reply.mock.lastCall[0]).toMatch(/permission|restricted/);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("sets trivia ranges, resamples within bounds, and clears the range when the maximum is omitted", async () => {
    rows.trivia_settings.enabled = 1;
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    await run("trivia", "config cadence 2h 4h");
    expect(rows.trivia_settings).toMatchObject({ cadence_minutes: 120, cadence_max_minutes: 240, next_run_at_ms: NOW + 240 * 60_000 });
    await run("trivia", "config cadence 3h");
    expect(rows.trivia_settings).toMatchObject({ cadence_minutes: 180, cadence_max_minutes: null, next_run_at_ms: NOW + 180 * 60_000 });
  });

  it("starts trivia ASAP when delay is omitted and saves an explicit one-time delay", async () => {
    await run("trivia", "config enabled on 1h");
    expect(rows.trivia_settings.next_run_at_ms).toBe(NOW + 3_600_000);
    expect(channels.trivia.send).not.toHaveBeenCalled();
    await run("trivia", "config enabled on");
    await vi.advanceTimersByTimeAsync(0);
    expect(channels.trivia.send).toHaveBeenCalledOnce();
  });

  it.each(["config enabled off", "config enabled on 1h", "config cadence 2h 4h"])("cancels an older queued trivia request on %s", async config => {
    rows.trivia_settings.enabled = 1;
    await modules.loot.postLoot(setting("loot"));
    await modules.trivia.postTrivia(setting("trivia"), {}, { scheduled: true });
    await run("trivia", config);
    expect(queue.getGameQueueState(GUILD).queuedGameId).toBeNull();
    await finishChest();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(channels.trivia.send).not.toHaveBeenCalled();
  });
});
