import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../shared/metrics.js", () => ({
  metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() },
}));

// Route the imported delay through the fake clock installed by each retry test.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms, value) => new Promise(resolve => setTimeout(resolve, ms, value)),
}));

import { RpgClient, __testables } from "../../rpg/rpg_client.js";

const { parseCookiePair, getSetCookiesFromResponse } = __testables;

function makeHeaders({ getSetCookie, raw, get } = {}) {
  return {
    getSetCookie,
    raw,
    get,
  };
}

function makeRes({ ok = true, status = 200, text = "OK", headers = {} } = {}) {
  return {
    ok,
    status,
    headers,
    text: vi.fn().mockResolvedValue(text),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("rpg_client helpers", () => {
  it("parses cookie pairs", () => {
    expect(parseCookiePair("session=abc; Path=/; HttpOnly")).toEqual(["session", "abc"]);
    expect(parseCookiePair("  name = value  ")).toEqual(["name", "value"]);
    expect(parseCookiePair("noequals")).toBeNull();
    expect(parseCookiePair("=bad")).toBeNull();
  });

  it("extracts set-cookie headers across header shapes", () => {
    const viaGetSetCookie = getSetCookiesFromResponse({
      headers: makeHeaders({ getSetCookie: () => ["a=1", "b=2"] }),
    });
    expect(viaGetSetCookie).toEqual(["a=1", "b=2"]);

    const viaRaw = getSetCookiesFromResponse({
      headers: makeHeaders({ raw: () => ({ "set-cookie": ["c=3"] }) }),
    });
    expect(viaRaw).toEqual(["c=3"]);

    const viaGet = getSetCookiesFromResponse({
      headers: makeHeaders({ get: () => "d=4" }),
    });
    expect(viaGet).toEqual(["d=4"]);
  });
});

describe("RpgClient login", () => {
  it("logs in and caches the session", async () => {
    const fetch = vi.fn().mockResolvedValue(makeRes({ status: 200, text: "Logout" }));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(Date, "now").mockReturnValue(1000);

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    await client.login();
    await client.login();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("https://example.test/login.php");
    expect(fetch.mock.calls[0][1]).toEqual(
      expect.objectContaining({ method: "POST" })
    );
  });

  it("throws on failed login status", async () => {
    const fetch = vi.fn().mockResolvedValue(makeRes({ status: 500, ok: false }));
    vi.stubGlobal("fetch", fetch);

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });

    await expect(client.login()).rejects.toThrow("RPG login failed");
  });

  it("throws when login response lacks logout marker", async () => {
    const fetch = vi.fn().mockResolvedValue(makeRes({ status: 200, text: "Welcome" }));
    vi.stubGlobal("fetch", fetch);

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });

    await expect(client.login()).rejects.toThrow("RPG login rejected");
  });
});

