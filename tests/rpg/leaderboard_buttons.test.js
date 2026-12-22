import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLeaderboard } from "../../rpg/leaderboard.js";
import { buildLeaderboardReply } from "../../shared/leaderboard_embed.js";

const mocks = vi.hoisted(() => ({
  fetchPage: vi.fn(), getLeaderboard: vi.fn(), isAdminOrPrivileged: vi.fn(),
  fetchCustomLeaderboardForGuild: vi.fn(), findPokedexEntry: vi.fn(),
}));
vi.mock("../../rpg/storage.js", () => ({
  getLeaderboard: mocks.getLeaderboard, getLeaderboardHistoryTop: async () => [],
}));
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchPage = mocks.fetchPage; } }));
vi.mock("../../rpg/pokedex.js", () => ({
  parsePokemonQuery: base => ({ base, variant: "" }), findPokedexEntry: mocks.findPokedexEntry,
}));
vi.mock("../../rpg/radio_drive.js", () => ({
  RADIO_DRIVE_URL: "https://www.tppcrpg.net/radio_tower.php",
  getRadioDrive: async () => ({
    updatedAt: Date.now(),
    data: {
      antenna: { points: 100, goal: 200, status: "In progress" },
      trainers: [{ rank: "1", name: "Ace", faction: "Team TPPC", points: 100 }],
      teams: [{ rank: "1", name: "Team TPPC", points: 100 }],
      lastWeek: [{ label: "Winning team", value: "Team Aqua" }],
    },
  }),
}));
vi.mock("../../contests/custom_leaderboard.js", () => ({
  fetchCustomLeaderboardForGuild: mocks.fetchCustomLeaderboardForGuild,
  fetchCustomLeaderboardEntries: async () => [{ name: "Ace", score: 4 }],
  fetchCustomLeaderboardEntry: async () => ({ name: "Ace", score: 4 }),
}));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: mocks.isAdminOrPrivileged }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), serializeError: String } }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn() } }));

const author = { id: "123456789012345678" };
async function run(rest, cmd = "!lb") {
  const register = vi.fn();
  registerLeaderboard(register);
  const [, handler] = register.mock.calls.find(([name, , , opts]) => name === cmd || opts.aliases.includes(cmd));
  const message = { guildId: "guild", author, content: `${cmd} ${rest}`, reply: vi.fn() };
  await handler({ message, rest, cmd });
  expect(message.reply).toHaveBeenCalledOnce();
  return message.reply.mock.calls[0][0];
}

function buttonLabels(reply) {
  expect(reply.embeds).toHaveLength(1);
  expect(reply.components?.length).toBeGreaterThan(0);
  expect(reply.components.length).toBeLessThanOrEqual(5);
  const buttons = reply.components.flatMap(row => {
    expect(row.type).toBe(1);
    expect(row.components.length).toBeGreaterThan(0);
    expect(row.components.length).toBeLessThanOrEqual(5);
    return row.components;
  });
  for (const button of buttons) {
    expect(button).toMatchObject({ type: 2, custom_id: expect.stringMatching(/^lb_nav:.+/) });
    expect(button.custom_id.length).toBeLessThanOrEqual(100);
    expect(Boolean(button.disabled)).toBe(button.style === 1);
  }
  expect(new Set(buttons.map(b => b.custom_id)).size).toBe(buttons.length);
  expect(buttons.some(b => /history/i.test(b.label))).toBe(false);
  return buttons.map(b => b.label);
}

