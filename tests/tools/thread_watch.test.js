import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

vi.mock("../../db.js", () => ({ getDb: vi.fn() }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn() }));
vi.mock("../../shared/dm.js", () => ({ sendDm: vi.fn() }));
vi.mock("../../shared/logger.js", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), serializeError: (e) => e } }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { incrementSchedulerRun: vi.fn() } }));
vi.mock("../../shared/scheduler_registry.js", () => ({ registerScheduler: vi.fn() }));
vi.mock("../../shared/forum_scrape.js", async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithTimeout: vi.fn(),
}));

import { __testables } from "../../tools/thread_watch.js";

const {
  tokenizeArgs,
  parseSubOptions,
  parseThreadInput,
  extractThreadIdFromHtml,
  extractThreadTitleFromHtml,
  extractThreadOpFromHtml,
  parsePostsFromHtml,
  formatSnippet,
  buildPostHotlink,
} = __testables;

describe("tools/thread_watch.js", () => {
  it("tokenizes quoted arguments", () => {
    const tokens = tokenizeArgs('sub 123 --user "Foo Bar"');
    expect(tokens).toEqual(["sub", "123", "--user", "Foo Bar"]);
  });

  it("parses sub options with filters", () => {
    expect(parseSubOptions(["123", "--op"]).filterMode).toBe("op");
    expect(parseSubOptions(["123", "--user", "Foo"]).filterUser).toBe("Foo");
    expect(parseSubOptions(["--user", "Foo", "--op", "123"]).error).toMatch(/Choose only one filter/);
  });

  it("parses thread input from numeric or url", () => {
    const num = parseThreadInput("641631");
    expect(num.threadId).toBe(641631);
    expect(num.threadUrl).toContain("showthread.php?t=641631");

    const url = parseThreadInput("https://forums.tppc.info/showthread.php?t=123&page=2#post123");
    expect(url.threadId).toBe(123);
    expect(url.threadUrl).toBe("https://forums.tppc.info/showthread.php?t=123");
  });

  it("extracts thread title and op", () => {
    const html = `
      <title>TPPC Forums - The TPPC Lottery</title>
      <table id="post111">
        <tr><td><div id="postmenu_111"><a class="bigusername">Haunter</a></div></td></tr>
      </table>
    `;
    expect(extractThreadTitleFromHtml(html)).toBe("The TPPC Lottery");
    expect(extractThreadOpFromHtml(html)).toBe("Haunter");
  });

  it("extracts posts from html", () => {
    const html = `
      <table id="post111">
        <div id="postmenu_111"><a class="bigusername">UserOne</a></div>
        <div id="post_message_111">Hello there</div>
      </table>
      <table id="post222">
        <div id="postmenu_222"><a class="bigusername">UserTwo</a></div>
        <div id="post_message_222">Hi again</div>
      </table>
    `;
    const posts = parsePostsFromHtml(html);
    expect(posts).toHaveLength(2);
    expect(posts[0].postId).toBe(111);
    expect(posts[1].username).toBe("UserTwo");
  });

  it("builds snippets and hotlinks", () => {
    const snippet = formatSnippet("x".repeat(300), 20);
    expect(snippet.length).toBe(20);
    expect(snippet.endsWith("…")).toBe(true);
    expect(buildPostHotlink(123)).toBe(
      "https://forums.tppc.info/showthread.php?p=123#post123"
    );
  });

  it("extracts thread id from html", () => {
    const html = '<a href="showthread.php?t=98765">link</a>';
    expect(extractThreadIdFromHtml(html)).toBe(98765);
  });
});

