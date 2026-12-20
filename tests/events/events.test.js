import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { dbExecute, loadSpecialDaysMock, detectRadioTowerMock, refreshPromoMock, getPromoMock } = vi.hoisted(() => ({
  dbExecute: vi.fn(async () => [[]]),
  loadSpecialDaysMock: vi.fn(async () => ({
    defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
    days: [],
  })),
  detectRadioTowerMock: vi.fn(async () => false),
  refreshPromoMock: vi.fn(),
  getPromoMock: vi.fn(),
}));
vi.mock("../../db.js", () => ({ getDb: vi.fn(() => ({ execute: dbExecute })) }));
vi.mock("../../shared/metrics.js", () => ({
  metrics: { incrementSchedulerRun: vi.fn(), increment: vi.fn() },
}));
vi.mock("../../shared/dm.js", () => ({ sendDm: vi.fn(async () => ({ ok: true })) }));
vi.mock("../../tools/promo.js", () => ({
  refreshPromoForGuilds: refreshPromoMock,
  getPromoForGuild: getPromoMock,
}));
vi.mock("../../configs/rpg_event_channels.js", () => ({ RPG_EVENT_CHANNELS_BY_GUILD: {} }));
vi.mock("../../configs/admin_announcement_channels.js", () => ({
  ADMIN_ANNOUNCEMENT_CHANNELS_BY_GUILD: { "329934860388925442": ["779468797009985576"] },
}));
vi.mock("../../configs/rpg_events.js", () => ({
  RPG_EVENT_TIMEZONE: "America/New_York",
  RPG_EVENT_OVERRIDES: {},
  RPG_EVENTS: [
    {
      id: "team_rocket",
      name: "Team Rocket Takeover",
      kind: "radio_tower",
      description: "Rocket",
    },
    {
      id: "soon",
      name: "Soon Event",
      kind: "fixed_date",
      month: 2,
      day: 1,
      description: "Soon",
    },
    {
      id: "later",
      name: "Later Event",
      kind: "fixed_date",
      month: 4,
      day: 1,
      description: "Later",
    },
  ],
}));
vi.mock("../../rpg/radio_tower.js", () => ({
  detectRadioTower: detectRadioTowerMock,
  buildRadioTowerMessage: () => "Rocket!",
}));
vi.mock("../../events/special_days.js", async () => {
  const actual = await vi.importActual("../../events/special_days.js");
  return {
    ...actual,
    loadSpecialDays: loadSpecialDaysMock,
  };
});

import { __testables, registerEvents } from "../../events/events.js";
import { RPG_EVENT_CHANNELS_BY_GUILD } from "../../configs/rpg_event_channels.js";
import { RPG_EVENTS } from "../../configs/rpg_events.js";

beforeEach(() => {
  dbExecute.mockReset();
  dbExecute.mockImplementation(async () => [[]]);
  loadSpecialDaysMock.mockReset();
  loadSpecialDaysMock.mockResolvedValue({
    defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
    days: [],
  });
  detectRadioTowerMock.mockReset();
  detectRadioTowerMock.mockResolvedValue(false);
  refreshPromoMock.mockResolvedValue({ ok: true, promo: "DarkBeldum", unchangedStaleGuilds: [] });
  getPromoMock.mockResolvedValue("DarkBeldum");
  for (const guildId of Object.keys(RPG_EVENT_CHANNELS_BY_GUILD)) {
    delete RPG_EVENT_CHANNELS_BY_GUILD[guildId];
  }
  vi.useRealTimers();
});