describe("top-level leaderboard buttons", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "user");
    vi.stubEnv("RPG_PASSWORD", "pass");
    vi.useFakeTimers().setSystemTime(new Date("2026-12-19T15:00:00Z")); // Saturday in TPPC time
    const row = { rank: "1", trainer: "Ace", pokemon: "Pikachu", wins: "5", points: "8", level: "10", moves: "4" };
    mocks.getLeaderboard.mockResolvedValue({ updatedAt: Date.now(), payload: { rows: [row], pageCount: 1 } });
    mocks.fetchPage.mockResolvedValue('<table class="ranks"><tr><td>1</td><td>Ace</td><td>6</td></tr></table>');
    mocks.fetchCustomLeaderboardForGuild.mockResolvedValue(null);
    mocks.isAdminOrPrivileged.mockReturnValue(false);
    mocks.findPokedexEntry.mockResolvedValue({ entry: { name: "Pikachu", key: "025-0" } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const cases = [
    ["gauntlet", ["Standings", "Winner’s Circle"]],
    ["tc training trainingchallenge", ["Standings", "Restrictions", "Check Eligibility"]],
    ["safari sz safarizone", ["Daily", "Weekly", "Winner’s Circle"]],
    ["speed speedtower", ["Standings", "Hall of Fame", "Tiers", "Winner’s Circle"]],
    ["BR roulette battleroulette", ["Daily", "Weekly", "Monthly", "Winner’s Circle"]],
    ["radio radiotower", ["Trainers", "Winner’s Circle", "Top 10", "Factions", "Last Week", "Requests", "Antenna", "Pokémon", "Item"]],
  ].flatMap(([names, labels]) => names.split(" ").map(name => [name, labels]));

  it.each(cases)("offers the available views on !lb %s", async (name, expected) => {
    expect(buttonLabels(await run(name)).sort()).toEqual([...expected].sort());
  });

  it.each(["!leaderboard", "!leader", "!ld"])("keeps shortcuts on empty %s standings", async cmd => {
    mocks.getLeaderboard.mockResolvedValueOnce({ updatedAt: Date.now(), payload: { rows: [] } });
    const reply = await run("speed", cmd);
    expect(reply.embeds[0].description).toContain("No Speed Tower runs");
    expect(buttonLabels(reply)).toEqual(["Standings", "Hall of Fame", "Tiers", "Winner’s Circle"]);
  });

  it("does not add shortcuts to unrelated embeds", () => {
    const reply = buildLeaderboardReply({ title: "Trivia", leaderboardType: "trivia", rows: [] });
    expect(reply.components ?? []).toHaveLength(0);
  });

  it.each([false, true])("uses typed lookups for custom boards with admin = %s", async isAdmin => {
    mocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 42, name: "radio", metric: "Coins" });
    mocks.isAdminOrPrivileged.mockReturnValue(isAdmin);
    const reply = await run('"radio"');
    expect(reply.embeds).toHaveLength(1);
    expect(reply).not.toHaveProperty("components");
  });

  it.each([
    ["safari daily", "Daily"], ["safari weekly", "Weekly"], ["speed hof", "Hall of Fame"],
    ["br daily", "Daily"], ["br weekly", "Weekly"], ["br monthly", "Monthly"],
    ["radio weekly", "Trainers"], ["radio 8", "Trainers"], ["radio 10", "Top 10"],
    ["radio factions", "Factions"], ["radio lastweek", "Last Week"],
  ])("uses the same tabs for !lb %s and highlights the selected view", async (rest, active) => {
    const reply = await run(rest);
    expect(buttonLabels(reply)).toEqual(buttonLabels(await run(rest.split(" ")[0])));
    const selected = reply.components.flatMap(row => row.components).filter(button => button.disabled);
    expect(selected.map(button => button.label)).toEqual([active]);
  });

  it.each([
    "trainers", "factionpoints", "faction", "swarm", "pokemon", "Pokémon", "poke",
    "gauntlet history", "tc history", "br weekly history", "trainers 5",
    "faction 2", "factionpoints 1", "pokemon 5", "poke Pikachu", "swarm 1",
    '"Our Board" Ace', '"Our Board" --all',
  ])("leaves !lb %s without navigation", async rest => {
    if (rest.startsWith('"')) {
      mocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 42, name: "Our Board", metric: "Coins" });
      mocks.isAdminOrPrivileged.mockReturnValue(true);
    }
    const reply = await run(rest);
    expect(reply.embeds).toHaveLength(1);
    expect(reply.components ?? []).toHaveLength(0);
  });

  it.each(["", "help", "unknown", "radio 11", "br invalid", "swarm history"])(
    "leaves help and usage replies as text for !lb %s", async rest => {
      expect(await run(rest)).toEqual(expect.any(String));
    }
  );

  it("leaves load errors as text", async () => {
    mocks.getLeaderboard.mockRejectedValueOnce(new Error("Storage unavailable"));
    expect(await run("gauntlet")).toContain("Unable to load");
  });

  it("preserves the Pokémon correction buttons", async () => {
    mocks.findPokedexEntry.mockResolvedValue({ entry: null, suggestions: ["Pikachu"] });
    const reply = await run("poke Pikchu");
    expect(reply.content).toContain("Did you mean");
    const button = reply.components[0].components[0];
    expect((button.data ?? button).custom_id).toMatch(/^lb_retry:/);
  });
});
