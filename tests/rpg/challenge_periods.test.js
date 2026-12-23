import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLeaderboard } from "../../rpg/leaderboard.js";

const mocks = vi.hoisted(() => ({ fetchPage: vi.fn(), getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn() }));
vi.mock("../../rpg/storage.js", () => mocks);
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchPage = mocks.fetchPage; } }));
vi.mock("../../contests/custom_leaderboard.js", () => ({ fetchCustomLeaderboardForGuild: async () => null }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), serializeError: String } }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn() } }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));
vi.mock("../../rpg/pokedex.js", () => ({}));

function table(heading, scoreHeaders, rows) {
  const columns = ["Standing", "Trainer Name", "Faction", ...scoreHeaders];
  return `<h2 class="event-subhead">${heading}</h2><table class="content-table">
    <thead><tr>${columns.map(label => `<th>${label}</th>`).join("")}</tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function row(name, faction, scores, rank = "1") {
  return `<tr><td>${rank}</td><td><a href="/profile.php?id=101">${name}</a></td><td>Team ${faction}</td>
    ${scores.map(score => `<td>${score}</td>`).join("")}</tr>`;
}

const safariDay = table("Today's Standings", ["Points"], row("Ivy", "Aqua", ["12,345"]));
const safariWeek = table("This Week's Standings", ["Points"], row("Oak", "Rocket", ["68,220"]));
const rouletteDay = table("Standings for December 22, 2026", ["Wins"], row("Red", "TPPC", ["17"]));
const rouletteWeek = table("Standings for December 20, 2026 through December 26, 2026",
  ["Battle Date", "Wins"], row("Blue", "Aqua", ["December 21, 2026", "50"]));
const rouletteMonth = table("Standings for December 2026",
  ["Battle Date", "Wins"], row("Gold", "Magma", ["December 8, 2026", "81"]));
const speedHeaders = ["Total Moves", "Total Time"];
const speedDay = table("Today's Fastest", speedHeaders, row("TodayOnly", "Rocket", ["39", "00:55"], "Today's #1"));
const speedRecords = table("Records", speedHeaders, row("Storm Training", "Galactic", ["25", "00:41"], "Yesterday's Fastest"));
const emptySpeedDay = table("Today's Fastest", speedHeaders,
  `<tr><td colspan="5">Set today's fastest time and get a special prize!</td></tr>`);

async function run(rest, html) {
  mocks.fetchPage.mockResolvedValue(html);
  const register = vi.fn();
  registerLeaderboard(register);
  const [, handler] = register.mock.calls.find(([name]) => name === "!leaderboard");
  const message = { guildId: "guild", reply: vi.fn() };
  await handler({ message, rest });
  expect(message.reply).toHaveBeenCalledTimes(1);
  const [reply] = message.reply.mock.calls[0];
  return typeof reply === "string" ? reply : reply.embeds?.[0]?.description ?? reply.content;
}

describe("v9 challenge standings", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
    const cache = new Map();
    mocks.getLeaderboard.mockImplementation(async ({ challenge }) => cache.get(challenge));
    mocks.upsertLeaderboard.mockImplementation(async entry => {
      cache.set(entry.challenge, { ...entry, updatedAt: Date.now() });
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["safari", "sz", "safarizone"])("separates daily and weekly !lb %s results", async alias => {
    const html = safariWeek + safariDay;
    const daily = await run(alias, html);
    expect(daily).toMatch(/Ivy.*12,345 points.*Team Aqua/);
    expect(daily).not.toContain("Oak");
    const weekly = await run(`${alias} WeEkLy`, html);
    expect(weekly).toMatch(/Oak.*68,220 points.*Team Rocket/);
    expect(weekly).not.toContain("Ivy");
    for (const [url] of mocks.fetchPage.mock.calls) expect(url).toBe("https://www.tppcrpg.net/safari_zone.php");
  });

  it("keeps an explicitly empty Safari day separate from a populated week", async () => {
    const emptyDay = table("Today's Standings", ["Points"],
      '<tr><td colspan="4">No Pok&eacute;mon have been submitted to the Catching Contest today.</td></tr>');
    const body = await run("sz", emptyDay + safariWeek);
    expect(body).toMatch(/\bno\b|empty|nothing/i);
    expect(body).not.toMatch(/Oak|68,220|unable|failed/i);
  });

  it.each(["br", "roulette", "BattleRoulette"])("selects !lb %s periods by heading and preserves battle dates", async alias => {
    const html = rouletteMonth + rouletteDay + rouletteWeek;
    const daily = await run(alias, html);
    expect(daily).toMatch(/Red.*17 wins.*Team TPPC/);
    expect(daily).not.toMatch(/Blue|Gold/);
    const weekly = await run(`${alias} WEEKLY`, html);
    expect(weekly).toMatch(/Blue.*50 wins.*Team Aqua.*Dec(?:ember)? 21, 2026/);
    expect(weekly).not.toMatch(/Red|Gold/);
    const monthly = await run(`${alias} Monthly`, html);
    expect(monthly).toMatch(/Gold.*81 wins.*Team Magma.*Dec(?:ember)? 8, 2026/);
    expect(monthly).not.toMatch(/Red|Blue/);
    for (const [url] of mocks.fetchPage.mock.calls) expect(url).toBe("https://www.tppcrpg.net/roulette.php");
  });

  it.each([
    ["the previous TPPC day", "2026-12-22T04:54:29Z"],
    ["a timestamp shifted eight hours ahead", "2026-12-22T12:54:29Z"],
  ])("replaces the empty !lb br cache from %s with the current Roulette standings", async (_, timestamp) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-22T08:07:00Z"));
    mocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "roulette", updatedAt: Date.parse(timestamp), payload: { rows: [] },
    });
    const daily = table("Standings for December 22, 2026", ["Wins"], [
      row("Endless Waltz", "Magma", ["55"]),
      row("Suou", "TPPC", ["26"], "2"),
      row("Two Door Cinema Club", "Rocket", ["21"], "3"),
    ].join(""));
    const body = await run("br", daily + rouletteWeek + rouletteMonth);
    expect(body).toContain("🥇 Endless Waltz — **55 wins** · (Team Magma)");
    expect(body).toContain("🥈 Suou — **26 wins** · (Team TPPC)");
    expect(body).toContain("🥉 Two Door Cinema Club — **21 wins** · (Team Rocket)");
    expect(body).not.toMatch(/Blue|Gold|Dec 2/);
    expect(await run("roulette daily")).toBe(body);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/roulette.php");
    expect(mocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: "roulette", payload: { rows: expect.any(Array) },
    });
  });

  it.each([
    ["weekly", "Standings for December 20, 2026 through December 26, 2026"],
    ["monthly", "Standings for December 2026"],
  ])("shows all six trainers in the top five !lb br %s ranks, including tied third place", async (period, heading) => {
    const dated = table(heading, ["Battle Date", "Wins"], [
      row("Endless Waltz", "Magma", ["December 22, 2026", "55"]),
      row("kobk", "Aqua", ["December 21, 2026", "50"], "2"),
      row("Put It All On Red", "TPPC", ["December 20, 2026", "37"], "3"),
      row("donaldbain", "TPPC", ["December 20, 2026", "37"], "3"),
      row("Braixen", "TPPC", ["December 20, 2026", "33"], "4"),
      row("Hypocharge", "Rocket", ["December 20, 2026", "28"], "5"),
    ].join(""));
    const body = await run(`br ${period}`, rouletteDay + dated);
    expect(body).toContain("Top 5");
    expect(body.match(/\*\*\d+ wins\*\*/g)).toHaveLength(6);
    expect(body).toContain("🥉 Put It All On Red — **37 wins** · (Team TPPC) • Dec 20, 2026");
    expect(body).toContain("🥉 donaldbain — **37 wins** · (Team TPPC) • Dec 20, 2026");
    expect(body).toContain("**#5** Hypocharge — **28 wins** · (Team Rocket) • Dec 20, 2026");
    expect(mocks.upsertLeaderboard.mock.calls[0][0].challenge).toBe(`roulette_${period}`);
  });

  it.each(["speed", "speedtower"])("labels daily moves and preserves the run time for !lb %s", async alias => {
    const body = await run(alias, speedRecords + speedDay);
    expect(body).toContain("TodayOnly — **39 moves** · (Team Rocket) • 00:55");
    expect(body).not.toMatch(/Storm Training|Today's #1/);
    expect(mocks.upsertLeaderboard.mock.calls[0][0].payload.rows[0]).toMatchObject({ rank: "1", moves: "39", time: "00:55" });
  });

  it.each(["2026-12-22T05:00:00Z", "2026-07-22T04:00:00Z"])(
    "expires a one-minute-old Speed Tower result at TPPC midnight (%s) and caches the empty day for five minutes",
    async timestamp => {
      const midnight = Date.parse(timestamp);
      const clock = vi.spyOn(Date, "now").mockReturnValue(midnight - 60_000);
      const priorDay = table("Today's Fastest", speedHeaders, row("Storm Training", "Galactic", ["25", "00:41"], "Today's #1"));
      expect(await run("speed", priorDay)).toContain("Storm Training");

      clock.mockReturnValue(midnight);
      const empty = await run("speedtower", speedRecords + emptySpeedDay);
      expect(empty).toContain("No Speed Tower runs have been posted today.");
      expect(mocks.upsertLeaderboard).toHaveBeenLastCalledWith({ challenge: "speedtower", payload: { rows: [] } });

      clock.mockReturnValue(midnight + 5 * 60_000 - 1);
      expect(await run("speed", speedDay)).toBe(empty);
      expect(mocks.fetchPage).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(midnight + 5 * 60_000);
      expect(await run("speed", speedDay)).toContain("TodayOnly");
      expect(mocks.fetchPage).toHaveBeenCalledTimes(3);
    }
  );

  it("rejects a Speed Tower cache timestamp that appears to be in the future", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-22T07:58:00Z"));
    mocks.getLeaderboard.mockResolvedValueOnce({
      updatedAt: Date.parse("2026-12-22T12:54:29Z"),
      payload: { rows: [{ rank: "Today's #1", trainer: "Storm Training", moves: "25", time: "00:41" }] },
    });
    expect(await run("speed", speedDay)).toContain("TodayOnly");
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/speed_tower.php", { retryGatewayErrors: true });
  });

  it("does not serve or cache a Speed Tower response spanning TPPC midnight", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-22T04:59:59Z"));
    mocks.fetchPage.mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.parse("2026-12-22T05:00:01Z"));
      return speedDay;
    });
    expect(await run("speed")).toContain("Unable to load Speed Tower");
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it.each([
    [new DOMException("private context", "TimeoutError"), "timed out"],
    [Object.assign(new Error("private context"), { status: 503 }), "HTTP 503"],
    [null, "readable daily standings"],
  ])("explains a failed Speed Tower refresh without exposing or caching the response (%s)", async (error, reason) => {
    if (error) mocks.fetchPage.mockRejectedValueOnce(error);
    const reply = await run("speed", "<html>private context</html>");
    expect(reply).toContain(reason);
    expect(reply).not.toContain("private context");
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
    expect(await run("speed", speedDay)).toContain("TodayOnly");
  });

  it("uses the singular for a one-move run", async () => {
    const html = table("Today's Fastest", speedHeaders, row("Ace", "Aqua", ["1", "00:01"], "Today's #1"));
    expect(await run("speed", html)).toContain("Ace — **1 move** · (Team Aqua) • 00:01");
  });

  it("shows only public Speed Tower records from the Records table", async () => {
    const records = table("Records", speedHeaders, [
      row("Alpha", "Galactic", ["25", "00:41"], "Fastest Ever"),
      row("Beta", "Aqua", ["26", "00:42"], "December's Fastest"),
      `<tr><td>PrivateUser's Fastest This Month</td><td colspan="4">PrivateScore</td></tr>`,
      row("Gamma", "TPPC", ["27", "00:43"], "Yesterday's Fastest"),
    ].join(""));
    const body = await run("speed HoF", speedDay + records);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/speed_tower.php", { retryGatewayErrors: true });
    expect(body).toMatch(/Ever.*Alpha.*25 moves.*00:41/);
    expect(body).toMatch(/December.*Beta.*26 moves.*00:42/);
    expect(body).toMatch(/Yesterday.*Gamma.*27 moves.*00:43/);
    expect(body).not.toMatch(/week|Private|TodayOnly/i);
  });

  it.each(["safari monthly", "br yearly", "br weekly monthly"])("rejects !lb %s before fetching", async rest => {
    expect(await run(rest)).toMatch(/usage|invalid|choose/i);
    expect(mocks.fetchPage).not.toHaveBeenCalled();
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it.each([
    ["sz weekly", safariDay], ["safari", safariWeek], ["br weekly", rouletteMonth + rouletteDay],
    ["br monthly", rouletteWeek], ["speed hof", speedDay],
    ["speed", speedRecords], ["speed", "<form>Login</form>"],
    ["speed", table("Today's Fastest", speedHeaders, '<tr><td colspan="5">Unknown result</td></tr>')],
  ])("reports a missing or unreadable !lb %s table without caching another period", async (rest, html) => {
    expect(await run(rest, html)).toMatch(/unable|couldn.t|unavailable|try again|failed/i);
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });
});