describe("threadwatch polling recovery", () => {
  let fetchForumPage;
  let execute;
  let metrics;
  let stop;

  const rows = [1, 2].map((id) => ({
    id,
    user_id: "123456789012345678",
    thread_id: id,
    thread_url: `https://forums.tppc.info/showthread.php?t=${id}`,
    last_seen_post_id: 100,
    filter_mode: "any",
  }));

  function fetchError(code) {
    return Object.assign(new Error(code), { code });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T18:00:00Z"));
    vi.resetModules();
    const { getDb } = await import("../../db.js");
    const scrape = await import("../../shared/forum_scrape.js");
    const metricsModule = await import("../../shared/metrics.js");
    const { registerScheduler } = await import("../../shared/scheduler_registry.js");
    const { registerThreadWatchScheduler } = await import("../../tools/thread_watch.js");
    fetchForumPage = scrape.fetchWithTimeout;
    metrics = metricsModule.metrics;
    execute = vi.fn(async () => [rows]);
    getDb.mockReturnValue({ execute });
    fetchForumPage.mockResolvedValue("<html><body>No posts</body></html>");
    registerThreadWatchScheduler();
    const [, start, stopScheduler] = registerScheduler.mock.calls.at(-1);
    stop = stopScheduler;
    start();
  });

  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  it.each(["CLOUDFLARE_CHALLENGE", "TIMEOUT", "NETWORK_ERROR"])(
    "backs off %s without retrying the remaining watched threads",
    async (code) => {
      fetchForumPage.mockRejectedValue(fetchError(code));

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(fetchForumPage).toHaveBeenCalledTimes(1);
      expect(metrics.incrementSchedulerRun).toHaveBeenCalledExactlyOnceWith(
        "threadwatch", "error", { reason: "fetch_failed" }
      );
      expect(execute.mock.calls.every(([sql]) => !/UPDATE/.test(sql))).toBe(true);

      await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
      expect(fetchForumPage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchForumPage).toHaveBeenCalledTimes(2);
    }
  );

  it("caps repeated failed probes at one every six hours", async () => {
    fetchForumPage.mockRejectedValue(fetchError("CLOUDFLARE_CHALLENGE"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    let probes = 1;
    for (const minutes of [30, 60, 120, 240, 360, 360]) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(fetchForumPage).toHaveBeenCalledTimes(probes);
      await vi.advanceTimersByTimeAsync(1);
      probes += 1;
      expect(fetchForumPage).toHaveBeenCalledTimes(probes);
    }
  });

  it.each([429, 503])("backs off a host-wide HTTP %s without fetching the next thread", async (status) => {
    fetchForumPage.mockRejectedValue(Object.assign(fetchError("HTTP_ERROR"), { status }));

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(fetchForumPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchForumPage).toHaveBeenCalledTimes(2);
  });

  it("continues other threads after a thread-specific HTTP error without host cooldown", async () => {
    fetchForumPage.mockRejectedValueOnce(Object.assign(fetchError("HTTP_ERROR"), { status: 404 }));

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(fetchForumPage).toHaveBeenCalledTimes(2);
    expect(fetchForumPage.mock.calls[1][0]).toContain("t=2");
    expect(metrics.incrementSchedulerRun).toHaveBeenLastCalledWith(
      "threadwatch", "error", { reason: "fetch_failed" }
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(4);
  });

  it("resumes ten-minute polling and resets backoff after a fully successful scan", async () => {
    fetchForumPage.mockRejectedValueOnce(fetchError("CLOUDFLARE_CHALLENGE"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(3);
    expect(metrics.incrementSchedulerRun).toHaveBeenLastCalledWith("threadwatch", "ok");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(5);

    fetchForumPage.mockRejectedValueOnce(fetchError("TIMEOUT"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(8);
  });

  it("does not reset escalating cooldown when an earlier thread succeeds", async () => {
    fetchForumPage.mockRejectedValueOnce(fetchError("CLOUDFLARE_CHALLENGE"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    fetchForumPage.mockResolvedValueOnce("<html></html>");
    fetchForumPage.mockRejectedValueOnce(fetchError("CLOUDFLARE_CHALLENGE"));

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(fetchForumPage).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchForumPage).toHaveBeenCalledTimes(5);
  });

  it("does not restart the scheduler if it is stopped during an active fetch", async () => {
    let resolveFetch;
    fetchForumPage.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.advanceTimersByTime(10 * 60_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchForumPage).toHaveBeenCalledTimes(1);

    stop();
    resolveFetch("<html></html>");
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    expect(fetchForumPage).toHaveBeenCalledTimes(1);
    const callsAfterStop = fetchForumPage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(fetchForumPage).toHaveBeenCalledTimes(callsAfterStop);
  });

  it("stops a paginated scan after its pending first page without requesting follow-up pages", async () => {
    let resolveFetch;
    fetchForumPage.mockImplementationOnce(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.advanceTimersByTime(10 * 60_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchForumPage).toHaveBeenCalledTimes(1);

    stop();
    resolveFetch("<html><div>Page 1 of 1000</div></html>");
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchForumPage).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(execute.mock.calls.every(([sql]) => !/UPDATE/.test(sql))).toBe(true);
  });
});
