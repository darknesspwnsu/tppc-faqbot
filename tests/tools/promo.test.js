import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const getUserTextRow = vi.fn();
const setUserText = vi.fn();
const getDb = vi.fn();
const isAdminOrPrivileged = vi.fn();
const fetchPage = vi.fn();

function promoHtml(prize) {
  return `<table class="ranks facrew"><tbody><tr><td>Trainer</td><td>${prize}</td></tr></tbody></table>`;
}

const v9Rewards = `
  <table class="content-table">
    <thead><tr><th>Required Rank</th><th>Prize</th><th>Team Points</th><th>Redeem</th></tr></thead>
    <tbody>
      <tr><td>Trainer</td><td>DarkBeldum</td><td class="num">???</td><td></td></tr>
      <tr><td>Private</td><td>Team Boost</td><td class="num">???</td><td></td></tr>
    </tbody>
  </table>`;

vi.mock("../../db.js", () => ({ getUserTextRow, setUserText, getDb }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() } }));
vi.mock("../../rpg/rpg_client.js", () => ({
  RpgClient: class {
    fetchPage(...args) {
      return fetchPage(...args);
    }
  },
}));

function makeRegistry() {
  const handlers = new Map();
  const register = (cmd, fn, help, { aliases = [] } = {}) => {
    for (const name of [cmd, ...aliases]) handlers.set(name, fn);
  };
  return { register, handlers };
}

function makeMessage({ guildId = "g1" } = {}) {
  return {
    guild: { id: guildId },
    reply: vi.fn(async () => {}),
  };
}

async function getHandlers() {
  const mod = await import("../../tools/promo.js");
  const reg = makeRegistry();
  mod.registerPromo(reg.register);
  return reg.handlers;
}

