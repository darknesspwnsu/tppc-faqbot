import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRadioDrive, parseRadioDrive } from "../../rpg/radio_drive.js";

const storage = vi.hoisted(() => ({ getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn() }));
vi.mock("../../rpg/storage.js", () => storage);

function request(label, name, multiplier) {
  return `<div class="tower-request">
    <div class="tower-request-info"><span class="tower-request-label">${label}</span><strong>${name}</strong></div>
    <span class="tower-request-points">&times;${multiplier} points</span>
  </div>`;
}

const rule = "Pokémon that aren't requested today are accepted until you've earned 500 points; requested Pokémon and items are always accepted.";
const trainers = `<tr><td>1</td><td><a href="/profile.php?id=51">Blue &amp; Gold</a></td><td>Team Magma</td><td>4,816 points</td></tr>
  <tr><td>1</td><td><a href="/profile.php?id=52">Ace</a></td><td>Team TPPC</td><td>4,816 points</td></tr>`;

const page = `<table class="content-table" aria-label="Your Points"><tr><td>PRIVATE</td></tr></table>
  <section class="tower-section">
    <h2 class="page-section-heading">Donate a Pok&eacute;mon</h2>
    <div class="tower-requests">
      ${request("Special Request", "DarkSurskit", 5)}
      ${request("Special Request", "ShinyPalkia", 7)}
      ${request("Special Request", "DarkNidoranM", 5)}
      ${request("Baby Request", "Munchlax (any class)", 3)}
    </div>
    <form><select><option>PRIVATE</option></select></form>
    <p class="tower-limit">${rule}</p>
  </section>
  <section class="tower-section">
    <h2 class="page-section-heading">Donate an Item</h2>
    <div class="tower-requests">${request("Item of the Day", "Kings Rock", 3)}</div>
    <form><select><option>PRIVATE</option></select></form>
  </section>
  <section class="tower-section">
    <h2 class="page-section-heading">This Week</h2>
    <div class="mission-progress is-complete"><span style="width: 100%"></span><em>Antenna: 21,973 / 10,000 points (Full strength!)</em></div>
    <table class="content-table" aria-label="This Week's Team Race">
      <thead><tr><th>Standing</th><th>Team</th><th>Points</th></tr></thead>
      <tbody><tr><td>1</td><td>Team Magma</td><td>9,889</td></tr>
      <tr><td>2</td><td>Team TPPC</td><td>6,570</td></tr></tbody>
    </table>
    <table class="content-table" aria-label="Last Week">
      <thead><tr><th colspan="2">Last Week</th></tr></thead>
      <tbody><tr><td>Raffle winner</td><td>???</td></tr>
      <tr><td>Winning team</td><td>???</td></tr>
      <tr><td>Antenna</td><td>Fell short</td></tr></tbody>
    </table>
    <table class="content-table" aria-label="This Week's Standings">
      <thead><tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Points</th></tr></thead>
      <tbody>${trainers}</tbody>
    </table>
  </section>`;

