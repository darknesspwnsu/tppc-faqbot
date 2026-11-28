import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("../../shared/metrics.js", () => ({ metrics: { incrementExternalFetch: vi.fn() } }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), serializeError: (err) => ({ code: err.code, host: err.host, status: err.status, expected: err.expected }) } }));

import { ForumClient } from "../../verification/forum_client.js";
import { metrics } from "../../shared/metrics.js";
import { logger } from "../../shared/logger.js";

function makeResponse({ status = 200, body = "", cookies = [] } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
    headers: {
      getSetCookie: () => cookies,
    },
  };
}

describe("ForumClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("throws when credentials are missing", () => {
    expect(() => new ForumClient({ username: "", password: "" })).toThrow(/missing credentials/i);
  });

  it("stops before submitting credentials when the login page is challenged", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("challenge body", {
      status: 403, headers: { "cf-mitigated": "challenge" },
    }));
    global.fetch = fetchMock;
    const client = new ForumClient({ username: "bot", password: "secret-password" });
    const result = await client.sendVerificationPm({ forumUsername: "User", token: "secret-token" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Cloudflare challenge") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(metrics.incrementExternalFetch).toHaveBeenCalledExactlyOnceWith("forum_verification", "error", {
      error_code: "CLOUDFLARE_CHALLENGE", host: "forums.tppc.info", http_status: 403,
    });
    expect(logger.warn).toHaveBeenCalledWith("forum.verification.fetch_failed", expect.objectContaining({
      error: expect.objectContaining({ code: "CLOUDFLARE_CHALLENGE", expected: true }),
    }));
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/secret-password|secret-token|challenge body/);
  });

  it("rejects a challenge page served with HTTP 200 instead of assuming login succeeded", async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response('<script>window._cf_chl_opt = {};</script>'));
    const client = new ForumClient({ username: "bot", password: "pass" });
    await expect(client.login()).rejects.toMatchObject({ code: "CLOUDFLARE_CHALLENGE", status: 200 });
    expect(client.loggedIn).toBe(false);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("sends verification PM on success", async () => {
    const fetchMock = vi.fn()
      // login GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="guest">' }))
      // login POST
      .mockResolvedValueOnce(makeResponse({ status: 302 }))
      // newpm GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="tok123">' }))
      // insertpm POST
      .mockResolvedValueOnce(makeResponse({ status: 302 }));

    global.fetch = fetchMock;

    const client = new ForumClient({
      baseUrl: "https://forums.tppc.info",
      username: "bot",
      password: "pass",
      bcc: "",
    });

    const res = await client.sendVerificationPm({
      forumUsername: "User",
      discordTag: "Tag#0001",
      token: "abc123",
    });

    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("returns user-not-found error", async () => {
    const fetchMock = vi.fn()
      // login GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="guest">' }))
      // login POST
      .mockResolvedValueOnce(makeResponse({ status: 302 }))
      // newpm GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="tok123">' }))
      // insertpm POST with error page
      .mockResolvedValueOnce(makeResponse({ status: 200, body: "The following users were not found:" }));

    global.fetch = fetchMock;

    const client = new ForumClient({
      baseUrl: "https://forums.tppc.info",
      username: "bot",
      password: "pass",
      bcc: "",
    });

    const res = await client.sendVerificationPm({
      forumUsername: "Missing",
      discordTag: "",
      token: "abc123",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/could not be found/i);
  });

  it("returns error when login fails", async () => {
    const fetchMock = vi.fn()
      // login GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="guest">' }))
      // login POST (fail)
      .mockResolvedValueOnce(makeResponse({ status: 500, body: "" }));

    global.fetch = fetchMock;

    const client = new ForumClient({
      baseUrl: "https://forums.tppc.info",
      username: "bot",
      password: "pass",
      bcc: "",
    });

    const res = await client.sendVerificationPm({
      forumUsername: "User",
      discordTag: "Tag#0001",
      token: "abc123",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/login failed/i);
  });

  it("returns error when PM request throws", async () => {
    const fetchMock = vi.fn()
      // login GET
      .mockResolvedValueOnce(makeResponse({ status: 200, body: '<input name="securitytoken" value="guest">' }))
      // login POST
      .mockResolvedValueOnce(makeResponse({ status: 302 }))
      // newpm GET throws
      .mockRejectedValueOnce(new Error("network down"));

    global.fetch = fetchMock;

    const client = new ForumClient({
      baseUrl: "https://forums.tppc.info",
      username: "bot",
      password: "pass",
      bcc: "",
    });

    const res = await client.sendVerificationPm({
      forumUsername: "User",
      discordTag: "Tag#0001",
      token: "abc123",
    });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/network request failed/i);
  });
});
