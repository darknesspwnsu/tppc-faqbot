import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const { httpGet } = vi.hoisted(() => ({ httpGet: vi.fn() }));
vi.mock("node:http", () => ({ default: { get: httpGet }, get: httpGet }));
vi.mock("node:https", () => ({ default: { get: httpGet }, get: httpGet }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => true }));
vi.mock("../../shared/metrics.js", () => ({
  metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() },
}));
vi.mock("../../shared/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), serializeError: error => ({ message: error?.message }) },
}));

const JSON_URL = "https://example.test/rarity.json";
const LIVE_URL = "https://www.tppcrpg.net/rarity.html";
const TODAY = "12-08-2026 06:30 EST";
const YESTERDAY = "12-07-2026 06:30 EST";
const NOW = "2026-12-08T18:27:00Z";
const TEN_MINUTES = 600_000;
const originalEnv = { ...process.env };
let responses;
let requests;
let currentModule;
let currentRegistry;

function rarityJson(banner = TODAY, genderless = 84, meta = {}) {
  return JSON.stringify({
    meta: { lastUpdatedText: banner, count: 1, ...meta },
    data: { Mew: { rank: 1, male: 0, female: 0, genderless, ungendered: 7, total: genderless + 7 } },
  });
}

function rarityHtml(banner = TODAY, genderless = 84) {
  return `<html><body><p>Last Updated: ${banner.replace(/ EST$/, "")}</p><table>
    <tr><th>Rank</th><th>Pok&eacute;mon</th><th>Male</th><th>Female</th><th>Genderless</th><th>Ungendered</th><th>Total</th></tr>
    <tr><td>1</td><td>Mew</td><td>0</td><td>0</td><td>${genderless}</td><td>7</td><td>${genderless + 7}</td></tr>
  </table></body></html>`;
}

function requestKey(url) {
  const parsed = new URL(String(url));
  return `${parsed.origin}${parsed.pathname}`;
}

function respond(url, payload) { responses.set(url, payload); }
function advanceClock(ms = TEN_MINUTES) { vi.setSystemTime(new Date(Date.now() + ms)); }
async function flush() { await new Promise(resolve => setImmediate(resolve)); }
async function loadRarity() {
  vi.resetModules();
  currentModule = await import("../../tools/rarity.js");
  currentRegistry = await import("../../shared/scheduler_registry.js");
  return currentModule;
}
function commandHandlers(module) {
  const register = { expose: vi.fn() };
  module.registerRarity(register);
  return Object.fromEntries(register.expose.mock.calls.map(([command]) => [command.name, command.handler]));
}
function messageMock() {
  return { author: { id: "123456789012345678" }, reply: vi.fn(async () => ({})), channel: { send: vi.fn(async () => ({})) } };
}

beforeEach(() => {
  process.env = { ...originalEnv, RARITY_JSON_URL: JSON_URL, RARITY_REFRESH_MS: "600000", RARITY_DAILY_REFRESH_ET: "07:10" };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  responses = new Map();
  requests = [];
  currentModule = null;
  currentRegistry = null;
  httpGet.mockImplementation((url, optionsOrCallback, maybeCallback) => {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    const req = new EventEmitter();
    req.destroy = vi.fn(error => {
      if (error) process.nextTick(() => req.emit("error", error));
      return req;
    });
    const entry = { req, res: null, finish: null };
    requests.push(entry);
    const configured = responses.get(requestKey(url));
    process.nextTick(() => {
      if (configured instanceof Error || configured === undefined) {
        req.emit("error", configured || new Error(`Unexpected request: ${url}`));
        return;
      }
      const reply = typeof configured === "string" ? { payload: configured } : configured;
      const res = new EventEmitter();
      entry.res = res;
      res.statusCode = reply.statusCode ?? 200;
      res.headers = reply.headers || {};
      res.setEncoding = vi.fn();
      res.resume = vi.fn();
      res.destroy = vi.fn();
      entry.finish = () => { res.emit("data", reply.payload || ""); res.emit("end"); };
      callback(res);
      if (!reply.hold) entry.finish();
    });
    return req;
  });
});

