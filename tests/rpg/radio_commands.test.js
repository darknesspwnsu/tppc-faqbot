import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLeaderboard } from "../../rpg/leaderboard.js";
import { registerRpgInfo } from "../../rpg/rpginfo.js";

const mocks = vi.hoisted(() => ({
  getRadioDrive: vi.fn(), fetchPage: vi.fn(), getLeaderboardHistoryTop: vi.fn(),
}));
vi.mock("../../rpg/radio_drive.js", () => ({
  RADIO_DRIVE_URL: "https://www.tppcrpg.net/radio_tower.php", getRadioDrive: mocks.getRadioDrive,
}));
vi.mock("../../rpg/storage.js", () => ({
  getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn(), getLeaderboardHistoryTop: mocks.getLeaderboardHistoryTop,
}));
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchPage = mocks.fetchPage; } }));
vi.mock("../../contests/custom_leaderboard.js", () => ({ fetchCustomLeaderboardForGuild: async () => null }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), serializeError: String } }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn() } }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));

const drive = {
  pokemon: [
    { label: "Special Request", name: "DarkSurskit", multiplier: 5 },
    { label: "Special Request", name: "ShinyPalkia", multiplier: 7 },
    { label: "Special Request", name: "DarkNidoranM", multiplier: 5 },
    { label: "Baby Request", name: "Munchlax (any class)", multiplier: 3 },
  ],
  items: [{ label: "Item of the Day", name: "Kings Rock", multiplier: 3 }],
  limit: "Pokémon that aren't requested today are accepted until you've earned 500 points; requested Pokémon and items are always accepted.",
  antenna: { points: 21973, goal: 10000, status: "Full strength!" },
  teams: [
    ["Team Magma", 9889], ["Team TPPC", 6570], ["Team Rocket", 4085], ["Team Aqua", 1138], ["Team Galactic", 291],
  ].map(([name, points], i) => ({ rank: String(i + 1), name, points })),
  lastWeek: [
    { label: "Raffle winner", value: "???" },
    { label: "Winning team", value: "???" },
    { label: "Antenna", value: "Fell short" },
  ],
  trainers: [
    ["IAmDigimon", "Team Magma", 4816], ["Anavel", "Team Magma", 2417], ["notdemonboi", "Team TPPC", 1688],
    ["silverdragon3", "Team Rocket", 1410], ["Svoid", "Team Magma", 1098], ["gone in 30 seconds", "Team TPPC", 1040],
    ["SitTrading", "Team Rocket", 1035], ["atanasov3", "Team TPPC", 1010], ["Hemsly", "Team TPPC", 1000],
    ["BoxJunk", "Team Aqua", 873],
  ].map(([name, faction, points], i) => ({ rank: String(i + 1), trainerId: String(i + 101), name, faction, points })),
};

async function run(command) {
  const [alias, ...parts] = command.split(" ");
  const register = vi.fn();
  (alias === "!lb" ? registerLeaderboard : registerRpgInfo)(register);
  const [, handler] = register.mock.calls.find(([, , , opts]) => opts.aliases.includes(alias));
  const message = { guildId: "guild", reply: vi.fn() };
  await handler({ message, rest: parts.join(" ") });
  expect(message.reply).toHaveBeenCalledTimes(1);
  const [reply] = message.reply.mock.calls[0];
  if (typeof reply === "string") return reply;
  const [embed] = reply.embeds;
  return [embed.title, embed.description, ...(embed.fields || []).map(f => f.name + " " + f.value)]
    .filter(Boolean).join("\n");
}

