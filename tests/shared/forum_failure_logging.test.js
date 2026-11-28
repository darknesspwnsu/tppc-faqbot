import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db.js", () => ({ getDb: vi.fn() }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn(() => true) }));
vi.mock("../../shared/logger.js", () => ({ logger: {
  warn: vi.fn(), error: vi.fn(), serializeError: (error) => error,
} }));
vi.mock("../../shared/metrics.js", () => ({ metrics: {
  incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn(),
} }));
vi.mock("../../shared/scheduler_registry.js", () => ({ registerScheduler: vi.fn() }));

import { getDb } from "../../db.js";
import { isAdminOrPrivileged } from "../../auth.js";
import { logger } from "../../shared/logger.js";
import { registerScheduler } from "../../shared/scheduler_registry.js";
import { registerThreadWatch, registerThreadWatchScheduler } from "../../tools/thread_watch.js";
import { registerForumList } from "../../contests/get_forum_list.js";
import { registerLotto } from "../../contests/lotto.js";

let nextGuildId = 0;
const forumUrl = "https://forums.tppc.info/showthread.php?t=123";

function failureFetch(kind) {
  return vi.fn(async () => {
    if (kind === "network") throw new TypeError("fetch failed");
    return new Response("Access denied", {
      status: 403,
      headers: kind === "challenge" ? { "cf-mitigated": "challenge" } : { server: "cloudflare" },
    });
  });
}

function expectSeverity(kind, event) {
  const level = kind === "challenge" ? "warn" : "error";
  const other = level === "warn" ? "error" : "warn";
  expect(logger[level]).toHaveBeenCalledWith(event, expect.objectContaining({
    error: expect.objectContaining({
      code: kind === "challenge" ? "CLOUDFLARE_CHALLENGE" : kind === "network" ? "NETWORK_ERROR" : "HTTP_ERROR",
    }),
  }));
  expect(logger[other]).not.toHaveBeenCalled();
}

describe.each(["challenge", "http", "network"])("forum failure logging (%s)", (kind) => {
  beforeEach(() => {
    nextGuildId += 1;
    isAdminOrPrivileged.mockReturnValue(true);
    vi.stubGlobal("fetch", failureFetch(kind));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps unexpected subscription fetch failures visible at the default error level", async () => {
    const register = { expose: vi.fn(), component: vi.fn() };
    registerThreadWatch(register);
    await register.expose.mock.calls[0][0].handler({
      message: { reply: vi.fn() }, rest: "sub 123", cmd: "!threadwatch",
    });
    expectSeverity(kind, "threadwatch.thread_fetch_failed");
  });

  it("uses the same severity for forum username lookup failures", async () => {
    global.fetch.mockResolvedValueOnce(new Response("<title>TPPC Forums</title>"));
    const register = { expose: vi.fn(), component: vi.fn() };
    registerThreadWatch(register);
    await register.expose.mock.calls[0][0].handler({
      message: { reply: vi.fn() }, rest: "sub 123 --user Example", cmd: "!threadwatch",
    });
    expectSeverity(kind, "threadwatch.user_lookup_failed");
  });

  it("keeps scheduled polling fetch failures visible without mislabeling HTTP 403", async () => {
    vi.useFakeTimers();
    getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([[{
      id: 1, user_id: "user", thread_id: 123, thread_url: forumUrl, last_seen_post_id: 1,
    }]]) });
    registerThreadWatchScheduler();
    const [, start, stop] = registerScheduler.mock.calls[0];
    start();
    try {
      await vi.runOnlyPendingTimersAsync();
      expectSeverity(kind, "threadwatch.poll.fetch_failed");
    } finally {
      stop();
    }
  });

  it("uses the same severity for the forum list command", async () => {
    const register = { slash: vi.fn() };
    registerForumList(register);
    await register.slash.mock.calls[0][1]({ interaction: {
      guildId: `forum-list-${nextGuildId}`, user: { id: "user" },
      options: { getString: (name) => name === "url" ? forumUrl : null },
      deferReply: vi.fn(), editReply: vi.fn(),
    } });
    expectSeverity(kind, "getforumlist.scrape_failed");
  });

  it.each([
    ["status", "lotto.refresh.failed"],
    ["invalid", "lotto.invalid.scrape_failed"],
  ])("uses the same severity for lotto %s fetches", async (rest, event) => {
    getDb.mockReturnValue({ execute: vi.fn().mockResolvedValue([[{
      active: 1, thread_url: forumUrl, start_post_id: 1,
    }]]) });
    const register = vi.fn();
    registerLotto(register);
    await register.mock.calls[0][1]({ rest, message: {
      guildId: `lotto-${nextGuildId}`, author: { id: "user" },
      reply: vi.fn().mockResolvedValue({ edit: vi.fn() }),
    } });
    expectSeverity(kind, event);
  });
});