afterEach(() => {
  currentRegistry?.stopAll();
  process.env = { ...originalEnv };
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("main rarity source and cache", () => {
  it("reads live TPPC directly by default, without requesting a mirror", async () => {
    delete process.env.RARITY_JSON_URL;
    respond(LIVE_URL, rarityHtml());
    const { __testables, resolveRarityEntry } = await loadRarity();
    expect(await __testables.refresh()).toMatchObject({ ok: true, fresh: true, source: LIVE_URL });
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 91, genderless: 84 } });
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(requestKey(httpGet.mock.calls[0][0])).toBe(LIVE_URL);
  });

  it.each([
    "https://darknesspwnsu.github.io/tppc-data/data/rarity.json",
    "https://raw.githubusercontent.com/darknesspwnsu/tppc-data/main/data/rarity.json",
  ])("migrates deployed legacy source %s to a single live request", async url => {
    process.env.RARITY_JSON_URL = url;
    respond(LIVE_URL, rarityHtml());
    const { __testables } = await loadRarity();
    expect(await __testables.refresh()).toMatchObject({ ok: true, fresh: true, source: LIVE_URL });
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(requestKey(httpGet.mock.calls[0][0])).toBe(LIVE_URL);
  });

  it("uses an explicitly configured custom JSON source alone", async () => {
    respond(JSON_URL, rarityJson());
    const { __testables, resolveRarityEntry } = await loadRarity();
    expect(await __testables.refresh()).toMatchObject({ ok: true, fresh: true, source: JSON_URL });
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 91 } });
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["malformed JSON", "<html>Temporary error</html>"],
    ["empty data", JSON.stringify({ meta: { lastUpdatedText: TODAY }, data: {} })],
    ["invalid counts", rarityJson(TODAY, -1)],
    ["missing source banner", rarityJson(null, 83, { generatedAt: new Date(NOW).getTime() })],
    ["incorrect metadata count", rarityJson(TODAY, 83, { count: 2 })],
    ["future source timestamp", rarityJson("12-09-2026 06:30 EST")],
  ])("preserves known-good cache after %s without a second source request", async (_label, badPayload) => {
    respond(JSON_URL, rarityJson());
    const { __testables, resolveRarityEntry } = await loadRarity();
    await __testables.refresh();
    advanceClock();
    respond(JSON_URL, badPayload);
    expect(await __testables.refresh()).toMatchObject({ ok: false });
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 91 } });
    expect(httpGet).toHaveBeenCalledTimes(2);
  });

  it("retains newer cached counts when the source goes backwards", async () => {
    respond(JSON_URL, rarityJson());
    const { __testables, resolveRarityEntry } = await loadRarity();
    await __testables.refresh();
    advanceClock();
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    expect(await __testables.refresh()).toMatchObject({ ok: false });
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 91 } });
  });

  it("retains valid stale data and retries after ten minutes even late in the day", async () => {
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    const { __testables, resolveRarityEntry } = await loadRarity();
    expect(await __testables.refresh()).toMatchObject({ ok: true, fresh: false });
    advanceClock(9 * 60_000);
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 90 } });
    expect(httpGet).toHaveBeenCalledTimes(1);
    respond(JSON_URL, rarityJson());
    advanceClock(60_000);
    expect(await resolveRarityEntry("Mew")).toMatchObject({ entry: { total: 91 } });
    expect(httpGet).toHaveBeenCalledTimes(2);
  });
});

describe("main rarity request bound", () => {
  it("shares one pending request and applies the same cooldown to startup, reloads and reads", async () => {
    respond(JSON_URL, { payload: rarityJson(YESTERDAY, 83), hold: true });
    const module = await loadRarity();
    const handlers = commandHandlers(module);
    const pending = Array.from({ length: 100 }, () => module.__testables.refresh());
    await flush();
    expect(httpGet).toHaveBeenCalledTimes(1);
    requests[0].finish();
    const results = await Promise.all(pending);
    expect(results.every(result => result.ok && result.reused)).toBe(true);
    const message = messageMock();
    for (let i = 0; i < 100; i += 1) {
      await handlers.rarityreload({ message });
      await module.resolveRarityEntry("Mew");
      module.registerRarity({ expose: vi.fn() });
    }
    expect(httpGet).toHaveBeenCalledTimes(1);
    advanceClock(TEN_MINUTES - 1);
    expect(await module.__testables.refresh()).toMatchObject({ reused: true });
    expect(httpGet).toHaveBeenCalledTimes(1);
    respond(JSON_URL, rarityJson());
    advanceClock(1);
    expect(await module.__testables.refresh()).toMatchObject({ reused: false, ok: true });
    expect(httpGet).toHaveBeenCalledTimes(2);
  });

  it("does not retry a failed request during the shared cooldown", async () => {
    respond(JSON_URL, new Error("Network unavailable"));
    const { __testables, resolveRarityEntry } = await loadRarity();
    expect(await __testables.refresh()).toMatchObject({ ok: false, reused: false });
    for (let i = 0; i < 100; i += 1) {
      expect(await __testables.refresh()).toMatchObject({ ok: false, reused: true });
      expect(await resolveRarityEntry("Mew")).toMatchObject({ ok: false, reason: "unavailable" });
    }
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it("clamps a one-millisecond configuration and keeps a single scheduler", async () => {
    process.env.RARITY_REFRESH_MS = "1";
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    const module = await loadRarity();
    await module.__testables.refresh();
    module.registerRarityScheduler();
    module.registerRarityScheduler();
    expect(vi.getTimerCount()).toBe(0);
    expect(currentRegistry.listSchedulers()).toEqual(["rarity"]);
    currentRegistry.startAll();
    currentRegistry.startAll();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES - 1);
    expect(httpGet).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(httpGet).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await module.__testables.refresh();
    expect(httpGet).toHaveBeenCalledTimes(2);
  });

  it("does not fetch repeatedly on healthy scheduler ticks", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, rarityJson());
    const module = await loadRarity();
    await module.__testables.refresh();
    module.registerRarityScheduler();
    currentRegistry.startAll();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("stays stopped if an in-flight scheduled fetch completes after shutdown", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    const module = await loadRarity();
    await module.__testables.refresh();
    respond(JSON_URL, { payload: rarityJson(), hold: true });
    module.registerRarityScheduler();
    currentRegistry.startAll();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(httpGet).toHaveBeenCalledTimes(2);
    currentRegistry.stopAll();
    requests[1].finish();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES * 2);
    expect(httpGet).toHaveBeenCalledTimes(2);
  });

  it("does not let an earlier scheduler generation rearm after stop and restart", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    const module = await loadRarity();
    await module.__testables.refresh();
    respond(JSON_URL, { payload: rarityJson(), hold: true });
    module.registerRarityScheduler();
    currentRegistry.startAll();
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(httpGet).toHaveBeenCalledTimes(2);
    currentRegistry.stopAll();
    module.registerRarityScheduler();
    currentRegistry.startAll();
    requests[1].finish();
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES);
    expect(httpGet).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

});

