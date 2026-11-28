import { afterEach, describe, it, expect, vi } from "vitest";
vi.mock("../../shared/metrics.js", () => ({ metrics: { incrementExternalFetch: vi.fn() } }));
import { metrics } from "../../shared/metrics.js";
import { computePageCountFromHtml, fetchWithTimeout } from "../../shared/forum_scrape.js";

describe("shared/forum_scrape.js", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("records one diagnosed failure for a challenge instead of counting its HTML as success", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("challenge", {
      status: 403, headers: { "cf-mitigated": "challenge" },
    })));
    await expect(fetchWithTimeout("https://forums.tppc.info/showthread.php?t=1", { metricsKey: "lotto" }))
      .rejects.toMatchObject({ code: "CLOUDFLARE_CHALLENGE", status: 403, expected: true });
    expect(metrics.incrementExternalFetch).toHaveBeenCalledExactlyOnceWith("lotto", "error", {
      error_code: "CLOUDFLARE_CHALLENGE", host: "forums.tppc.info", http_status: 403,
    });
  });

  it("does not record success until the response body has been read", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      status: 200, text: vi.fn().mockRejectedValue(new Error("stream closed")),
    }));
    await expect(fetchWithTimeout("https://forums.tppc.info/", { metricsKey: "threadwatch" }))
      .rejects.toMatchObject({ code: "NETWORK_ERROR", cause: { message: "stream closed" } });
    expect(metrics.incrementExternalFetch).toHaveBeenCalledTimes(1);
    expect(metrics.incrementExternalFetch.mock.calls[0][1]).toBe("error");
  });

  it("classifies an aborted request as a timeout without claiming Cloudflare blocked it", async () => {
    vi.stubGlobal("fetch", vi.fn((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));
    await expect(fetchWithTimeout("https://forums.tppc.info/", { timeoutMs: 1, metricsKey: "forumlist" }))
      .rejects.toMatchObject({ code: "TIMEOUT", expected: false });
    expect(metrics.incrementExternalFetch.mock.calls[0][2].error_code).toBe("TIMEOUT");
  });

  it("parses page count from 'Show results' text", () => {
    const html = "Show results 1 to 25 of 706";
    expect(computePageCountFromHtml(html)).toBe(29);
  });

  it("parses page count from 'Showing results' text", () => {
    const html = "Showing results 701 to 706 of 706";
    expect(computePageCountFromHtml(html)).toBe(118);
  });

  it("parses page count from 'Page X of Y'", () => {
    const html = "Page 29 of 29";
    expect(computePageCountFromHtml(html)).toBe(29);
  });

  it("prefers 'Page X of Y' when both markers exist", () => {
    const html = "Page 1 of 237 Showing results 1 to 25 of 5,000";
    expect(computePageCountFromHtml(html, { maxPages: 1000 })).toBe(237);
  });

  it("caps page count at maxPages", () => {
    const html = "Page 1 of 237 Showing results 1 to 25 of 5,000";
    expect(computePageCountFromHtml(html)).toBe(200);
  });

  it("defaults to 1 when no markers are found", () => {
    expect(computePageCountFromHtml("no pagination here")).toBe(1);
  });
});