describe("weekly promo announcements", () => {
  const start = new Date("2026-12-13T05:00:00Z");
  const end = new Date("2026-12-20T05:00:00Z");

  function setup({ occurrence = false, deliveredChannels = [], channelIds = ["c1"], subscribers = [], windowStart = start, windowEnd = end } = {}) {
    const state = { occurrence, deliveredChannels: new Set(deliveredChannels), deliveredUsers: new Set() };
    dbExecute.mockImplementation(async (sql, params = []) => {
      if (sql.includes("SELECT user_id FROM event_subscriptions")) {
        return [subscribers.map((user_id) => ({ user_id }))];
      }
      if (sql.includes("FROM event_occurrences")) {
        return [state.occurrence ? [{ present: 1 }] : []];
      }
      if (sql.includes("FROM event_notifications")) {
        if (params[2] === "user") {
          return [state.deliveredUsers.has(`${params[3]}|${params[4]}`) ? [{ present: 1 }] : []];
        }
        const notified = sql.includes("target_type = 'channel'")
          ? state.deliveredChannels.size > 0
          : state.deliveredChannels.has(params[3]);
        return [notified ? [{ present: 1 }] : []];
      }
      if (sql.includes("INSERT IGNORE INTO event_notifications") && params[2] === "channel") {
        state.deliveredChannels.add(params[3]);
      }
      if (sql.includes("INSERT IGNORE INTO event_notifications") && params[2] === "user") {
        // MySQL coerces a null channel in this primary key to an empty string.
        state.deliveredUsers.add(`${params[3]}|${params[5] ?? ""}`);
      }
      if (sql.includes("INSERT IGNORE INTO event_occurrences")) state.occurrence = true;
      return [[]];
    });
    RPG_EVENT_CHANNELS_BY_GUILD.g1 = channelIds;
    const sends = Object.fromEntries(channelIds.map((id) => [id, vi.fn(async () => ({}))]));
    const client = {
      guilds: { cache: new Map([["g1", { id: "g1" }]]) },
      channels: { fetch: vi.fn(async (id) => ({ send: sends[id] })) },
      users: { fetch: vi.fn(async (id) => ({ id })) },
    };
    const attempt = () => __testables.attemptWeeklyPromoAnnouncement({
      client, event: { id: "weekly_promo", name: "Weekly Promo Refresh" }, start: windowStart, end: windowEnd, source: "test",
    });
    return { state, sends, client, attempt };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T17:00:00Z"));
    __testables.resetWeeklyPromoAnnouncements();
  });

  afterEach(() => {
    __testables.resetWeeklyPromoAnnouncements();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("catches up the current promo week when the scheduler starts midweek", async () => {
    const { state, sends, client } = setup();
    const event = { id: "weekly_promo", name: "Weekly Promo Refresh", kind: "weekly", weekday: 0 };
    RPG_EVENTS.push(event);
    vi.setSystemTime(new Date("2026-12-17T17:00:00Z"));
    try {
      await __testables.checkScheduledEvents(client, "startup");

      expect(sends.c1).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("**DarkBeldum**"));
      expect(state.occurrence).toBe(true);
      const occurrenceInsert = dbExecute.mock.calls.find(([sql]) =>
        sql.includes("INSERT IGNORE INTO event_occurrences")
      );
      expect(occurrenceInsert[1]).toEqual(["weekly_promo", start.getTime(), end.getTime(), "startup"]);
    } finally {
      RPG_EVENTS.splice(RPG_EVENTS.indexOf(event), 1);
    }
  });

  it.each(["fetch-error", "empty"])("retries a %s refresh and announces DarkBeldum", async (reason) => {
    const { state, sends, attempt } = setup();
    refreshPromoMock.mockResolvedValueOnce({ ok: false, reason });

    expect(await attempt()).toBe(false);
    expect(state.occurrence).toBe(false);
    expect(sends.c1).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(refreshPromoMock).toHaveBeenCalledTimes(2);
    expect(sends.c1).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("**DarkBeldum**"));
    expect(state.occurrence).toBe(true);
  });

  it.each(["retry-limit", "missing-credentials", "no-guilds"])("stops the week's retry chain on %s", async (reason) => {
    const { sends, attempt } = setup();
    refreshPromoMock.mockResolvedValue({ ok: false, reason, retryAtMs: end.getTime() });

    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(await attempt()).toBe(false);

    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
    expect(sends.c1).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limits an always-failing announcement to four attempts with increasing delays", async () => {
    const { attempt } = setup();
    refreshPromoMock.mockResolvedValue({ ok: false, reason: "fetch-error" });

    expect(await attempt()).toBe(false);
    for (const [index, minutes] of [30, 60, 120].entries()) {
      for (let call = 0; call < 5; call += 1) expect(await attempt()).toBe(false);
      expect(refreshPromoMock).toHaveBeenCalledTimes(index + 1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(await attempt()).toBe(false);
      expect(refreshPromoMock).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshPromoMock).toHaveBeenCalledTimes(index + 2);
    }

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    for (let call = 0; call < 5; call += 1) expect(await attempt()).toBe(false);
    expect(refreshPromoMock).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("also bounds Discord delivery failures without repeating successful channels", async () => {
    const { sends, attempt } = setup({ channelIds: ["c1", "c2"] });
    sends.c2.mockRejectedValue(new Error("Discord unavailable"));

    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync((30 + 60 + 120) * 60_000);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(sends.c2).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defers shared refresh cooldowns without consuming an actual attempt", async () => {
    const { attempt } = setup();
    const retryAtMs = Date.now() + 45 * 60_000;
    refreshPromoMock.mockResolvedValue({ ok: false, reason: "fetch-error" });
    refreshPromoMock.mockResolvedValueOnce({ ok: false, reason: "cooldown", retryAtMs });

    expect(await attempt()).toBe(false);
    for (let call = 0; call < 5; call += 1) expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync(45 * 60_000 - 1);
    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshPromoMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync((30 + 60 + 120) * 60_000);

    expect(refreshPromoMock).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("respects a later retry deadline returned with a fetch failure", async () => {
    const { sends, attempt } = setup();
    refreshPromoMock.mockResolvedValueOnce({
      ok: false, reason: "fetch-error", retryAtMs: Date.now() + 2 * 60 * 60_000,
    });

    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 - 1);
    expect(await attempt()).toBe(false);
    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 0, Infinity])("stops a cooldown with an invalid retry deadline (%s)", async (retryAtMs) => {
    const { attempt } = setup();
    refreshPromoMock.mockResolvedValue({ ok: false, reason: "cooldown", retryAtMs });

    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(await attempt()).toBe(false);

    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts the next promo week with a fresh allowance", async () => {
    const { attempt } = setup();
    refreshPromoMock.mockResolvedValue({ ok: false, reason: "fetch-error" });
    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync((30 + 60 + 120) * 60_000);
    expect(refreshPromoMock).toHaveBeenCalledTimes(4);

    vi.setSystemTime(new Date("2026-12-20T17:00:00Z"));
    const nextWeek = setup({
      windowStart: end, windowEnd: new Date("2026-12-27T05:00:00Z"),
    });
    refreshPromoMock.mockResolvedValue({ ok: true, promo: "DarkBeldum", unchangedStaleGuilds: [] });

    expect(await nextWeek.attempt()).toBe(true);
    expect(refreshPromoMock).toHaveBeenCalledTimes(5);
    expect(nextWeek.sends.c1).toHaveBeenCalledTimes(1);
    expect(nextWeek.state.occurrence).toBe(true);
  });

  it("waits for a stale promo to change before announcing", async () => {
    const { state, sends, attempt } = setup();
    refreshPromoMock.mockResolvedValueOnce({ ok: true, unchangedStaleGuilds: ["__global__"] });

    expect(await attempt()).toBe(false);
    expect(state.occurrence).toBe(false);
    expect(sends.c1).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(state.occurrence).toBe(true);
  });

  it.each(["database", "refresh"])("retries after an unexpected %s error", async (stage) => {
    const { state, sends, attempt } = setup();
    if (stage === "database") dbExecute.mockRejectedValueOnce(new Error("database unavailable"));
    else refreshPromoMock.mockRejectedValueOnce(new Error("unexpected refresh failure"));

    expect(await attempt()).toBe(false);
    expect(state.occurrence).toBe(false);

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(state.occurrence).toBe(true);
  });

  it("records the occurrence only after a failed channel send recovers", async () => {
    const { state, sends, attempt } = setup();
    sends.c1.mockRejectedValueOnce(new Error("Discord unavailable"));

    expect(await attempt()).toBe(false);
    expect(state.occurrence).toBe(false);
    expect(state.deliveredChannels.size).toBe(0);

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(sends.c1).toHaveBeenCalledTimes(2);
    expect(state.occurrence).toBe(true);
    expect(state.deliveredChannels.has("c1")).toBe(true);
  });

  it("recovers a legacy occurrence without channel delivery", async () => {
    const { state, sends, attempt } = setup({ occurrence: true });

    expect(await attempt()).toBe(true);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(state.deliveredChannels.has("c1")).toBe(true);
  });

  it("waits for every configured channel before recording a new occurrence", async () => {
    const { state, sends, attempt } = setup({ channelIds: ["c1", "c2"] });
    sends.c2.mockRejectedValueOnce(new Error("Discord unavailable"));

    expect(await attempt()).toBe(false);
    expect(state.occurrence).toBe(false);
    expect(sends.c1).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(state.occurrence).toBe(true);
    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(sends.c2).toHaveBeenCalledTimes(2);
  });

  it("does not repeat subscriber DMs while retrying failed channel delivery", async () => {
    const { sendDm } = await vi.importMock("../../shared/dm.js");
    const { state, sends, attempt } = setup({ subscribers: ["u1"] });
    sends.c1.mockRejectedValueOnce(new Error("Discord unavailable"));

    const initialAttempt = attempt();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await initialAttempt).toBe(false);
    expect(sendDm).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(state.occurrence).toBe(true);
    expect(sends.c1).toHaveBeenCalledTimes(2);
    expect(sendDm).toHaveBeenCalledTimes(1);
    const dmLookups = dbExecute.mock.calls.filter(([sql, params]) =>
      sql.includes("FROM event_notifications") && params[2] === "user"
    );
    const dmInserts = dbExecute.mock.calls.filter(([sql, params]) =>
      sql.includes("INSERT IGNORE INTO event_notifications") && params[2] === "user"
    );
    expect(dmLookups).toHaveLength(2);
    expect(dmLookups.every(([, params]) => params[4] === "")).toBe(true);
    expect(dmInserts).toHaveLength(1);
    expect(dmInserts[0][1][5]).toBe("");
  });

  it("retries missing channels without duplicating a previous delivery", async () => {
    const { state, sends, attempt } = setup({
      occurrence: true, channelIds: ["c1", "c2"], deliveredChannels: ["c1"],
    });
    sends.c2.mockRejectedValueOnce(new Error("Discord unavailable"));

    expect(await attempt()).toBe(false);
    expect(sends.c1).not.toHaveBeenCalled();
    expect(state.deliveredChannels.has("c2")).toBe(false);

    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(sends.c1).not.toHaveBeenCalled();
    expect(sends.c2).toHaveBeenCalledTimes(2);
    expect(state.deliveredChannels.has("c2")).toBe(true);
  });

  it("skips a completed occurrence", async () => {
    const { sends, attempt } = setup({ occurrence: true, deliveredChannels: ["c1"] });

    expect(await attempt()).toBe(true);

    expect(refreshPromoMock).not.toHaveBeenCalled();
    expect(sends.c1).not.toHaveBeenCalled();
  });

  it("prevents concurrent attempts from posting duplicate announcements", async () => {
    const { sends, attempt } = setup();
    let resolveRefresh;
    refreshPromoMock.mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));

    const first = attempt();
    await vi.waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
    await attempt();
    resolveRefresh({ ok: true, promo: "DarkBeldum", unchangedStaleGuilds: [] });
    expect(await first).toBe(true);

    expect(sends.c1).toHaveBeenCalledTimes(1);
    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
  });

  it("stops pending retries when the promo week ends", async () => {
    const { sends, attempt } = setup();
    refreshPromoMock.mockResolvedValue({ ok: false, reason: "fetch-error" });
    vi.setSystemTime(new Date(end.getTime() - 60_000));

    expect(await attempt()).toBe(false);
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(refreshPromoMock).toHaveBeenCalledTimes(1);
    expect(sends.c1).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not announce next week's prize when a refresh crosses the rollover", async () => {
    const { state, sends, attempt } = setup();
    refreshPromoMock.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(end.getTime() + 1));
      return { ok: true, promo: "NextPromo", unchangedStaleGuilds: [] };
    });

    expect(await attempt()).toBe(false);

    expect(sends.c1).not.toHaveBeenCalled();
    expect(state.occurrence).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("events parsing helpers", () => {
  it("parses event ids and dedupes", () => {
    const ids = __testables.parseEventIds("golden_days, team_rocket team_rocket");
    expect(ids).toEqual(["golden_days", "team_rocket"]);
  });

  it("limits upcoming events to the next two months by default", async () => {
    const now = new Date("2026-01-01T12:00:00Z");
    const limited = await __testables.resolveEventsForList(now);
    expect(limited.upcoming.map((e) => e.id)).toEqual(["team_rocket", "soon"]);

    const all = await __testables.resolveEventsForList(now, { includeAll: true });
    expect(all.upcoming.map((e) => e.id)).toEqual(["soon", "later", "team_rocket"]);
  });

  it("formats weekly promo messages with promo text", () => {
    const message = __testables.buildEventMessage(
      { id: "weekly_promo", name: "Weekly Promo Refresh" },
      new Date("2026-01-04T05:00:00Z"),
      new Date("2026-01-11T05:00:00Z"),
      { promo: "ShinyCarnivine" }
    );
    expect(message).toContain("Weekly TPPC promo has been refreshed.");
    expect(message).toContain("Current promo: **ShinyCarnivine**.");
    expect(message).toContain("Duration: **7 days**.");
  });

  it("formats standard event messages with duration", () => {
    const message = __testables.buildEventMessage(
      { id: "scatterbug", name: "Scatterbug Swarm", description: "Scatterbug swarm (24h)." },
      new Date("2026-01-10T05:00:00Z"),
      new Date("2026-01-11T05:00:00Z"),
      { now: new Date("2026-01-10T05:00:00Z") }
    );
    expect(message).toContain("Scatterbug Swarm");
    expect(message).toContain("Duration: **24h 0m**.");
  });

  it("formats standard event messages with remaining duration when posted late", () => {
    const message = __testables.buildEventMessage(
      { id: "scatterbug", name: "Scatterbug Swarm", description: "Scatterbug swarm (24h)." },
      new Date("2026-01-10T05:00:00Z"),
      new Date("2026-01-11T05:00:00Z"),
      { now: new Date("2026-01-10T17:00:00Z") }
    );
    expect(message).toContain("Scatterbug Swarm");
    expect(message).toContain("Duration: **12h 0m**.");
  });

  it("does not record a special day occurrence when no channel send succeeds", async () => {
    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => null) },
      users: { fetch: vi.fn(async () => null) },
    };

    const result = await __testables.announceEvent({
      client,
      event: { id: "special_valentines", name: "Valentine's Day", description: "Happy Valentine's Day!" },
      start: new Date("2026-02-14T05:00:00Z"),
      end: new Date("2026-02-15T05:00:00Z"),
      source: "test",
      requireChannelSuccessBeforeRecord: true,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no_channel_success");
    expect(client.channels.fetch).toHaveBeenCalledTimes(1);

    const occurrenceInserts = dbExecute.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT IGNORE INTO event_occurrences")
    );
    expect(occurrenceInserts).toHaveLength(0);
  });

  it("retries special days only while the day window is active", async () => {
    vi.useFakeTimers();
    loadSpecialDaysMock.mockResolvedValue({
      defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
      days: [
        {
          id: "valentines",
          name: "Valentine's Day",
          kind: "fixed_date",
          month: 2,
          day: 14,
          message: "Happy Valentine's Day!",
        },
      ],
    });
    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => null) },
      users: { fetch: vi.fn(async () => null) },
    };

    vi.setSystemTime(new Date("2026-02-14T12:00:00Z"));
    const retryWithinWindow = await __testables.checkSpecialDays(client, "test");
    expect(retryWithinWindow).toBe(true);
    expect(client.channels.fetch).toHaveBeenCalledTimes(1);

    client.channels.fetch.mockClear();
    vi.setSystemTime(new Date("2026-02-15T06:00:00Z"));
    const retryAfterWindow = await __testables.checkSpecialDays(client, "test");
    expect(retryAfterWindow).toBe(false);
    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it("records special day occurrence after at least one successful channel post", async () => {
    vi.useFakeTimers();
    loadSpecialDaysMock.mockResolvedValue({
      defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
      days: [
        {
          id: "valentines",
          name: "Valentine's Day",
          kind: "fixed_date",
          month: 2,
          day: 14,
          message: "Happy Valentine's Day!",
        },
      ],
    });
    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const send = vi.fn(async () => ({}));
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => ({ send })) },
      users: { fetch: vi.fn(async () => null) },
    };

    vi.setSystemTime(new Date("2026-02-14T12:00:00Z"));
    const retryWithinWindow = await __testables.checkSpecialDays(client, "test");
    expect(retryWithinWindow).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    const occurrenceInserts = dbExecute.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT IGNORE INTO event_occurrences")
    );
    expect(occurrenceInserts).toHaveLength(1);
    expect(occurrenceInserts[0][1][0]).toBe("special_valentines");
  });

  it("retries special day delivery when legacy occurrence exists without channel notification", async () => {
    vi.useFakeTimers();
    loadSpecialDaysMock.mockResolvedValue({
      defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
      days: [
        {
          id: "valentines",
          name: "Valentine's Day",
          kind: "fixed_date",
          month: 2,
          day: 14,
          message: "Happy Valentine's Day!",
        },
      ],
    });
    dbExecute.mockImplementation(async (sql) => {
      const text = String(sql);
      if (text.includes("FROM event_occurrences WHERE event_id = ? AND start_ms = ?")) {
        return [[{ present: 1 }]];
      }
      if (text.includes("target_type = 'channel'")) {
        return [[]];
      }
      return [[]];
    });

    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const send = vi.fn(async () => ({}));
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => ({ send })) },
      users: { fetch: vi.fn(async () => null) },
    };

    vi.setSystemTime(new Date("2026-02-14T12:00:00Z"));
    const retryWithinWindow = await __testables.checkSpecialDays(client, "test");
    expect(retryWithinWindow).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("skips special day delivery when occurrence and channel notification already exist", async () => {
    vi.useFakeTimers();
    loadSpecialDaysMock.mockResolvedValue({
      defaults: { timezone: "America/New_York", announceHour: 0, announceMinute: 0 },
      days: [
        {
          id: "valentines",
          name: "Valentine's Day",
          kind: "fixed_date",
          month: 2,
          day: 14,
          message: "Happy Valentine's Day!",
        },
      ],
    });
    dbExecute.mockImplementation(async (sql) => {
      const text = String(sql);
      if (text.includes("FROM event_occurrences WHERE event_id = ? AND start_ms = ?")) {
        return [[{ present: 1 }]];
      }
      if (text.includes("target_type = 'channel'")) {
        return [[{ present: 1 }]];
      }
      return [[]];
    });

    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => ({ send: vi.fn(async () => ({})) })) },
      users: { fetch: vi.fn(async () => null) },
    };

    vi.setSystemTime(new Date("2026-02-14T12:00:00Z"));
    const retryWithinWindow = await __testables.checkSpecialDays(client, "test");
    expect(retryWithinWindow).toBe(false);
    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it("does not record radio tower occurrence when no channel send succeeds", async () => {
    detectRadioTowerMock.mockResolvedValueOnce(true);
    RPG_EVENT_CHANNELS_BY_GUILD.g1 = ["c1"];
    const client = {
      guilds: { cache: { get: vi.fn(() => ({ id: "g1" })) } },
      channels: { fetch: vi.fn(async () => null) },
      users: { fetch: vi.fn(async () => null) },
    };

    await __testables.checkRadioTowerEvent(client, "test");

    expect(client.channels.fetch).toHaveBeenCalledTimes(1);
    const occurrenceInserts = dbExecute.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT IGNORE INTO event_occurrences")
    );
    expect(occurrenceInserts).toHaveLength(0);
  });

  it("responds with help text for !events help", async () => {
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.mock.calls.find((call) => call[0] === "!events")?.[1];
    expect(handler).toBeTypeOf("function");

    const reply = vi.fn();
    await handler({
      message: { content: "!events help", reply },
    });
    expect(reply).toHaveBeenCalled();
    const messageText = reply.mock.calls[0][0];
    expect(messageText).toContain("!events help");
    expect(messageText).toContain("/subscriptions subscribe");
    expect(messageText).toContain("discord_announcements");
  });

  it("handles /events list", async () => {
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "events")?.[1];
    expect(handler).toBeTypeOf("function");

    const reply = vi.fn();
    await handler({
      interaction: {
        options: { getSubcommand: () => "list" },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
  });

  it("rejects unknown subscription ids", async () => {
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    expect(handler).toBeTypeOf("function");

    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: {
          getSubcommand: () => "subscribe",
          getString: () => "unknown_id",
        },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("Unknown event IDs");
  });

  it("lists subscriptions with descriptions", async () => {
    dbExecute.mockImplementation(async (sql) => {
      if (sql.includes("FROM event_subscriptions")) {
        return [[{ event_id: "soon" }]];
      }
      return [[]];
    });
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: { getSubcommand: () => "list" },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("Soon");
  });

  it("subscribes to valid event ids", async () => {
    dbExecute.mockImplementation(async () => [[]]);
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: {
          getSubcommand: () => "subscribe",
          getString: () => "soon",
        },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("Subscribed");
  });

  it("avoids duplicate subscriptions", async () => {
    dbExecute.mockImplementation(async (sql) => {
      if (sql.includes("FROM event_subscriptions")) {
        return [[{ event_id: "soon" }]];
      }
      return [[]];
    });
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: {
          getSubcommand: () => "subscribe",
          getString: () => "soon",
        },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("already subscribed");
  });

  it("reports no subscriptions when unsubscribing with none", async () => {
    dbExecute.mockImplementation(async () => [[]]);
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: {
          getSubcommand: () => "unsub_all",
        },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("no active subscriptions");
  });

  it("reports no subscriptions when unsubscribing specific ids", async () => {
    dbExecute.mockImplementation(async () => [[]]);
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const handler = register.slash.mock.calls.find((call) => call[0]?.name === "subscriptions")?.[1];
    const reply = vi.fn();
    await handler({
      interaction: {
        user: { id: "u1" },
        options: {
          getSubcommand: () => "unsubscribe",
          getString: () => "soon",
        },
        reply,
      },
    });
    expect(reply).toHaveBeenCalled();
    expect(reply.mock.calls[0][0].content).toContain("no active subscriptions");
  });

  it("forwards admin announcements to subscribers", async () => {
    dbExecute.mockImplementation(async (sql) => {
      if (sql.includes("FROM event_subscriptions")) {
        return [[{ user_id: "u1" }]];
      }
      return [[]];
    });
    const register = vi.fn();
    register.slash = vi.fn();
    register.listener = vi.fn();
    register.onMessage = vi.fn();

    registerEvents(register);
    const listener = register.listener.mock.calls[0][0];
    const { sendDm } = await vi.importMock("../../shared/dm.js");
    const client = {
      users: { fetch: vi.fn(async () => ({ id: "u1" })) },
    };
    const message = {
      id: "m1",
      guildId: "329934860388925442",
      channelId: "779468797009985576",
      createdTimestamp: 1700000000000,
      content: "New announcement!",
      url: "https://discord.com/channels/329934860388925442/779468797009985576/1",
      guild: { name: "TPPC" },
      channel: { name: "announcements" },
      embeds: [],
      attachments: new Map(),
      client,
    };
    await listener({ message });
    expect(__testables.isAdminAnnouncementChannel(message)).toBe(true);
    await __testables.forwardAdminAnnouncement(message);
    expect(client.users.fetch).toHaveBeenCalled();
    expect(sendDm).toHaveBeenCalled();
  });
});