describe("rarity transport limits", () => {
  it("enforces an absolute deadline even while a response keeps sending bytes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, { payload: rarityJson(), hold: true });
    const module = await loadRarity();
    const pending = module.__testables.refresh();
    await flush();
    for (let second = 0; second < 9; second += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      requests[0].res.emit("data", " ");
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ ok: false });
    expect(requests[0].req.destroy).toHaveBeenCalled();
    expect(requests[0].res.destroy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(await module.__testables.refresh()).toMatchObject({ ok: false, reused: true });
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["non-success HTTP response", { statusCode: 503, payload: "Unavailable" }],
    ["oversized advertised response", { headers: { "content-length": String(3 * 1024 * 1024) }, payload: "" }],
    ["oversized streamed response", { payload: "x".repeat(2 * 1024 * 1024 + 1) }],
  ])("destroys a %s and settles once", async (_label, reply) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    respond(JSON_URL, reply);
    const module = await loadRarity();
    expect(await module.__testables.refresh()).toMatchObject({ ok: false });
    expect(requests[0].res.destroy).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const { metrics } = await import("../../shared/metrics.js");
    expect(metrics.incrementExternalFetch.mock.calls.filter(call => call[1] === "error")).toHaveLength(1);
  });
});

describe("rarityreload status", () => {
  it("reports the source timestamp after an actual successful reload", async () => {
    respond(JSON_URL, rarityJson());
    const module = await loadRarity();
    const handlers = commandHandlers(module);
    await module.__testables.refresh();
    advanceClock();
    const message = messageMock();
    await handlers.rarityreload({ message });
    const reply = message.reply.mock.calls[0][0];
    expect(reply).toContain("✅");
    expect(reply).toContain("12-08-2026 06:30");
  });

  it("reports cooldown rather than falsely claiming another fetch", async () => {
    respond(JSON_URL, rarityJson());
    const module = await loadRarity();
    const handlers = commandHandlers(module);
    await module.__testables.refresh();
    const message = messageMock();
    await handlers.rarityreload({ message });
    const reply = message.reply.mock.calls[0][0];
    expect(reply).not.toContain("refreshed ✅");
    expect(reply).toMatch(/cooldown|wait|again|checked/i);
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it("reports a failed reload and retains the cache timestamp", async () => {
    respond(JSON_URL, rarityJson());
    const module = await loadRarity();
    const handlers = commandHandlers(module);
    await module.__testables.refresh();
    advanceClock();
    respond(JSON_URL, new Error("Network unavailable"));
    const message = messageMock();
    await handlers.rarityreload({ message });
    const reply = message.reply.mock.calls[0][0];
    expect(reply).not.toContain("✅");
    expect(reply).toMatch(/fail|couldn|unable/i);
    expect(reply).toContain("12-08-2026 06:30");
  });

  it("reports a stale source instead of announcing a successful update", async () => {
    respond(JSON_URL, rarityJson(YESTERDAY, 83));
    const module = await loadRarity();
    const handlers = commandHandlers(module);
    await module.__testables.refresh();
    advanceClock();
    const message = messageMock();
    await handlers.rarityreload({ message });
    const reply = message.reply.mock.calls[0][0];
    expect(reply).not.toContain("✅");
    expect(reply).toMatch(/stale|older|previous|latest/i);
    expect(reply).toContain("12-07-2026 06:30");
  });
});
