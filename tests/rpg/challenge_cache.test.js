import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLeaderboard } from "../../rpg/leaderboard.js";
import { registerRpgInfo } from "../../rpg/rpginfo.js";
import { getSpeedTiers, SAFARI_PAGE, SPEED_PAGE } from "../../rpg/challenge_pages.js";
import { loadChallengeView } from "../../rpg/challenge_cache.js";
import { getWinnersCircle } from "../../rpg/winners_circle.js";

const storage = vi.hoisted(() => ({ getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn() }));
const custom = vi.hoisted(() => vi.fn());
vi.mock("../../rpg/storage.js", () => storage);
vi.mock("../../contests/custom_leaderboard.js", () => ({ fetchCustomLeaderboardForGuild: custom }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn() } }));

const table = (heading, columns, values) => `<h2>${heading}</h2>
  <table class="content-table"><tr>${columns.map(name => "<th>" + name + "</th>").join("")}</tr>
  <tr>${values.map(value => "<td>" + value + "</td>").join("")}</tr></table>`;
const headers = ["Standing", "Trainer Name", "Faction"];
const runs = [...headers, "Total Moves", "Total Time"];
const speed = table("Today's Fastest", runs, ["Today's #1", "Red", "Team Rocket", "38", "00:58"])
  + table("Records", runs, ["Fastest Ever", "Blue", "Team Aqua", "24", "00:32"]);
const tiers = `<h2>This Month's Tiers</h2><table><tr><th>Tier</th><th>Best Run of the Month</th></tr>
  <tr><td>Ninjask Tier</td><td>26 moves or fewer</td></tr>
  <tr><td>Charizard Tier</td><td>27 moves or fewer</td></tr>
  <tr><td>Shuckle Tier</td><td>30 moves or fewer</td></tr></table>`;
const safari = table("Today's Standings", [...headers, "Points"], ["1", "Oak", "Team Magma", "34,000"])
  + table("This Week's Standings", [...headers, "Points"], ["1", "Ivy", "Team Aqua", "100,720"]);
const winners = ["Speed Tower", "Safari Zone Catching Contest"].map(title =>
  `<article class="choice-card"><div class="choice-card-head">${title}</div>
   <div class="choice-card-info"><p><strong>Daily Winner</strong><br>Gold</p></div></article>`).join("");

const read = (client, page, key) => loadChallengeView(client, page, key, data => Array.isArray(data?.rows));

describe("shared v9 challenge lookups", () => {
  beforeEach(() => {
    vi.useFakeTimers().setSystemTime(new Date("2026-12-22T18:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("serves typed !lb commands and !info tabs with one login and one GET per page", async () => {
    vi.stubEnv("RPG_USERNAME", "trainer");
    vi.stubEnv("RPG_PASSWORD", "password");
    const pages = new Map([
      ["/speed_tower.php", speed + tiers], ["/safari_zone.php", safari], ["/winners_circle.php", winners],
    ]);
    const fetch = vi.fn(async (url, options) => {
      const path = new URL(url).pathname;
      if (path === "/login.php") {
        return new Response(null, { status: 302, headers: { "Set-Cookie": "session=active; Path=/" } });
      }
      expect(options.headers.Cookie).toBe("session=active");
      return new Response(pages.get(path));
    });
    vi.stubGlobal("fetch", fetch);
    const commands = new Map();
    const register = (name, handler, help, { aliases }) => aliases.forEach(alias => commands.set(alias, handler));
    registerLeaderboard(register);
    registerRpgInfo(register);
    const run = async (cmd, rest) => {
      const message = { guildId: "guild", author: { id: "123456789012345678" }, reply: vi.fn() };
      await commands.get(cmd)({ message, rest });
      return message.reply.mock.calls[0][0].embeds[0];
    };
    expect((await run("!lb", "speed")).description).toContain("Red");
    expect((await run("!info", "speed tiers")).fields).toHaveLength(3);
    expect((await run("!info", "speed")).fields[0].value).toBe("Gold");
    expect((await run("!lb", "speed hof")).description).toContain("Blue");
    expect((await run("!lb", "safari")).description).toContain("Oak");
    expect((await run("!lb", "sz weekly")).description).toContain("Ivy");
    expect((await run("!info", "safari")).fields[0].value).toBe("Gold");
    expect(custom).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/login.php", "/speed_tower.php", "/winners_circle.php", "/safari_zone.php",
    ]);
    expect(storage.getLeaderboard).toHaveBeenCalledTimes(3);
  });

  it("shares concurrent downloads, including across info and leaderboard commands", async () => {
    const client = { fetchPage: vi.fn().mockResolvedValue(speed + tiers) };
    const [a, b] = await Promise.all([getSpeedTiers(client), read(client, SPEED_PAGE, "speedtower")]);
    expect(a[0].tier).toBe("Ninjask Tier");
    expect(b.payload.rows[0].trainer).toBe("Red");
    expect(client.fetchPage).toHaveBeenCalledOnce();
    expect(storage.upsertLeaderboard).toHaveBeenCalledOnce();
  });

  it("evicts failures and retries missing sections without spoiling the working tabs", async () => {
    const client = { fetchPage: vi.fn().mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(speed).mockResolvedValueOnce(tiers) };
    await expect(getSpeedTiers(client)).rejects.toThrow("Offline");
    const standings = await read(client, SPEED_PAGE, "speedtower");
    expect(await getSpeedTiers(client)).toHaveLength(3);
    expect(await read(client, SPEED_PAGE, "speedtower")).toBe(standings);
    expect(client.fetchPage).toHaveBeenCalledTimes(3);
  });

  it("expires sibling tabs at the time of the original fetch, even if storage fails", async () => {
    storage.getLeaderboard.mockRejectedValue(new Error("Read failed"));
    storage.upsertLeaderboard.mockRejectedValue(new Error("Write failed"));
    const client = { fetchPage: vi.fn().mockResolvedValueOnce(safari).mockResolvedValueOnce(safari.replace("Ivy", "Ash")) };
    await read(client, SAFARI_PAGE, "safarizone");
    vi.advanceTimersByTime(299_999);
    const weekly = () => read(client, SAFARI_PAGE, "safarizone_weekly").then(data => data.payload.rows[0].trainer);
    expect(await weekly()).toBe("Ivy");
    vi.advanceTimersByTime(1);
    expect(await weekly()).toBe("Ash");
    expect(client.fetchPage).toHaveBeenCalledTimes(2);
  });

  it("does not share pending requests across TPPC midnight", async () => {
    vi.setSystemTime(new Date("2026-12-23T04:59:59Z"));
    let finish;
    const client = { fetchPage: vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(winners.replaceAll("Gold", "Green")) };
    const yesterday = getWinnersCircle(client, "speed");
    await vi.advanceTimersByTimeAsync(1_000);
    const today = getWinnersCircle(client, "speed");
    await vi.advanceTimersByTimeAsync(0);
    finish(winners);
    expect((await yesterday)[0].result).toBe("Gold");
    expect((await today)[0].result).toBe("Green");
    expect((await getWinnersCircle(client, "safari"))[0].result).toBe("Green");
    expect(client.fetchPage).toHaveBeenCalledTimes(2);
    expect(storage.upsertLeaderboard).toHaveBeenCalledOnce();
  });
});