describe("Radio Tower Drive commands", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
    mocks.getRadioDrive.mockResolvedValue({ data: drive, updatedAt: Date.now() });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["!lb radio", "!lb radio weekly", "!lb radiotower"])("shows this week's top five trainers for %s", async cmd => {
    const body = await run(cmd);
    expect(body).toMatch(/IAmDigimon.*4,816 points.*Team Magma/);
    expect(body).toContain("Svoid");
    expect(body).not.toMatch(/gone in 30 seconds|BoxJunk|9,889/);
    expect(mocks.getRadioDrive).toHaveBeenCalledOnce();
  });

  it("includes every trainer sharing fifth place", async () => {
    const trainers = drive.trainers.map((row, i) => i === 5 ? { ...row, rank: "5", points: 1098 } : row);
    mocks.getRadioDrive.mockResolvedValueOnce({ data: { ...drive, trainers }, updatedAt: Date.now() });
    const body = await run("!lb radio");
    expect(body).toMatch(/#5.*Svoid.*1,098 points/);
    expect(body).toMatch(/#5.*gone in 30 seconds.*1,098 points/);
    expect(body).not.toContain("SitTrading");
  });

  it("shows all ten published positions on request", async () => {
    const body = await run("!lb radio 10");
    const scores = body.split("\n").filter(line => line.includes("points") && line.includes("Team "));
    expect(scores).toHaveLength(10);
    drive.trainers.forEach(({ name }, i) => expect(scores[i]).toContain(name));
    expect(body).toMatch(/#10.*BoxJunk.*873 points.*Team Aqua/);
  });

  it.each(["factions", "teams"])("shows the team race alone for !lb radio %s", async topic => {
    const body = await run("!lb radio " + topic);
    for (const team of drive.teams) {
      expect(body).toContain(team.name);
      expect(body).toContain(team.points.toLocaleString("en-US") + " points");
    }
    expect(body).not.toMatch(/IAmDigimon|4,816/);
  });

  it.each(["!lb radio lastweek", "!info radio lastweek"])("keeps last week's unknown results pending for %s", async cmd => {
    const body = await run(cmd);
    expect(body).toMatch(/Raffle winner.*Pending/i);
    expect(body).toMatch(/Winning team.*Pending/i);
    expect(body).toMatch(/Antenna.*Fell short/i);
    expect(body).not.toMatch(/\?\?\?|Full strength|Team Magma/);
  });

  it("includes the four Pokémon and the item with their published point multipliers", async () => {
    const body = await run("!info radio requests");
    expect(body).toMatch(/Special Request/i);
    expect(body).toMatch(/Baby Request/i);
    expect(body).toMatch(/Item of the Day/i);
    expect(body).toContain("500 points");
    for (const request of [...drive.pokemon, ...drive.items]) {
      const line = body.split("\n").find(text => text.includes(request.name));
      expect(line).toContain("×" + request.multiplier);
    }
  });

  it("lets donors look up Pokémon and items separately", async () => {
    const pokemon = await run("!info radio pokemon");
    expect(pokemon).toContain("ShinyPalkia");
    expect(pokemon).not.toContain("Kings Rock");
    const item = await run("!info radio item");
    expect(item).toContain("Kings Rock");
    expect(item).not.toContain("ShinyPalkia");
  });

  it("preserves the full antenna total even when over the goal", async () => {
    const body = await run("!info radio antenna");
    expect(body).toContain("21,973");
    expect(body).toContain("10,000");
    expect(body).toMatch(/Full strength/i);
    expect(body).not.toContain("Fell short");
  });

  it("keeps !info radio on Winner’s Circle", async () => {
    mocks.fetchPage.mockResolvedValueOnce(`<article class="choice-card">
      <div class="choice-card-head">Radio Tower Drive</div>
      <div class="choice-card-info"><p><strong>Weekly Winner</strong><br>No winner yet</p></div>
    </article>`);
    expect(await run("!info radio")).toContain("No winner yet");
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/winners_circle.php");
    expect(mocks.getRadioDrive).not.toHaveBeenCalled();
  });

  it.each(["!lb radio history", "!lb radio 0", "!lb radio 11", "!lb radio monthly",
    "!info radio req", "!info radio item extra"])("rejects %s without a lookup", async cmd => {
    expect(await run(cmd)).toMatch(/usage|not tracked|1.?10|invalid/i);
    expect(mocks.getRadioDrive).not.toHaveBeenCalled();
    expect(mocks.fetchPage).not.toHaveBeenCalled();
    expect(mocks.getLeaderboardHistoryTop).not.toHaveBeenCalled();
  });

  it.each(["!lb radio", "!info radio requests"])("reports a failed drive lookup for %s", async cmd => {
    mocks.getRadioDrive.mockRejectedValueOnce(new Error("Login page"));
    expect(await run(cmd)).toMatch(/unable|unavailable|couldn.t|try again/i);
    expect(mocks.fetchPage).not.toHaveBeenCalled();
  });
});
