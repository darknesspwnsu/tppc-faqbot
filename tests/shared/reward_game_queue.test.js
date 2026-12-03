import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelQueuedGame, clearGameRequests, getGameQueueState, requestGameStart, __testables } from "../../shared/reward_game_queue.js";

vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), warn: vi.fn(), serializeError: error => ({ message: error.message }) } }));

const ids = ["trivia", "loot", "pokeword"];
const guildId = "queue-test";
function job(gameId, guild = guildId) {
  let release;
  let active = false;
  const start = vi.fn(async args => { release = args.release; active = true; return { ok: true }; });
  return { start, request: () => requestGameStart({ guildId: guild, gameId, start, isActive: () => active }),
    finish: () => { active = false; release(); }, release: () => release() };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const id of ids) clearGameRequests(id);
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("one active reward game and one queued game per server", () => {
  it("queues the second, skips the third, and starts the queued game exactly 30s after completion", async () => {
    const [first, second, third] = ids.map(id => job(id));
    expect(await first.request()).toEqual({ ok: true });
    expect(await second.request()).toEqual({ ok: false, reason: "queued" });
    expect(await third.request()).toEqual({ ok: false, reason: "queue_full" });
    expect(second.start).not.toHaveBeenCalled();
    expect(third.start).not.toHaveBeenCalled();
    first.finish();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(second.start).not.toHaveBeenCalled();
    expect(await third.request()).toEqual({ ok: false, reason: "queue_full" });
    await vi.advanceTimersByTimeAsync(1);
    expect(second.start).toHaveBeenCalledExactlyOnceWith({ queued: true, release: expect.any(Function) });
    expect(getGameQueueState(guildId)).toEqual({ activeGameId: "loot", queuedGameId: null });
    second.finish();
    expect(__testables.guildCount()).toBe(0);
  });

  it("reserves before the first asynchronous post so concurrent triggers cannot overlap", async () => {
    let finishStarting;
    let release;
    const starting = requestGameStart({ guildId, gameId: "trivia", start: args => {
      release = args.release;
      return new Promise(resolve => { finishStarting = resolve; });
    } });
    const second = job("loot");
    const third = job("pokeword");
    expect(await second.request()).toMatchObject({ reason: "queued" });
    expect(await third.request()).toMatchObject({ reason: "queue_full" });
    finishStarting({ ok: true });
    await starting;
    expect(second.start).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.start).toHaveBeenCalledOnce();
  });

  it("deduplicates retries without using another queue slot", async () => {
    const first = job("trivia"), second = job("loot");
    await first.request();
    expect(await first.request()).toMatchObject({ reason: "already_active" });
    await second.request();
    for (let i = 0; i < 10; i++) expect(await second.request()).toMatchObject({ reason: "queued" });
    first.finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.start).toHaveBeenCalledOnce();
  });

  it("keeps servers independent and old completion callbacks cannot release a newer round", async () => {
    const first = job("trivia"), second = job("loot"), elsewhere = job("trivia", "other-server");
    await first.request();
    await elsewhere.request();
    await second.request();
    first.finish();
    await vi.advanceTimersByTimeAsync(30_000);
    first.release();
    expect(getGameQueueState(guildId).activeGameId).toBe("loot");
    expect(getGameQueueState("other-server").activeGameId).toBe("trivia");
    second.finish();
    elsewhere.finish();
    expect(__testables.guildCount()).toBe(0);
  });

  it.each([false, true])("cancels a waiting game before or during the 30s gap (during gap=%s)", async duringGap => {
    const first = job("trivia"), second = job("loot");
    await first.request();
    await second.request();
    if (duringGap) first.finish();
    expect(cancelQueuedGame({ guildId, gameId: "loot" })).toBe(true);
    if (!duringGap) first.finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.start).not.toHaveBeenCalled();
    expect(__testables.guildCount()).toBe(0);
  });

  it("releases failed posts, and a failed queued post invokes its rescheduling callback once", async () => {
    expect(await requestGameStart({ guildId, gameId: "trivia", start: async () => ({ ok: false, reason: "send_failed" }) }))
      .toMatchObject({ reason: "send_failed" });
    expect(__testables.guildCount()).toBe(0);
    const first = job("loot"), onQueuedFailure = vi.fn();
    await first.request();
    await requestGameStart({ guildId, gameId: "trivia", start: async () => { throw new Error("send failed"); }, onQueuedFailure });
    first.finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onQueuedFailure).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: "start_failed" });
    expect(__testables.guildCount()).toBe(0);
  });

  it("retains an already-posted game's lease if a later database operation fails", async () => {
    let release;
    await requestGameStart({ guildId, gameId: "trivia", isActive: () => true, start: async args => {
      release = args.release;
      throw new Error("settings write failed after send");
    } });
    const second = job("loot");
    expect(await second.request()).toMatchObject({ reason: "queued" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.start).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.start).toHaveBeenCalledOnce();
  });
});