describe("RpgClient fetch helpers", () => {
  it.each(["fetchPage", "fetchForm"])("stops a redirect loop after five hops in %s", async (method) => {
    vi.stubGlobal("fetch", vi.fn());
    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);
    const redirect = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "/loop" }),
    });
    // Fail explicitly if the client makes a seventh request, rather than hanging.
    client._fetch = vi.fn().mockRejectedValue(new Error("unexpected seventh request"));
    for (let i = 0; i < 6; i += 1) client._fetch.mockResolvedValueOnce(redirect);

    await expect(client[method]("/foo", "x=y")).rejects.toThrow("redirect limit (5)");
    expect(client._fetch).toHaveBeenCalledTimes(6);
  });

  it.each(["fetchPage", "fetchForm"])("allows five finite redirects in %s", async (method) => {
    vi.stubGlobal("fetch", vi.fn());
    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);
    client._fetch = vi.fn().mockResolvedValue(makeRes({ text: "FINAL" }));
    for (let i = 0; i < 5; i += 1) {
      client._fetch.mockResolvedValueOnce(makeRes({
        ok: false,
        status: 302,
        headers: makeHeaders({ get: () => `/step/${i + 1}` }),
      }));
    }

    await expect(client[method]("/foo", "x=y")).resolves.toBe("FINAL");
    expect(client._fetch).toHaveBeenCalledTimes(6);
  });

  it("counts the login retry toward the same redirect budget", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);
    const redirect = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "/loop" }),
    });
    client._fetch = vi.fn().mockRejectedValue(new Error("unexpected seventh request"));
    client._fetch.mockResolvedValueOnce(makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "/login.php" }),
    }));
    for (let i = 0; i < 5; i += 1) client._fetch.mockResolvedValueOnce(redirect);

    await expect(client.fetchPage("/foo")).rejects.toThrow("redirect limit (5)");
    expect(client.login).toHaveBeenCalledTimes(2);
    expect(client._fetch).toHaveBeenCalledTimes(6);
  });

  it("retries fetchPage after login redirect", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);

    const res1 = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "https://example.test/login.php" }),
    });
    const res2 = makeRes({ status: 200, text: "OK" });
    client._fetch = vi.fn().mockResolvedValueOnce(res1).mockResolvedValueOnce(res2);

    const text = await client.fetchPage("/foo");

    expect(text).toBe("OK");
    expect(client.login).toHaveBeenCalledTimes(2);
  });

  it("follows redirect after login retry", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);

    const res1 = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "https://example.test/login.php" }),
    });
    const res2 = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "/team.php" }),
    });
    const res3 = makeRes({ status: 200, text: "TEAM" });
    client._fetch = vi.fn().mockResolvedValueOnce(res1).mockResolvedValueOnce(res2).mockResolvedValueOnce(res3);

    const text = await client.fetchPage("/foo");

    expect(text).toBe("TEAM");
    expect(client.login).toHaveBeenCalledTimes(2);
    expect(client._fetch).toHaveBeenCalledTimes(3);
    expect(client._fetch.mock.calls[2][0]).toBe("/team.php");
  });

  it("follows redirect location on fetchPage", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);

    const res1 = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "/next" }),
    });
    const res2 = makeRes({ status: 200, text: "NEXT" });
    client._fetch = vi.fn().mockResolvedValueOnce(res1).mockResolvedValueOnce(res2);

    const text = await client.fetchPage("/foo");

    expect(text).toBe("NEXT");
  });

  it("retries fetchForm after login redirect", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const client = new RpgClient({ baseUrl: "https://example.test", username: "u", password: "p" });
    client.login = vi.fn().mockResolvedValue(true);

    const res1 = makeRes({
      ok: false,
      status: 302,
      headers: makeHeaders({ get: () => "https://example.test/login.php" }),
    });
    const res2 = makeRes({ status: 200, text: "OK" });
    client._fetch = vi.fn().mockResolvedValueOnce(res1).mockResolvedValueOnce(res2);

    const text = await client.fetchForm("/foo", "x=y");

    expect(text).toBe("OK");
    expect(client.login).toHaveBeenCalledTimes(2);
  });
});

