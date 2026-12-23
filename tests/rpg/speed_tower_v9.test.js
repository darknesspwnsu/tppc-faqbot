import { afterEach, expect, it, vi } from "vitest";
import { SPEED_PAGE } from "../../rpg/challenge_pages.js";
import { __testables, registerLeaderboard } from "../../rpg/leaderboard.js";
import { registerRpgInfo } from "../../rpg/rpginfo.js";

const storage = vi.hoisted(() => ({ getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn() }));
vi.mock("../../rpg/storage.js", () => storage);
vi.mock("../../contests/custom_leaderboard.js", () => ({ fetchCustomLeaderboardForGuild: async () => null }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn() } }));

// The two five-column tables have identical headers. A signed-in trainer's
// personal row can also have a full score, even when they hold a public record.
const headers = `<thead><tr><th>Standing</th><th>Trainer Name</th><th>Faction</th>
  <th>Total Moves</th><th>Total Time</th></tr></thead>`;
const html = `<section id="content" aria-label="Speed Tower">
  <h2 class="event-subhead">This Month's Tiers</h2>
  <div class="content-intro"><p>This month's fastest run so far: <strong>23 moves</strong>.</p></div>
  <table class="content-table" aria-label="This month's Speed Tower tiers">
    <thead><tr><th>Tier</th><th>Best Run of the Month</th></tr></thead>
    <tbody>
      <tr><td>Ninjask Tier</td><td>24 moves or fewer</td></tr>
      <tr><td>Charizard Tier</td><td>25 moves or fewer</td></tr>
      <tr><td>Shuckle Tier</td><td>27 moves or fewer</td></tr>
    </tbody>
  </table>
  <h2 class="event-subhead">Records</h2>
  <table class="content-table" aria-label="Speed Tower records">
    ${headers}
    <tbody>
      <tr><td>Fastest Ever</td><td><a href="/profile.php?id=3">Blue</a></td><td>Team Rocket</td><td>23</td><td>01:01</td></tr>
      <tr><td>December's Fastest</td><td><a href="/profile.php?id=1">Red 30</a></td><td>Team TPPC</td><td>23</td><td>00:36</td></tr>
      <tr><td>Red 30's Fastest This Month</td><td><a href="/profile.php?id=1">Red 30</a></td><td>Team TPPC</td><td>23</td><td>00:36</td></tr>
      <tr><td>Yesterday's Fastest</td><td><a href="/profile.php?id=3">Blue</a></td><td>Team Rocket</td><td>23</td><td>01:01</td></tr>
    </tbody>
  </table>
  <h2 class="event-subhead">Today's Fastest</h2>
  <table class="content-table" aria-label="Today's Speed Tower standings">
    ${headers}
    <tbody>
      <tr><td>Today's #1</td><td><a href="/profile.php?id=1">Red 30</a></td><td>Team TPPC</td><td>23</td><td>00:36</td></tr>
      <tr><td>Today's #2</td><td><a href="/profile.php?id=2">Gold</a></td><td>Team Galactic</td><td>25</td><td>00:37</td></tr>
      <tr><td>Today's #3</td><td><a href="/profile.php?id=3">Blue</a></td><td>Team Rocket</td><td>27</td><td>00:39</td></tr>
      <tr><td>Today's #4</td><td><a href="/profile.php?id=4">Green</a></td><td>Team Aqua</td><td>168</td><td>04:20</td></tr>
      <tr><td>Today's #5</td><td><a href="/profile.php?id=5">Silver</a></td><td>Team Galactic</td><td>229</td><td>04:32</td></tr>
    </tbody>
  </table>
</section>`;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("uses the Speed Tower table labels when notices separate headings from their tables", () => {
  const page = SPEED_PAGE.prepare(html.replaceAll("<table ", "<aside>Notice</aside><table "));
  expect(SPEED_PAGE.parsers.speedtower(page).rows.map(row => row.rank)).toEqual(["1", "2", "3", "4", "5"]);
  expect(SPEED_PAGE.parsers.speed_hof(page).rows.map(row => row.kind)).toEqual(["ever", "month", "yesterday"]);
  expect(SPEED_PAGE.parsers["rpginfo:speed_tiers"](page).tiers.map(row => row.tier))
    .toEqual(["Ninjask Tier", "Charizard Tier", "Shuckle Tier"]);
});

