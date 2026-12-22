import { describe, it, expect, vi } from "vitest";
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() } }));
import { __testables } from "../../rpg/leaderboard.js";
import { __testables as pokedexTestables } from "../../rpg/pokedex.js";

const {
  parseGauntlet,
  parseSafariZone,
  parseSpeedTower,
  parseRoulette,
  parseTrainingChallenge,
  parseTrainerRanks,
  parsePokemonRanks,
  standingsRows,
} = __testables;
const { parsePokemonQuery } = pokedexTestables;

describe("rpg leaderboard parsing", () => {
  it("extracts numeric ranks from the v9 Speed Tower daily table", () => {
    const html = `
      <h2 class="event-subhead">Today’s Fastest</h2>
      <table class="content-table" aria-label="Today's Speed Tower standings">
        <thead><tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Total Moves</th><th>Total Time</th></tr></thead>
        <tbody>
          <tr class="r0">
            <td>Today's #1</td>
            <td><a href="profile.php?id=3181487">the infinity stones</a></td><td>Team TPPC</td><td>45</td><td>00:40</td>
          </tr>
          <tr class="r1">
            <td>Today’s #2</td>
            <td><a href="profile.php?id=3489027">Fried Shrimp</a></td><td>Team TPPC</td><td>46</td><td>01:16</td>
          </tr>
        </tbody>
      </table>
    `;
    const rows = parseSpeedTower(html);
    expect(rows.map(row => row.rank)).toEqual(["1", "2"]);
    expect(rows[0].trainerId).toBe("3181487");
    expect(rows[0]).toMatchObject({ moves: "45", time: "00:40" });
    expect(rows[0]).not.toHaveProperty("floor");
  });

  it("parses Battle Gauntlet rows", () => {
    const html = `
      <table class="content-table">
        <tbody>
          <tr><th>Rank</th><th>Trainer Name</th><th>Faction</th><th>Wins</th></tr>
          <tr class="r0">
            <td class="Team TPPC">1</td>
            <td class="Team TPPC"><a href="profile.php?id=3181487">the infinity stones</a></td>
            <td class="Team TPPC">Team TPPC</td>
            <td class="Team TPPC">28</td>
          </tr>
        </tbody>
      </table>
    `;
    const rows = parseGauntlet(html);
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual({
      rank: "1",
      trainer: "the infinity stones",
      trainerId: "3181487",
      faction: "Team TPPC",
      wins: "28",
    });
  });

  it("parses v9 Safari Zone factions and points even without profile links", () => {
    const html = `
      <h2 class="event-subhead">Today's Standings</h2>
      <table class="content-table">
        <tbody>
          <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Points</th></tr>
          <tr><td>1</td><td>Space  Cowboy</td><td>Team Aqua</td><td>7,719,200</td></tr>
          <tr><td>2</td><td>LucaBrasi3</td><td>Team TPPC</td><td>7,534,184</td></tr>
        </tbody>
      </table>
    `;
    const rows = parseSafariZone(html);
    expect(rows.length).toBe(2);
    expect(rows[0]).toEqual({
      rank: "1",
      trainer: "Space Cowboy",
      trainerId: null,
      faction: "Team Aqua",
      points: "7,719,200",
    });
  });

  it("parses daily and weekly Roulette across a year boundary", () => {
    const html = `
      <h2 class="event-subhead">Standings for December 30, 2025</h2>
      <table class="content-table">
        <tbody>
          <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Wins</th></tr>
          <tr class="r0"><td class="Team TPPC">1</td><td class="Team TPPC"><a href="profile.php?id=3491889">blazinxd</td><td class="Team TPPC">Team TPPC</td><td class="Team TPPC">36</td></tr>
          <tr class="r1"><td class="Team Galactic">2</td><td class="Team Galactic"><a href="profile.php?id=3476908">zeyny</td><td class="Team Galactic">Team Galactic</td><td class="Team Galactic">34</td></tr>
        </tbody>
      </table>
      <h2 class="event-subhead">Standings for December 28, 2025 through January 03, 2026</h2>
      <table class="content-table">
        <tbody>
          <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Battle Date</th><th>Wins</th></tr>
          <tr class="r0"><td>1</td><td><a href="profile.php?id=1475582">Kuroyukihime</td><td>Team TPPC</td><td>December 29, 2025</td><td>96</td></tr>
        </tbody>
      </table>
    `;
    const daily = parseRoulette(html);
    const weekly = parseRoulette(html, "weekly");
    expect(daily.length).toBe(2);
    expect(daily[0].trainerId).toBe("3491889");
    expect(weekly.length).toBe(1);
    expect(weekly[0].battleDate).toBe("December 29, 2025");
  });

  it("parses training challenge rows", () => {
    const html = `
      <table class="ranks">
        <tbody>
          <tr><th>Rank</th><th>Trainer Name</th><th>Pok&eacute;mon</th><th>Level</th><th>Number</th></tr>
          <tr class="r1"><td>1</td><td><a href="profile.php?id=499999">xXMewtwoMaster1314Xx</a></td><td>Luxray</td><td>353</td><td><a href="battle.php?Battle=Trainer&Trainer=499999">499999</a></td></tr>
          <tr class="r0"><td>2</td><td><a href="profile.php?id=3398019">Anavel</a></td><td>Scyther</td><td>295</td><td><a href="battle.php?Battle=Trainer&Trainer=3398019">3398019</a></td></tr>
        </tbody>
      </table>
    `;
    const rows = parseTrainingChallenge(html);
    expect(rows.length).toBe(2);
    expect(rows[0].pokemon).toBe("Luxray");
    expect(rows[0].level).toBe("353");
  });

  it("renders top rows per challenge", () => {
    const lines = standingsRows("tc", [
      { rank: "1", trainer: "A", pokemon: "Luxray", level: "100", number: "123" },
    ]);
    expect(lines[0]).toMatchObject({ rank: "1", name: "A", valueText: "Lv 100", detail: "Luxray • ID 123" });
  });

  it("renders top rows for Battle Gauntlet", () => {
    const lines = standingsRows("gauntlet", [
      {
        rank: "1",
        trainer: "the infinity stones",
        trainerId: "3181487",
        faction: "Team TPPC",
        wins: "28",
      },
    ]);
    expect(lines[0]).toEqual({ rank: "1", name: "the infinity stones", valueText: "28 wins", detail: "(Team TPPC)" });
  });

  it("can still render a cached pre-v9 Safari row", () => {
    const lines = standingsRows("safarizone", [
      { rank: "1", trainer: "Space Cowboy", pokemon: "Sunkern", points: "7,719,200" },
    ]);
    expect(lines[0]).toEqual({ rank: "1", name: "Space Cowboy", valueText: "7,719,200 points", detail: "Sunkern" });
  });

  it("keeps every trainer tied in the first five places without showing sixth place", () => {
    const rows = [1, 2, 2, 3, 4, 5, 5, 5, 6].map((rank, i) => ({
      rank: String(rank), trainer: "Trainer" + i, faction: "Team TPPC", wins: String(30 - rank),
    }));
    expect(standingsRows("roulette_monthly", rows).map(row => row.rank))
      .toEqual(["1", "2", "2", "3", "4", "5", "5", "5"]);
  });

  it("renders top rows for roulette with wins and faction", () => {
    const lines = standingsRows("roulette", [
      { rank: "1", trainer: "blazinxd", faction: "Team TPPC", wins: "36" },
    ]);
    expect(lines[0]).toEqual({ rank: "1", name: "blazinxd", valueText: "36 wins", detail: "(Team TPPC)" });
  });

  it("renders top rows for roulette weekly with battle date", () => {
    const lines = standingsRows("roulette_weekly", [
      {
        rank: "1",
        trainer: "Anavel",
        faction: "Team Magma",
        wins: "64",
        battleDate: "January 12, 2026",
      },
    ]);
    expect(lines[0]).toEqual({ rank: "1", name: "Anavel", valueText: "64 wins", detail: "(Team Magma) • Jan 12, 2026" });
  });

  it("labels cached Speed Tower floor values as moves and retains the time", () => {
    const lines = standingsRows("speedtower", [
      {
        rank: "Today's #1",
        trainer: "the infinity stones",
        faction: "Team TPPC",
        floor: "45",
        time: "00:40",
      },
    ]);
    expect(lines[0]).toEqual({ rank: "Today's #1", name: "the infinity stones", valueText: "45 moves", detail: "(Team TPPC) • 00:40" });
  });

  it("parses trainer ranks", () => {
    const html = `
      <table class="ranks">
        <tbody>
          <tr><th>Rank</th><th>Trainer Name</th><th>Faction</th><th>Level</th><th>Number</th></tr>
          <tr class="r1 TeamGalactic"><td>1</td><td><a href="profile.php?id=3476575">GratzMatt Gym</a></td><td>Team Galactic</td><td>22,207</td><td><a href="battle.php?Battle=Trainer&Trainer=3476575">3476575</a></td></tr>
        </tbody>
      </table>
    `;
    const rows = parseTrainerRanks(html);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      rank: "1",
      trainer: "GratzMatt Gym",
      trainerId: "3476575",
      faction: "Team Galactic",
      level: "22,207",
      number: "3476575",
    });
  });

  it("renders top rows for trainer ranks", () => {
    const lines = standingsRows("trainers", [
      {
        rank: "1",
        trainer: "GratzMatt Gym",
        trainerId: "3476575",
        faction: "Team Galactic",
        level: "22,207",
        number: "3476575",
      },
    ], 10);
    expect(lines[0]).toEqual({ rank: "1", name: "GratzMatt Gym", valueText: "Lv 22,207", detail: "(Team Galactic) • ID 3476575" });
  });

  it("parses pokemon ranks", () => {
    const html = `
      <table class="ranks">
        <tbody>
          <tr><th>Rank</th><th>Trainer Name</th><th>Pok&eacute;mon</th><th>Level</th><th>Number</th></tr>
          <tr class="r1 Team TPPC"><td>889</td><td><a href="profile.php?id=85970">B O N E</a></td><td>GoldenCharmander</td><td>5,000</td><td><a href="battle.php?Battle=Trainer&Trainer=85970">85970</a></td></tr>
        </tbody>
      </table>
    `;
    const rows = parsePokemonRanks(html);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      rank: "889",
      trainer: "B O N E",
      trainerId: "85970",
      pokemon: "GoldenCharmander",
      level: "5,000",
      number: "85970",
    });
  });

  it("parses pokemon page count", () => {
    const html = `
      <div class="pagination">Page 1 of 7</div>
    `;
    expect(__testables.parsePokemonPageCount(html)).toBe(7);
  });

  it("parses pokemon queries with variants", () => {
    expect(parsePokemonQuery("g.heracross")).toEqual({ base: "heracross", variant: "golden" });
    expect(parsePokemonQuery("goldenheracross")).toEqual({ base: "heracross", variant: "golden" });
    expect(parsePokemonQuery("s heracross")).toEqual({ base: "heracross", variant: "shiny" });
    expect(parsePokemonQuery("dark heracross")).toEqual({ base: "heracross", variant: "dark" });
  });

});