describe("tools/promo.js", () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getUserTextRow.mockReset();
    fetchPage.mockReset();
    fetchPage.mockResolvedValue(promoHtml("ShinyCarnivine"));
    getDb.mockReturnValue({ execute: vi.fn(async () => [[]]) });
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...envSnapshot };
  });

  it("!promo reads from storage and replies", async () => {
    getUserTextRow.mockResolvedValueOnce({ text: "PROMO", updatedAt: Date.now() });
    const handlers = await getHandlers();

    const msg = makeMessage();
    await handlers.get("!promo")({ message: msg });

    expect(getUserTextRow).toHaveBeenCalledTimes(1);
    expect(getUserTextRow).toHaveBeenCalledWith({
      guildId: "__global__",
      userId: "__guild__",
      kind: "promo",
    });
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("!promo loads the v9 Trainer reward on a cold cache and shares it with !p", async () => {
    getUserTextRow.mockResolvedValueOnce(null);
    fetchPage.mockResolvedValueOnce(v9Rewards);
    const handlers = await getHandlers();
    const msg = makeMessage();

    await handlers.get("!promo")({ message: msg });
    await handlers.get("!p")({ message: msg });

    expect(fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/team.php");
    expect(setUserText).toHaveBeenCalledExactlyOnceWith({
      guildId: "__global__", userId: "__guild__", kind: "promo", text: "DarkBeldum",
    });
    expect(msg.reply.mock.calls).toEqual([["Current promo: DarkBeldum"], ["Current promo: DarkBeldum"]]);
  });

  it("!promo replies even when storage fails", async () => {
    getUserTextRow.mockRejectedValueOnce(new Error("db down"));
    const handlers = await getHandlers();

    const msg = makeMessage();
    await handlers.get("!promo")({ message: msg });

    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("!setpromo rejects empty input for non-privileged users", async () => {
    isAdminOrPrivileged.mockReturnValueOnce(false);
    const handlers = await getHandlers();
    const msg = makeMessage();

    await handlers.get("!setpromo")({ message: msg, rest: "" });

    expect(msg.reply).toHaveBeenCalledTimes(1);
    expect(setUserText).toHaveBeenCalledTimes(0);
  });

  it("!setpromo rejects non-privileged users", async () => {
    isAdminOrPrivileged.mockReturnValueOnce(false);
    const handlers = await getHandlers();
    const msg = makeMessage();

    await handlers.get("!setpromo")({ message: msg, rest: "NEW PROMO" });

    expect(msg.reply).toHaveBeenCalledTimes(1);
    expect(setUserText).toHaveBeenCalledTimes(0);
  });

  it("!setpromo persists for privileged users", async () => {
    isAdminOrPrivileged.mockReturnValueOnce(true);
    const handlers = await getHandlers();
    const msg = makeMessage();

    await handlers.get("!setpromo")({ message: msg, rest: "NEW PROMO" });

    expect(setUserText).toHaveBeenCalledTimes(1);
    expect(setUserText).toHaveBeenCalledWith({
      guildId: "__global__",
      userId: "__guild__",
      kind: "promo",
      text: "NEW PROMO",
    });
    expect(msg.reply).toHaveBeenCalledTimes(1);
  });

  it("!setpromo clears cache when privileged and empty", async () => {
    isAdminOrPrivileged.mockReturnValue(true);
    getUserTextRow.mockResolvedValueOnce({ text: "PROMO", updatedAt: Date.now() });
    const handlers = await getHandlers();
    const msg = makeMessage();

    await handlers.get("!promo")({ message: msg });
    expect(getUserTextRow).toHaveBeenCalledTimes(1);

    await handlers.get("!setpromo")({ message: msg, rest: "" });
    expect(setUserText).toHaveBeenCalledTimes(0);

    getUserTextRow.mockResolvedValueOnce({ text: "PROMO2", updatedAt: Date.now() });
    await handlers.get("!promo")({ message: msg });
    expect(setUserText).toHaveBeenCalledTimes(1);
    expect(setUserText).toHaveBeenCalledWith({
      guildId: "__global__",
      userId: "__guild__",
      kind: "promo",
      text: "ShinyCarnivine",
    });
  });

  it("parsePromoPrize extracts the top promo", async () => {
    const mod = await import("../../tools/promo.js");
    const html = `
      <table class="ranks facrew">
        <tbody>
          <tr class="r1"><td>Trainer</td><td>ShinyCarnivine</td><td>1</td><td></td></tr>
          <tr class="r0"><td>Private</td><td>Team Boost</td><td>5</td><td></td></tr>
        </tbody>
      </table>`;
    expect(mod.__testables.parsePromoPrize(html)).toBe("ShinyCarnivine");
  });

  it("uses the first Trainer prize in the v9 rewards table even when other tables and ranks come first", async () => {
    const { __testables } = await import("../../tools/promo.js");
    const unrelated = `<table class="content-table">
      <tr><th>Name</th><th>Prize</th></tr>
      <tr><td>Trainer</td><td>Unrelated</td></tr>
    </table>`;
    const rewards = v9Rewards.replace("<tbody>", `<tbody>
      <tr><td>Private</td><td>Team Boost</td><td>5</td><td></td></tr>
      <tr><td> Trainer </td><td><strong> ShinyAbsol </strong></td><td>1</td><td></td></tr>`);
    expect(__testables.parsePromoPrize(unrelated + rewards)).toBe("ShinyAbsol");
  });

  it("returns no promo when the Trainer row or its prize is missing", async () => {
    const { __testables } = await import("../../tools/promo.js");
    expect(__testables.parsePromoPrize(v9Rewards.replace("Trainer", "Elite Trainer"))).toBe("");
    expect(__testables.parsePromoPrize(v9Rewards.replace("DarkBeldum", "&nbsp;"))).toBe("");
  });

  it("promo schedule targets Sunday midnight ET", async () => {
    const mod = await import("../../tools/promo.js");
    vi.setSystemTime(new Date("2026-01-05T12:00:00Z")); // Mon 07:00 ET
    const next = mod.__testables.nextPromoRefreshEt(new Date());
    expect(next.toISOString()).toBe("2026-01-11T05:00:00.000Z");
  });

  it("promo stale check flips after weekly rollover", async () => {
    const mod = await import("../../tools/promo.js");
    vi.setSystemTime(new Date("2026-01-05T12:00:00Z"));
    const now = Date.now();
    const notStale = mod.__testables.isPromoStale(now);
    expect(notStale).toBe(false);
    const stale = mod.__testables.isPromoStale(now - 8 * 24 * 60 * 60_000);
    expect(stale).toBe(true);
  });

  it("shares one refresh between concurrent stale promo reads and event refreshes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T06:18:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 2 * 60 * 60_000 });
    let resolveFetch;
    fetchPage.mockReturnValue(new Promise((resolve) => { resolveFetch = resolve; }));
    const mod = await import("../../tools/promo.js");
    const handlers = await getHandlers();
    const first = makeMessage();
    const second = makeMessage();

    const reads = [
      handlers.get("!promo")({ message: first }),
      handlers.get("!promo")({ message: second }),
      mod.refreshPromoForGuilds(["g1"], "event"),
    ];
    await vi.waitFor(() => expect(fetchPage).toHaveBeenCalled());
    resolveFetch(promoHtml("DarkBeldum"));
    await Promise.all(reads);

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(first.reply).toHaveBeenCalledWith("Current promo: DarkBeldum");
    expect(second.reply).toHaveBeenCalledWith("Current promo: DarkBeldum");
    expect(setUserText).toHaveBeenCalledTimes(1);
  });

  it("keeps the last promo on a failed read and allows recovery after the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T06:18:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 2 * 60 * 60_000 });
    fetchPage.mockRejectedValueOnce(new Error("temporary failure"));
    fetchPage.mockResolvedValueOnce(promoHtml("DarkBeldum"));
    const mod = await import("../../tools/promo.js");

    expect(await mod.getPromoForGuild()).toBe("DarkEmpoleon");
    expect(await mod.getPromoForGuild()).toBe("DarkEmpoleon");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("does not overwrite a refreshed promo with an older database read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T06:18:00Z"));
    const oldRow = { text: "DarkEmpoleon", updatedAt: Date.now() - 2 * 60 * 60_000 };
    let resolveOldRow;
    getUserTextRow.mockReturnValueOnce(new Promise((resolve) => { resolveOldRow = resolve; }));
    getUserTextRow.mockResolvedValueOnce(oldRow);
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    const mod = await import("../../tools/promo.js");

    const slowRead = mod.getPromoForGuild();
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    resolveOldRow(oldRow);

    expect(await slowRead).toBe("DarkBeldum");
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it.each(["fetch-error", "empty", "unchanged"])("retries a %s startup refresh after 30 minutes", async (failure) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:00:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 60_000 });
    if (failure === "fetch-error") fetchPage.mockRejectedValueOnce(new Error("temporary failure"));
    if (failure === "empty") fetchPage.mockResolvedValueOnce("<html>maintenance</html>");
    if (failure === "unchanged") fetchPage.mockResolvedValueOnce(promoHtml("DarkEmpoleon"));
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(["fetch-error", "empty", "unchanged"])("retries a %s scheduled refresh after 30 minutes", async (failure) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T04:59:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() });
    if (failure === "fetch-error") fetchPage.mockRejectedValueOnce(new Error("temporary failure"));
    if (failure === "empty") fetchPage.mockResolvedValueOnce("<html>maintenance</html>");
    if (failure === "unchanged") fetchPage.mockResolvedValueOnce(promoHtml("DarkEmpoleon"));
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    expect(fetchPage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps scheduling retries after an unexpected refresh exception", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:00:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 60_000 });
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    const mod = await import("../../tools/promo.js");
    vi.spyOn(Intl, "DateTimeFormat").mockImplementationOnce(function () {
      throw new Error("unexpected date formatting failure");
    });

    await mod.__testables.ensurePromoScheduler();
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(["fetch-error", "empty", "unchanged"])("bounds persistent %s refreshes to four requests with backoff per ET week", async (failure) => {
    vi.useFakeTimers();
    const weekStartMs = new Date("2026-12-20T05:00:00Z").getTime();
    const nextWeekMs = new Date("2026-12-27T05:00:00Z").getTime();
    vi.setSystemTime(weekStartMs);
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: weekStartMs - 60_000 });
    const fetchedAt = [];
    fetchPage.mockImplementation(() => {
      fetchedAt.push(Date.now());
      if (failure === "fetch-error") throw new Error("site unavailable");
      return failure === "empty" ? "<html>maintenance</html>" : promoHtml("DarkEmpoleon");
    });
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    let count = 1;
    for (const minutes of [30, 60, 120]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(fetchPage).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchPage).toHaveBeenCalledTimes(++count);
    }
    expect(fetchedAt.map((time) => (time - weekStartMs) / 60_000)).toEqual([0, 30, 90, 210]);
    await vi.advanceTimersByTimeAsync(nextWeekMs - Date.now() - 1);

    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({
      ok: false, reason: "retry-limit", retryAtMs: nextWeekMs,
    });
    expect(await mod.getPromoForGuild()).toBe("DarkEmpoleon");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("makes command, event, and force-refresh spam obey the shared cooldown and attempt limit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:00:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 60_000 });
    fetchPage.mockResolvedValue("<html>maintenance</html>");
    isAdminOrPrivileged.mockReturnValue(true);
    const mod = await import("../../tools/promo.js");
    const handlers = await getHandlers();
    const message = makeMessage();
    const spam = async () => {
      await Promise.all(Array.from({ length: 5 }, () => mod.refreshPromoForGuilds(["g1"], "event")));
      await handlers.get("!promo")({ message });
      await handlers.get("!setpromo")({ message, rest: "" });
      await handlers.get("!promo")({ message });
    };

    await mod.getPromoForGuild();
    let attempts = 1;
    for (const minutes of [30, 60, 120]) {
      await spam();
      const retryAtMs = Date.now() + minutes * 60_000;
      expect(await mod.refreshPromoForGuilds(["g1"], "force-read")).toMatchObject({
        ok: false, reason: "cooldown", retryAtMs,
      });
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      await spam();
      expect(fetchPage).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      await handlers.get("!setpromo")({ message, rest: "" });
      await handlers.get("!promo")({ message });
      expect(fetchPage).toHaveBeenCalledTimes(++attempts);
    }
    await spam();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await spam();

    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(await mod.refreshPromoForGuilds(["g1"], "force-read")).toMatchObject({
      ok: false, reason: "retry-limit", retryAtMs: new Date("2026-12-27T05:00:00Z").getTime(),
    });
    expect(message.reply).toHaveBeenLastCalledWith("Current promo: DarkEmpoleon");
  });

  it("shares the scheduler attempt budget with manual and event callers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:00:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 60_000 });
    fetchPage.mockResolvedValue("<html>maintenance</html>");
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await mod.getPromoForGuild();
    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ reason: "cooldown" });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    for (const minutes of [15, 60, 120]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      await Promise.all([mod.getPromoForGuild(), mod.refreshPromoForGuilds(["g1"], "event")]);
    }

    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ reason: "retry-limit" });
  });

  it("serves fresh current-week data to delivery retries without fetching the site", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T06:18:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkBeldum", updatedAt: Date.now() });
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ ok: true, promo: "DarkBeldum" });
      expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    }

    expect(fetchPage).not.toHaveBeenCalled();
    expect(setUserText).not.toHaveBeenCalled();
  });

  it("resets the shared request budget at the next ET Sunday rollover", async () => {
    vi.useFakeTimers();
    const weekStartMs = new Date("2026-12-20T05:00:00Z").getTime();
    const nextWeekMs = new Date("2026-12-27T05:00:00Z").getTime();
    vi.setSystemTime(weekStartMs);
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: weekStartMs - 60_000 });
    fetchPage.mockResolvedValue("<html>maintenance</html>");
    const mod = await import("../../tools/promo.js");
    for (const minutes of [0, 30, 90, 210]) {
      vi.setSystemTime(weekStartMs + minutes * 60_000);
      await mod.refreshPromoForGuilds(["g1"], "event");
    }
    vi.setSystemTime(nextWeekMs - 1);
    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ reason: "retry-limit" });
    expect(fetchPage).toHaveBeenCalledTimes(4);
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    vi.setSystemTime(nextWeekMs);

    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ ok: true, promo: "DarkBeldum" });
    expect(fetchPage).toHaveBeenCalledTimes(5);
  });

  it("continues serving a successful fourth-attempt promo after the request budget is exhausted", async () => {
    vi.useFakeTimers();
    const weekStartMs = new Date("2026-12-20T05:00:00Z").getTime();
    vi.setSystemTime(weekStartMs);
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: weekStartMs - 60_000 });
    fetchPage.mockResolvedValue("<html>maintenance</html>");
    const mod = await import("../../tools/promo.js");
    for (const minutes of [0, 30, 90]) {
      vi.setSystemTime(weekStartMs + minutes * 60_000);
      await mod.refreshPromoForGuilds(["g1"], "event");
    }
    fetchPage.mockResolvedValue(promoHtml("DarkBeldum"));
    vi.setSystemTime(weekStartMs + 210 * 60_000);
    await mod.refreshPromoForGuilds(["g1"], "event");

    expect(await mod.refreshPromoForGuilds(["g1"], "force-read")).toMatchObject({ reason: "retry-limit" });
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
    expect(await mod.refreshPromoForGuilds(["g1"], "event")).toMatchObject({ ok: true, promo: "DarkBeldum" });
    expect(fetchPage).toHaveBeenCalledTimes(4);
  });

  it("defers a scheduler with missing credentials until the next weekly rollover", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:00:00Z"));
    getUserTextRow.mockResolvedValue({ text: "DarkEmpoleon", updatedAt: Date.now() - 60_000 });
    delete process.env.RPG_PASSWORD;
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    process.env.RPG_PASSWORD = "pass";
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000 - 1);
    expect(fetchPage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("retries in the new week when the fourth failed request spans the Sunday rollover", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T01:29:00Z")); // Saturday 20:29 ET
    getUserTextRow.mockResolvedValue({
      text: "DarkEmpoleon", updatedAt: new Date("2026-12-13T04:59:00Z").getTime(),
    });
    const fetchedAt = [];
    fetchPage.mockImplementation(() => {
      fetchedAt.push(Date.now());
      if (fetchedAt.length === 4) {
        vi.setSystemTime(new Date("2026-12-20T05:01:00Z"));
      }
      return fetchedAt.length < 5 ? "<html>maintenance</html>" : promoHtml("DarkBeldum");
    });
    const mod = await import("../../tools/promo.js");

    await mod.__testables.ensurePromoScheduler();
    for (const minutes of [30, 60, 120]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
    }
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(fetchedAt[3]).toBe(new Date("2026-12-20T04:59:00Z").getTime());
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(fetchPage).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);

    expect(fetchPage).toHaveBeenCalledTimes(5);
    expect(fetchedAt[4]).toBe(new Date("2026-12-20T05:31:00Z").getTime());
    expect(await mod.getPromoForGuild()).toBe("DarkBeldum");
  });

  it.each([
    ["2026-03-08T05:00:00Z", "2026-03-15T04:00:00.000Z"],
    ["2026-11-01T04:00:00Z", "2026-11-08T05:00:00.000Z"],
  ])("keeps the next promo refresh at midnight ET across DST from %s", async (now, expected) => {
    const mod = await import("../../tools/promo.js");
    expect(mod.__testables.nextPromoRefreshEt(new Date(now)).toISOString()).toBe(expected);
  });

  it("normalizes an Intl midnight hour of 24", async () => {
    const mod = await import("../../tools/promo.js");
    vi.spyOn(Intl, "DateTimeFormat").mockImplementationOnce(function () {
      return { formatToParts: () => [
        { type: "year", value: "2026" }, { type: "month", value: "12" },
        { type: "day", value: "20" }, { type: "hour", value: "24" },
        { type: "minute", value: "00" }, { type: "second", value: "00" },
      ] };
    });

    expect(mod.__testables.getZonedDateParts(new Date("2026-12-20T05:00:00Z"), "America/New_York").hour).toBe(0);
  });
});