describe("shared TPPC session recovery", () => {
  const config = { baseUrl: "https://example.test", username: "u", password: "p" };
  const login = value => new Response(null, { status: 302, headers: {
    location: "/profile.php", "set-cookie": "session=" + value + "; Path=/",
  } });
  const form = '<form action="/login.php"><input name="LoginID"><input name="NewPass"></form>';

  afterEach(() => vi.useRealTimers());

  it.each(["redirect", "form"])("recovers once from a login %s without reusing an expired cookie", async kind => {
    const fetch = vi.fn().mockResolvedValueOnce(login("old"))
      .mockResolvedValueOnce(kind === "redirect"
        ? new Response(null, { status: 302, headers: { location: "/login.php" } })
        : new Response(form))
      .mockResolvedValueOnce(login("new")).mockResolvedValueOnce(new Response("Standings"));
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient(config);
    await expect(client.fetchPage("/safari_zone.php")).resolves.toBe("Standings");
    expect(fetch.mock.calls.map(([, options]) => [options.method, options.headers.Cookie])).toEqual([
      ["POST", undefined], ["GET", "session=old"], ["POST", undefined], ["GET", "session=new"],
    ]);
  });

  it("stops when the refreshed session is also rejected", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(login("old")).mockResolvedValueOnce(new Response(form))
      .mockResolvedValueOnce(login("new")).mockResolvedValueOnce(new Response(form));
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient(config);
    await expect(client.fetchPage("/winners_circle.php")).rejects.toThrow("session refresh");
    expect(client.loggedIn).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps a valid login past ten minutes and retries one dropped GET", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(login("current"))
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(new Response("Speed Tower"));
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient(config);
    await client.login();
    vi.advanceTimersByTime(11 * 60_000);
    expect(await client.fetchPage("/speed_tower.php")).toBe("Speed Tower");
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["POST", "GET", "GET"]);
  });

  function mockPageResponses(...responses) {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(login("current"));
    for (const response of responses) fetch.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it.each([502, 503, 504])("retries an opted-in Speed Tower GET once after HTTP %i using the original deadline", async status => {
    const failed = new Response("Gateway error", { status });
    const fetch = mockPageResponses(failed, new Response("Speed Tower"));
    const client = new RpgClient(config);
    const result = client.fetchPage("/speed_tower.php", { retryGatewayErrors: true });
    const checkTiming = async () => {
      await vi.advanceTimersByTimeAsync(249);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(3);
    };
    await Promise.all([expect(result).resolves.toBe("Speed Tower"), checkTiming()]);
    expect(failed.bodyUsed).toBe(true);
    expect(fetch.mock.calls.map(([url, options]) => [new URL(url).pathname, options.method])).toEqual([
      ["/login.php", "POST"], ["/speed_tower.php", "GET"], ["/speed_tower.php", "GET"],
    ]);
    expect(fetch.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
    expect(fetch.mock.calls[2][1].signal).toBe(fetch.mock.calls[1][1].signal);
  });

  it.each([
    ["a default GET", 503, {}, undefined],
    ["forbidden access", 403, {}, { retryGatewayErrors: true }],
    ["a rate limit", 429, {}, { retryGatewayErrors: true }],
    ["Retry-After", 503, { "Retry-After": "60" }, { retryGatewayErrors: true }],
    ["a Cloudflare challenge", 503, { "cf-mitigated": "challenge" }, { retryGatewayErrors: true }],
  ])("does not retry %s", async (_, status, headers, options) => {
    const fetch = mockPageResponses(new Response(null, { status, headers }));
    const client = new RpgClient(config);
    const rejected = expect(client.fetchPage("/speed_tower.php", options)).rejects.toThrow(`HTTP ${status}`);
    await Promise.all([rejected, vi.advanceTimersByTimeAsync(250)]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  function droppedBody() {
    const res = makeRes();
    res.text.mockRejectedValueOnce(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    return res;
  }

  it("recovers a dropped Speed Tower response body without another login", async () => {
    const fetch = mockPageResponses(droppedBody(), new Response("Speed Tower"));
    const client = new RpgClient(config);
    const result = client.fetchPage("/speed_tower.php", { retryGatewayErrors: true });
    await Promise.all([expect(result).resolves.toBe("Speed Tower"), vi.advanceTimersByTimeAsync(250)]);
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["POST", "GET", "GET"]);
    expect(fetch.mock.calls[2][1].signal).toBe(fetch.mock.calls[1][1].signal);
  });

  it.each([
    ["two gateway errors", () => new Response(null, { status: 502 }), "HTTP 502"],
    ["a gateway error followed by a dropped body", droppedBody, "terminated"],
  ])("exhausts a single retry budget for %s", async (_, nextResponse, error) => {
    const fetch = mockPageResponses(new Response(null, { status: 503 }), nextResponse());
    const client = new RpgClient(config);
    const result = client.fetchPage("/speed_tower.php", { retryGatewayErrors: true });
    const rejected = expect(result).rejects.toThrow(error);
    await Promise.all([rejected, vi.advanceTimersByTimeAsync(500)]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry a dropped form submission or a rejected login", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(login("current"))
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/login.php" } }));
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient(config);
    await expect(client.fetchForm("/search.php", "x=y")).rejects.toThrow("fetch failed");
    await expect(client.login({ force: true })).rejects.toThrow("login rejected");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("limits queue wait and stalled bodies, then releases the session for other commands", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(login("current"))
      .mockImplementationOnce(async (_, { signal }) => ({
        ok: true, text: () => new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      }))
      .mockResolvedValueOnce(new Response("Next"));
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient({ ...config, timeoutMs: 100 });
    const queued = new RpgClient({ ...config, timeoutMs: 50 });
    const blocked = expect(client.fetchPage("/speed_tower.php")).rejects.toThrow("timed out");
    const waiting = expect(queued.fetchPage("/safari_zone.php")).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(50);
    await waiting;
    await vi.advanceTimersByTimeAsync(50);
    await blocked;
    expect(await client.fetchPage("/winners_circle.php")).toBe("Next");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("never forwards the shared cookie to another origin", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(login("current")).mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://other.example/challenge" } })
    );
    vi.stubGlobal("fetch", fetch);
    const client = new RpgClient(config);
    await expect(client.fetchPage("/speed_tower.php")).rejects.toThrow("Unexpected RPG origin");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