describe("Radio Tower Drive", () => {
  it("reads only public requests, actual antenna points, standings with ties, and last week's published summary", () => {
    expect(parseRadioDrive(page)).toEqual({
      pokemon: [
        { label: "Special Request", name: "DarkSurskit", multiplier: 5 },
        { label: "Special Request", name: "ShinyPalkia", multiplier: 7 },
        { label: "Special Request", name: "DarkNidoranM", multiplier: 5 },
        { label: "Baby Request", name: "Munchlax (any class)", multiplier: 3 },
      ],
      items: [{ label: "Item of the Day", name: "Kings Rock", multiplier: 3 }],
      limit: rule,
      antenna: { points: 21973, goal: 10000, status: "Full strength!" },
      teams: [{ rank: "1", name: "Team Magma", points: 9889 }, { rank: "2", name: "Team TPPC", points: 6570 }],
      lastWeek: [
        { label: "Raffle winner", value: "???" }, { label: "Winning team", value: "???" },
        { label: "Antenna", value: "Fell short" },
      ],
      trainers: [
        { rank: "1", name: "Blue & Gold", trainerId: "51", faction: "Team Magma", points: 4816 },
        { rank: "1", name: "Ace", trainerId: "52", faction: "Team TPPC", points: 4816 },
      ],
    });
  });

  it("uses an explicit empty board and reads progress before the goal is reached", () => {
    const data = parseRadioDrive(page.replace(trainers, '<tr><td colspan="4">No donations yet.</td></tr>')
      .replace("21,973", "720").replace(" (Full strength!)", "").replace(" is-complete", "")
      .replace("???", '<a href="/profile.php?id=5">Winner</a>'));
    expect(data.trainers).toEqual([]);
    expect(data.antenna).toEqual({ points: 720, goal: 10000, status: "In progress" });
    expect(data.lastWeek[0]).toEqual({ label: "Raffle winner", value: "Winner" });
  });

  describe("shared page cache", () => {
    const client = { fetchPage: vi.fn() };
    const now = Date.parse("2026-12-22T06:00:00Z");
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(now);
      client.fetchPage.mockResolvedValue(page);
    });
    afterEach(() => vi.useRealTimers());

    it("uses one GET for the drive and never stores trainer-specific inventory, totals, or notices", async () => {
      client.fetchPage.mockResolvedValue(page.replace(rule, "PRIVATE progress today"));
      const result = await getRadioDrive(client);
      expect(result.data.limit).toBeNull();
      expect(result.updatedAt).toBe(now);
      expect(JSON.stringify(result.data)).not.toContain("PRIVATE");
      expect(storage.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({ challenge: "radio:drive", payload: result.data });
      storage.getLeaderboard.mockResolvedValue({ updatedAt: now, payload: result.data });
      vi.setSystemTime(now + 299_999);
      expect(await getRadioDrive(client)).toEqual(result);
      expect(client.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/radio_tower.php");
      expect(storage.getLeaderboard).toHaveBeenCalledWith({ challenge: "radio:drive" });
    });

    it.each([["five minutes old", -300_000], ["in the future", 1_000]])("refreshes when the cache is %s", async (_, age) => {
      storage.getLeaderboard.mockResolvedValue({ updatedAt: now + age, payload: parseRadioDrive(page) });
      expect((await getRadioDrive(client)).updatedAt).toBe(now);
      expect(client.fetchPage).toHaveBeenCalledOnce();
    });

    it("refreshes at TPPC midnight even for a recent cache entry", async () => {
      const midnight = Date.parse("2026-07-19T04:00:00Z");
      vi.setSystemTime(midnight);
      storage.getLeaderboard.mockResolvedValue({ updatedAt: midnight - 1000, payload: parseRadioDrive(page) });
      expect((await getRadioDrive(client)).updatedAt).toBe(midnight);
      expect(client.fetchPage).toHaveBeenCalledOnce();
    });

    it("refuses to use a page fetched across midnight", async () => {
      vi.setSystemTime(Date.parse("2026-12-22T04:59:59Z"));
      client.fetchPage.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(1000);
        return page;
      });
      await expect(getRadioDrive(client)).rejects.toThrow("TPPC day changed");
      expect(storage.upsertLeaderboard).not.toHaveBeenCalled();
    });

    it.each([
      ["login", "<form>Login</form>"],
      ["missing table", page.replace("This Week's Standings", "Your Points")],
      ["broken requests", page.replace("&times;5 points", "mystery")],
      ["invalid score", page.replace("4,816 points", "4,81 points")],
      ["unrecognized empty table", page.replace(trainers, '<tr><td colspan="4">Page error</td></tr>')],
      ["missing progress", page.replace("Antenna:", "???")],
    ])("does not cache %s as valid data", async (_, html) => {
      storage.getLeaderboard.mockResolvedValue({ updatedAt: now, payload: { items: [] } });
      client.fetchPage.mockResolvedValueOnce(html);
      await expect(getRadioDrive(client)).rejects.toThrow("Radio Tower");
      expect(storage.upsertLeaderboard).not.toHaveBeenCalled();
    });
  });
});