it.each([
  ["speedtower", "Today's Speed Tower standings", "Speed Tower records"],
  ["speed_hof", "Speed Tower records", "Today's Speed Tower standings"],
  ["rpginfo:speed_tiers", "This month's Speed Tower tiers", "Speed Tower records"],
])("rejects a conflicting table label even under the correct %s heading", (key, label, conflict) => {
  const page = SPEED_PAGE.prepare(html.replace(label, conflict));
  expect(() => SPEED_PAGE.parsers[key](page)).toThrow();
});

it("preserves all five standings when a run has a thousands separator", () => {
  const { rows } = SPEED_PAGE.parsers.speedtower(html.replace(">229<", ">1,229<"));
  expect(rows).toHaveLength(5);
  expect(__testables.standingsRows("speedtower", rows)[4]).toMatchObject({
    rank: "5", name: "Silver", valueText: "1,229 moves",
  });
});

it("rejects malformed move counts instead of silently changing the score", () => {
  expect(() => SPEED_PAGE.parsers.speedtower(html.replace(">229<", ">1,2<"))).toThrow();
});

it("keeps today's Speed Tower scores distinct from overlapping records and tier thresholds", async () => {
  vi.useFakeTimers().setSystemTime(new Date("2026-12-22T18:00:00Z"));
  vi.stubEnv("RPG_USERNAME", "trainer");
  vi.stubEnv("RPG_PASSWORD", "test");
  const fetch = vi.fn(async url => new URL(url).pathname === "/login.php"
    ? new Response(null, { status: 302, headers: { "Set-Cookie": "session=test; Path=/" } })
    : new Response(html));
  vi.stubGlobal("fetch", fetch);
  const commands = new Map();
  const register = (name, handler, help, { aliases }) => aliases.forEach(alias => commands.set(alias, handler));
  registerLeaderboard(register);
  registerRpgInfo(register);
  async function run(cmd, rest) {
    const message = { guildId: "guild", author: { id: "123456789012345678" }, reply: vi.fn() };
    await commands.get(cmd)({ message, rest });
    expect(message.reply).toHaveBeenCalledOnce();
    return message.reply.mock.calls[0][0].embeds[0];
  }

  const records = await run("!lb", "speed hof");
  expect(records.description).toMatch(/Fastest Ever.*Blue.*23 moves.*01:01/);
  expect(records.description).toMatch(/December's Fastest.*Red 30.*23 moves.*00:36/);
  expect(records.description).toMatch(/Yesterday's Fastest.*Blue.*23 moves.*01:01/);
  expect(storage.upsertLeaderboard).toHaveBeenCalledWith(expect.objectContaining({
    challenge: "speed_hof",
    payload: { rows: ["ever", "month", "yesterday"].map(kind => expect.objectContaining({ kind })) },
  }));

  const daily = await run("!lb", "speed");
  expect(daily.description).toMatch(/Red 30.*23 moves.*00:36\n.*Gold.*25 moves.*00:37\n.*Blue.*27 moves.*00:39/);
  expect(daily.description).toMatch(/Green.*168 moves.*04:20\n.*Silver.*229 moves.*04:32/);
  expect(daily.description).not.toMatch(/01:01|Fastest|Today's #/);
  expect((await run("!lb", "speedtower")).description).toBe(daily.description);
  const tiers = await run("!info", "speed tiers");
  expect(tiers.fields.map(({ name, value }) => [name, value])).toEqual([
    ["Ninjask Tier", "24 moves or fewer"],
    ["Charizard Tier", "25 moves or fewer"],
    ["Shuckle Tier", "27 moves or fewer"],
  ]);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/login.php", "/speed_tower.php"]);
});
