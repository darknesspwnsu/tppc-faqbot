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

  it.each(["speed", "speedtower"])("labels daily moves and preserves the run time for !lb %s", async alias => {
    const body = await run(alias, speedDay);
    expect(body).toContain("TodayOnly — **39 moves** · (Team Rocket) • 00:55");
    expect(mocks.upsertLeaderboard.mock.calls[0][0].payload.rows[0]).toMatchObject({ moves: "39", time: "00:55" });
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
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/speed_tower.php");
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
  ])("reports a missing !lb %s table without caching another period", async (rest, html) => {
    expect(await run(rest, html)).toMatch(/unable|couldn.t|unavailable|try again|failed/i);
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });
});
