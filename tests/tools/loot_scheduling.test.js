import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buttonsOf, textOf } from "../helpers/discord_components.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), awardPoints: vi.fn(), privileged: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../tools/points_store.js", () => ({ awardPoints: mocks.awardPoints }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.privileged }));
vi.mock("../../shared/logger.js", () => ({ logger: {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), serializeError: error => ({ message: error.message }),
} }));

import { __testables, registerLoot } from "../../tools/loot.js";
import { clearGameRequests, getGameQueueState, requestGameStart } from "../../shared/reward_game_queue.js";

const GUILD_ID = "loot-scheduling";
const NOW = Date.UTC(2026, 11, 3, 15);

describe("loot scheduling and staff controls", () => {
  let row;
  let command;
  let claim;
  let channels;
  let channel;
  let resultMessage;
  let failUpdates;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    failUpdates = false;
    row = {
      guild_id: GUILD_ID, channel_id: "11", enabled: 0,
      cadence_minutes: 180, cadence_max_minutes: null,
      claim_seconds: 30, mode: "random", next_run_at_ms: 0, updated_by: "host",
    };
    mocks.privileged.mockReturnValue(true);
    mocks.awardPoints.mockResolvedValue(undefined);
    mocks.execute.mockImplementation(async (sql, params) => {
      if (sql.includes("SELECT guild_id")) {
        if (sql.includes("WHERE enabled = 1")) {
          const due = row.enabled && row.channel_id && (!row.next_run_at_ms || row.next_run_at_ms <= params[0]);
          return [due ? [{ ...row }] : []];
        }
        return [[{ ...row }]];
      }
      if (sql.startsWith("UPDATE loot_settings")) {
        if (failUpdates) throw new Error("Database unavailable");
        const fields = [...sql.matchAll(/(\w+) = \?/g)].slice(0, -1);
        fields.forEach(([_, field], index) => { row[field] = params[index]; });
      }
      if (sql.includes("FROM loot_scores")) return [[]];
      return [{ affectedRows: 1 }];
    });
    resultMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    channel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    channels = new Map([["11", channel]]);
    registerLoot({
      listener: () => {},
      component: (_prefix, handler) => { claim = handler; },
      expose: ({ handler }) => { command = handler; },
    });
    // Set the client without touching settings or starting scheduler timers.
    await run("help");
    mocks.execute.mockClear();
  });

  afterEach(() => {
    __testables.stopScheduler();
    clearGameRequests("trivia");
    clearGameRequests("pokeword");
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(rest) {
    const message = {
      guildId: GUILD_ID, channelId: "11", author: { id: "host" }, reply: vi.fn(async () => {}),
      client: { channels: { fetch: vi.fn(async id => channels.get(id)) } },
    };
    await command({ message, rest, cmd: "!loot" });
    return message;
  }

  async function reserveOtherGame() {
    let release;
    await requestGameStart({ guildId: GUILD_ID, gameId: "trivia", start: async lease => {
      release = lease.release;
      return { ok: true };
    } });
    return release;
  }

  async function closeFirstDrop(userId = "winner") {
    const customId = buttonsOf(channel.send.mock.lastCall[0])[0].custom_id;
    await claim({ interaction: { customId, guildId: GUILD_ID, isButton: () => true,
      user: { id: userId, username: userId }, reply: vi.fn(async () => {}) } });
  }

  it.each(["status", "config show"])("denies unprivileged %s before reading or creating settings", async rest => {
    mocks.privileged.mockReturnValue(false);
    const message = await run(rest);
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("You do not have permission to manage loot.");
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("keeps help and the leaderboard public", async () => {
    mocks.privileged.mockReturnValue(false);
    expect((await run("help")).reply.mock.lastCall[0]).toContain("Loot Commands");
    expect((await run("leaderboard")).reply).toHaveBeenCalledWith(expect.objectContaining({
      embeds: [expect.objectContaining({ title: "🏆 Loot leaderboard", description: "No loot scores yet." })],
    }));
    expect(mocks.execute.mock.calls.every(([sql]) => !sql.includes("loot_settings"))).toBe(true);
  });

  it("shows staff the cadence range and exact next scheduled run", async () => {
    Object.assign(row, { enabled: 1, cadence_minutes: 120, cadence_max_minutes: 240, next_run_at_ms: NOW + 3_600_000 });
    const message = await run("status");
    expect(message.reply.mock.lastCall[0]).toContain("Cadence: **120–240 minutes (random)**");
    expect(message.reply.mock.lastCall[0]).toContain(`<t:${(NOW + 3_600_000) / 1000}:R>`);
  });

  it("persists both cadence bounds and clears the maximum when switching back to a fixed cadence", async () => {
    const range = await run("config cadence 2h 4h");
    expect(row).toMatchObject({ cadence_minutes: 120, cadence_max_minutes: 240 });
    expect(range.reply.mock.lastCall[0]).toContain("120–240 minutes (random)");
    const fixed = await run("config cadence 3h");
    expect(row).toMatchObject({ cadence_minutes: 180, cadence_max_minutes: null });
    expect(fixed.reply.mock.lastCall[0]).toContain("180 minutes");
  });

  it.each(["4h 2h", "4m", "8d", "2h 4h 6h"])("rejects invalid cadence %s without updating configuration", async value => {
    const message = await run(`config cadence ${value}`);
    expect(message.reply.mock.lastCall[0]).toContain("Usage:");
    expect(mocks.execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE loot_settings"))).toBe(false);
  });

  it("draws a fresh cadence interval after each successful drop", async () => {
    Object.assign(row, { cadence_minutes: 120, cadence_max_minutes: 240 });
    vi.spyOn(Math, "random").mockReturnValue(0);
    await run("run now random");
    expect(row.next_run_at_ms).toBe(NOW + 120 * 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.mocked(Math.random).mockReturnValue(0.999);
    await run("run now random");
    expect(row.next_run_at_ms).toBe(NOW + 30_000 + 240 * 60_000);
  });

  it("enables with a persisted one-time delay and does not post before it is due", async () => {
    const message = await run("config enabled on 1h");
    expect(row).toMatchObject({ enabled: 1, next_run_at_ms: NOW + 3_600_000 });
    expect(message.reply.mock.lastCall[0]).toContain(`<t:${(NOW + 3_600_000) / 1000}:R>`);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + 3_600_000);
    await __testables.schedulerTick();
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(row.next_run_at_ms).toBe(NOW + 3_600_000 + 180 * 60_000);
  });

  it("starts an enabled drop ASAP when no delay is supplied", async () => {
    const message = await run("config enabled on");
    await vi.advanceTimersByTimeAsync(0);
    expect(message.reply.mock.lastCall[0]).toContain("as soon as possible");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(row.enabled).toBe(1);
    expect(row.next_run_at_ms).toBe(NOW + 180 * 60_000);
  });

  it("cancels an earlier queued drop when re-enabling with a delay", async () => {
    row.enabled = 1;
    const releaseOther = await reserveOtherGame();
    await __testables.schedulerTick();
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBe("loot");
    await run("config enabled on 1h");
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBeNull();
    expect(row.next_run_at_ms).toBe(NOW + 3_600_000);
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + 3_600_000);
    await __testables.schedulerTick();
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("cancels an earlier queued drop when changing an enabled cadence", async () => {
    row.enabled = 1;
    const releaseOther = await reserveOtherGame();
    await __testables.schedulerTick();
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBe("loot");
    await run("config cadence 2h");
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBeNull();
    expect(row.next_run_at_ms).toBe(NOW + 120 * 60_000);
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    vi.setSystemTime(NOW + 120 * 60_000);
    await __testables.schedulerTick();
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("cancels queued loot on disable while letting an active drop finish", async () => {
    const releaseOther = await reserveOtherGame();
    const queued = await run("run now first");
    expect(queued.reply.mock.lastCall[0]).toContain("Loot is queued");
    await run("config enabled off");
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBeNull();
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();

    await run("run now first");
    await run("config enabled off");
    expect(getGameQueueState(GUILD_ID).activeGameId).toBe("loot");
    await closeFirstDrop();
    expect(mocks.awardPoints).toHaveBeenCalledWith({ guildId: GUILD_ID, source: "loot",
      winners: [{ userId: "winner", displayName: "winner" }], points: 1 });
    expect(getGameQueueState(GUILD_ID).activeGameId).toBeNull();
    expect(row).toMatchObject({ enabled: 0, next_run_at_ms: 0 });
  });

  it("releases a failed send so the next loot attempt can start", async () => {
    channel.send.mockRejectedValueOnce(new Error("Missing permission"));
    const failed = await run("run now");
    expect(failed.reply.mock.lastCall[0]).toContain("Discord rejected");
    expect(getGameQueueState(GUILD_ID).activeGameId).toBeNull();
    await run("run now");
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(getGameQueueState(GUILD_ID).activeGameId).toBe("loot");
  });

  it("keeps an already public chest reserved when saving its next run fails", async () => {
    failUpdates = true;
    const message = await run("run now first");
    expect(message.reply).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(getGameQueueState(GUILD_ID).activeGameId).toBe("loot");
    expect((await run("run now")).reply.mock.lastCall[0]).toContain("already active");
    await closeFirstDrop();
    expect(getGameQueueState(GUILD_ID).activeGameId).toBeNull();
  });

  it("reloads queued manual settings while preserving its requested winner mode", async () => {
    const releaseOther = await reserveOtherGame();
    await run("run now all");
    const newMessage = { edit: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    const newChannel = { isTextBased: () => true, send: vi.fn(async () => newMessage) };
    channels.set("22", newChannel);
    Object.assign(row, { channel_id: "22", claim_seconds: 10, mode: "first", cadence_minutes: 240 });
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();
    expect(newChannel.send).toHaveBeenCalledTimes(1);
    expect(textOf(newChannel.send.mock.lastCall[0])).toContain("Everyone who claims in time wins");
    expect(row.next_run_at_ms).toBe(NOW + 30_000 + 240 * 60_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(newMessage.edit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(newMessage.edit).toHaveBeenCalledTimes(1);
    expect(getGameQueueState(GUILD_ID).activeGameId).toBeNull();
  });

  it("reloads queued scheduled settings and skips a drop disabled before it starts", async () => {
    row.enabled = 1;
    const releaseOther = await reserveOtherGame();
    await __testables.schedulerTick();
    expect(getGameQueueState(GUILD_ID).queuedGameId).toBe("loot");
    row.enabled = 0;
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();
    expect(getGameQueueState(GUILD_ID)).toEqual({ activeGameId: null, queuedGameId: null });
    expect(mocks.execute.mock.calls.some(([sql]) => sql.startsWith("UPDATE loot_settings"))).toBe(false);
  });

  it("uses the latest mode and channel for a queued scheduled drop", async () => {
    row.enabled = 1;
    const releaseOther = await reserveOtherGame();
    await __testables.schedulerTick();
    const newChannel = { isTextBased: () => true, send: vi.fn(async () => resultMessage) };
    channels.set("22", newChannel);
    Object.assign(row, { channel_id: "22", mode: "all", cadence_minutes: 120, cadence_max_minutes: 240 });
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();
    expect(textOf(newChannel.send.mock.lastCall[0])).toContain("Everyone who claims in time wins");
    expect(row.next_run_at_ms).toBe(NOW + 30_000 + 240 * 60_000);
  });

  it("releases an invalid queued channel and reschedules its enabled loot", async () => {
    row.enabled = 1;
    const releaseOther = await reserveOtherGame();
    await __testables.schedulerTick();
    row.channel_id = "missing";
    releaseOther();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(channel.send).not.toHaveBeenCalled();
    expect(getGameQueueState(GUILD_ID).activeGameId).toBeNull();
    expect(row.next_run_at_ms).toBe(NOW + 30_000 + 180 * 60_000);
  });

  it("advances a scheduled round only once when the queue is full", async () => {
    row.enabled = 1;
    await reserveOtherGame();
    await requestGameStart({ guildId: GUILD_ID, gameId: "pokeword", start: async () => ({ ok: true }) });
    await __testables.schedulerTick();
    expect(channel.send).not.toHaveBeenCalled();
    expect(row.next_run_at_ms).toBe(NOW + 180 * 60_000);
    expect(mocks.execute.mock.calls.filter(([sql]) => sql.startsWith("UPDATE loot_settings"))).toHaveLength(1);
    const previousNextRun = row.next_run_at_ms;
    const message = await run("run now");
    expect(message.reply.mock.lastCall[0]).toContain("one game is already queued");
    expect(row.next_run_at_ms).toBe(previousNextRun);
  });
});
