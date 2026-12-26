import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";

const storageMocks = vi.hoisted(() => ({
  getLeaderboard: vi.fn(),
  upsertLeaderboard: vi.fn(),
  incrementLeaderboardHistory: vi.fn(),
  recordDatedWinners: vi.fn(),
  getLeaderboardHistoryTop: vi.fn(),
}));

const pokedexMocks = vi.hoisted(() => ({
  findPokedexEntry: vi.fn(),
  parsePokemonQuery: vi.fn(),
}));

const rpgMocks = vi.hoisted(() => ({
  fetchPage: vi.fn(),
}));

const customLbMocks = vi.hoisted(() => ({
  fetchCustomLeaderboardForGuild: vi.fn(),
  fetchCustomLeaderboardEntries: vi.fn(),
  fetchCustomLeaderboardEntry: vi.fn(),
}));

vi.mock("../../rpg/storage.js", () => storageMocks);
vi.mock("../../rpg/pokedex.js", () => pokedexMocks);
vi.mock("../../contests/custom_leaderboard.js", () => customLbMocks);
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn(), incrementExternalFetch: vi.fn(), incrementSchedulerRun: vi.fn() } }));
vi.mock("../../rpg/rpg_client.js", () => ({
  RpgClient: class {
    fetchPage(...args) {
      return rpgMocks.fetchPage(...args);
    }
  },
}));

import { registerLeaderboard, handleLeaderboardInteraction, __testables } from "../../rpg/leaderboard.js";
const { parseSpeedHallOfFame } = __testables;

function makeRegister() {
  const calls = [];
  const register = (name, handler, help, opts) => {
    calls.push({ name, handler, help, opts });
  };
  register.calls = calls;
  return register;
}

function getHandler(register, name) {
  return register.calls.find((c) => c.name === name)?.handler;
}

function makeMessage() {
  return {
    guildId: "g1",
    reply: vi.fn(async () => ({})),
  };
}

function replyText(message) {
  return message.reply.mock.calls.map(([payload]) => typeof payload === "string" ? payload :
    [payload.content, ...(payload.embeds || []).flatMap(embed => [embed.title, embed.description, embed.footer?.text])].filter(Boolean).join("\n")
  ).join("\n");
}

function gauntletTable(rows) {
  return `<table class="content-table">
    <thead><tr><th>Rank</th><th>Trainer Name</th><th>Faction</th><th>Wins</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

const emptyGauntlet = gauntletTable('<tr><td colspan="4">No one has completed the Battle Gauntlet today.</td></tr>');

const speedTable = (rows) => `<h2>Today's Fastest</h2><table class="content-table">
  <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Total Moves</th><th>Total Time</th></tr>
  ${rows}</table>`;

function historyPage(url) {
  const row = (rank, id, name, score) => `<tr><td>${rank}</td><td><a href="/profile.php?id=${id}">${name}</a></td>
    <td>Team TPPC</td><td>${score}</td></tr>`;
  const board = (title, columns, rows) => `<h2>${title}</h2><table class="content-table">
    <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th>${columns}</tr>${rows}</table>`;
  switch (new URL(url).pathname) {
    case "/gauntlet.php":
      return gauntletTable(row("1", 1, "Ace", 100) + row("#1", 2, "Red", 100) + row("2", 3, "Green", 99));
    case "/speed_tower.php":
      return speedTable(row("Today's #1", 4, "Blue", "25</td><td>00:41"));
    case "/roulette.php":
      return board("Standings for December 21, 2026", "<th>Wins</th>", row("1", 5, "Gold", 50)) +
        board("Standings for December 13, 2026 through December 19, 2026", "<th>Battle Date</th><th>Wins</th>",
          row("1", 7, "Oak", "December 19, 2026</td><td>77"));
    case "/safari_zone.php":
      return board("This Week's Standings", "<th>Points</th>", row("1", 6, "Ivy", 500));
    default:
      throw new Error("Unexpected history source " + url);
  }
}

function trainingTable(rows, detail = "Pok&eacute;mon", metric = "Level") {
  return `<div class="rankings-table-wrap"><table class="content-table">
    <thead><tr><th>Rank</th><th>Trainer Name</th><th>${detail}</th><th>${metric}</th><th>Number</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function trainingRow(rank, id, pokemon = "Bouffalant", level = "110") {
  return `<tr><td>${rank}</td><td><a href="/profile.php?id=${id}">Trainer${id}</a></td>
    <td>${pokemon}</td><td>${level}</td><td><a href="/battle.php?Battle=Trainer&Trainer=${id}">${id}</a></td></tr>`;
}

describe("rpg leaderboard register", () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    storageMocks.getLeaderboard.mockReset();
    storageMocks.upsertLeaderboard.mockReset();
    pokedexMocks.findPokedexEntry.mockReset();
    pokedexMocks.parsePokemonQuery.mockReset();
    rpgMocks.fetchPage.mockReset();
    customLbMocks.fetchCustomLeaderboardForGuild.mockReset();
    customLbMocks.fetchCustomLeaderboardEntries.mockReset();
    customLbMocks.fetchCustomLeaderboardEntry.mockReset();
    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue(null);
    process.env = { ...envSnapshot };
  });

  afterEach(() => {
    process.env = { ...envSnapshot };
  });

  it("renders a short guide without credentials or leaderboard reads when no subcommand is provided", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    const message = makeMessage();
    await handler({ message, rest: "" });

    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "Use `!lb yap` for the message count leaderboard, or `!lb points` for the Spectreon Points leaderboard.\n" +
      "For the full list of leaderboard options (including how to check RPG leaderboards), run `!lb help`."
    );
    expect(customLbMocks.fetchCustomLeaderboardForGuild).not.toHaveBeenCalled();
    expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
  });

  it("renders the full options list only when help is requested", async () => {
    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");
    const message = makeMessage();
    await handler({ message, rest: "help" });

    expect(message.reply).toHaveBeenCalledWith(expect.stringContaining("Leaderboard options:"));
    expect(message.reply).toHaveBeenCalledWith(expect.stringContaining("pokemon|poke"));
    expect(replyText(message)).toContain("!lb safari [daily|weekly]");
    expect(replyText(message)).toContain("!lb roulette [daily|weekly|monthly]");
    expect(replyText(message)).toContain("!lb speed hof");
    expect(replyText(message)).toContain("swarm [1-10]");
    expect(replyText(message)).not.toMatch(/swarm.*Saturdays only/i);
    expect(replyText(message)).toContain("!lb factionpoints [1-20]");
  });

  it("renders custom leaderboards without RPG credentials", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({
      id: 1,
      name: "shop",
      metric: "Coins",
    });
    customLbMocks.fetchCustomLeaderboardEntries.mockResolvedValue([
      {
        participantType: "text",
        participantKey: "haunter",
        name: "Haunter",
        score: 3,
      },
    ]);

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    const message = makeMessage();
    await handler({ message, rest: "shop" });

    const content = replyText(message);
    expect(content).toContain("shop");
    expect(content).toContain("Haunter");
  });

  it("renders custom leaderboards with quoted names", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({
      id: 2,
      name: "Haunter Shop",
      metric: "Coins",
    });
    customLbMocks.fetchCustomLeaderboardEntries.mockResolvedValue([
      {
        participantType: "text",
        participantKey: "haunter",
        name: "Haunter",
        score: 7,
      },
    ]);

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    const message = makeMessage();
    await handler({ message, rest: '"Haunter Shop"' });

    const content = replyText(message);
    expect(content).toContain("Haunter Shop");
    expect(content).toContain("Haunter");
  });

  it("keeps custom metrics literal and renders participant lookups without an invented rank or ping", async () => {
    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 2, name: "Shop", metric: "Class" });
    customLbMocks.fetchCustomLeaderboardEntry.mockResolvedValue({ participantType: "discord", participantKey: "123456789012345678", score: 1 });
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();

    await getHandler(register, "!leaderboard")({ message, rest: 'Shop 123456789012345678' });

    expect(customLbMocks.fetchCustomLeaderboardEntry).toHaveBeenCalledWith({ leaderboardId: 2, participantInput: "123456789012345678" });
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      embeds: [expect.objectContaining({ title: "🏆 Shop", description: "• <@123456789012345678> — **1 Class**" })],
      allowedMentions: { parse: [], repliedUser: false },
    }));
  });

  it.each([["", 5], [" --10", 10], [" --all", 85]])("preserves custom%s row selection and safely pages long admin boards", async (suffix, count) => {
    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 3, name: "Long Board", metric: "Coins" });
    customLbMocks.fetchCustomLeaderboardEntries.mockResolvedValue(Array.from({ length: 85 }, (_, index) => ({
      participantType: "text", participantKey: String(index), name: `${String(index).padStart(3, "0")}${"W".repeat(125)}`, score: 10000 - index,
    })));
    const register = makeRegister();
    registerLeaderboard(register);
    const message = { ...makeMessage(), memberPermissions: { has: () => true } };

    await getHandler(register, "!leaderboard")({ message, rest: `"Long Board"${suffix}` });

    const embeds = message.reply.mock.calls.flatMap(([payload]) => payload.embeds);
    const renderedRows = embeds.flatMap(embed => embed.description.split("\n").filter(line => line.includes(" — **")));
    expect(renderedRows).toHaveLength(count);
    expect(renderedRows[0]).toContain("000" + "W".repeat(125));
    expect(renderedRows.at(-1)).toContain(String(count - 1).padStart(3, "0") + "W".repeat(125));
    for (const embed of embeds) {
      expect(embed.description.length).toBeLessThanOrEqual(4096);
      expect(() => new EmbedBuilder(embed).toJSON()).not.toThrow();
    }
    if (suffix === " --all") {
      expect(embeds.length).toBeGreaterThan(1);
      expect(renderedRows[5]).toContain("**#6**");
      expect(embeds.at(-1).footer.text).toContain(`Page ${embeds.length}/${embeds.length}`);
    }
  });

  it("renders an empty custom board in the same embed", async () => {
    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 4, name: "Empty", metric: "Coins" });
    customLbMocks.fetchCustomLeaderboardEntries.mockResolvedValue([]);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest: "Empty" });
    expect(message.reply.mock.lastCall[0].embeds[0]).toMatchObject({ title: "🏆 Empty", description: "No leaderboard entries found for Empty." });
  });

  it.each([
    ["tc", "🧤"], ["roulette", "🎰"], ["speedtower", "⏱️"],
    ["trainers", "🥊"], ["faction", "🚩"], ["factionpoints", "🚩"], ["pokemon", "🐲"],
  ])("keeps an empty %s result in the shared embed with its configured icon", async (rest, icon) => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    storageMocks.getLeaderboard.mockResolvedValueOnce(null);
    const emptyRoulette = `<h2 class="event-subhead">Standings for December 22, 2026</h2>
      <table class="content-table"><tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Wins</th></tr>
      <tr><td colspan="4">No one has battled today.</td></tr></table>`;
    const emptyTc = trainingTable('<tr><td colspan="5">No Pokémon have been ranked yet.</td></tr>');
    const noTrainers = '<tr><td colspan="5">No trainers have been ranked yet.</td></tr>';
    const emptyTrainers = trainingTable(noTrainers, "Faction");
    rpgMocks.fetchPage.mockResolvedValueOnce({
      roulette: emptyRoulette, tc: emptyTc, pokemon: emptyTc,
      speedtower: speedTable(`<tr><td colspan="5">Set today's fastest time and get a special prize!</td></tr>`),
      trainers: emptyTrainers, faction: emptyTrainers, factionpoints: trainingTable(noTrainers, "Faction", "Points"),
    }[rest]);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest });
    expect(message.reply.mock.lastCall[0].embeds[0]).toMatchObject({
      title: expect.stringMatching(new RegExp(`^${icon} `)),
      color: 0xf0ca67, description: expect.stringContaining(rest === "speedtower" ? "No Speed Tower runs" : "No leaderboard entries found"),
      footer: { text: expect.stringContaining("cached just now") },
    });
  });

  it.each(["tc", "Training", "trainingchallenge"])("shows the five published TC ranks including ties for %s", async rest => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const ranks = [1, 2, 3, 4, 5, 5, 6];
    const html = '<table class="content-table"><tr><th>Other</th></tr></table>' +
      trainingTable(ranks.map((rank, i) => trainingRow(rank, 101 + i,
        i === 1 ? "ShinyAnorith" : "Bouffalant", i === 0 ? "1,110" : "75")).join(""));
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest });
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/ranks_training.php");
    const body = replyText(message);
    expect(body).toContain("🧤 Training Challenge");
    expect(body).toContain("Trainer101 — **Lv 1,110** · Bouffalant • ID 101");
    expect(body).toContain("Trainer102 — **Lv 75** · ShinyAnorith • ID 102");
    expect(body).toContain("Trainer106");
    expect(body).not.toContain("Trainer107");
    expect(body).toContain("7 AM TPPC time");
    expect(storageMocks.upsertLeaderboard.mock.calls[0][0].payload.rows).toHaveLength(7);
  });

  it.each([
    '<form action="login.php"></form>',
    trainingTable('<tr><td>1</td><td>Missing level</td></tr>'),
    trainingTable(trainingRow(1, 42, "Luxray", "unknown")),
  ])("keeps a broken rankings response out of the TC cache", async html => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest: "tc" });
    expect(replyText(message)).toContain("Unable to load Training Challenge");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("expires a fresh TC cache when TPPC publishes the next morning's rankings", async () => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const cutoff = Date.parse("2026-07-05T11:00:00Z"); // 7 AM EDT
    const now = vi.spyOn(Date, "now").mockReturnValue(cutoff - 1);
    storageMocks.getLeaderboard.mockResolvedValue({
      updatedAt: cutoff - 60000, payload: { rows: [{ trainer: "Old", rank: "1", level: "99" }] },
    });
    rpgMocks.fetchPage.mockResolvedValueOnce(trainingTable(trainingRow(1, 51)));
    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");
    const message = makeMessage();
    await handler({ message, rest: "tc" });
    expect(replyText(message)).toContain("Old");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    now.mockReturnValue(cutoff);
    await handler({ message, rest: "tc" });
    expect(replyText(message)).toContain("Trainer51");
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(1);
  });

  it("records only published first places after Sunday's 9 AM reset, even if levels match", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T13:50:00Z"));
      rpgMocks.fetchPage.mockResolvedValue(trainingTable(trainingRow(1, 51) + trainingRow(1, 52) + trainingRow(2, 53)));
      __testables.scheduleTrainingChallenge(rpgMocks);
      expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/ranks_training.php");
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledExactlyOnceWith("tc", {
        date: "2026-12-20",
        winners: [{ trainerId: "51", trainerName: "Trainer51" }, { trainerId: "52", trainerName: "Trainer52" }],
      });
      expect(storageMocks.incrementLeaderboardHistory).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects invalid trainer counts", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    const message = makeMessage();
    await handler({ message, rest: "trainers 0" });

    expect(message.reply).toHaveBeenCalledWith(
      "❌ `num_trainers` must be an integer between 1 and 20."
    );
  });

  it("rejects invalid faction counts", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    const message = makeMessage();
    await handler({ message, rest: "faction 6" });

    expect(message.reply).toHaveBeenCalledWith(
      "❌ `num_rows` must be an integer between 1 and 5."
    );
  });

  it.each([
    ["trainers 20", "ranks_team", "Level", 20],
    ["faction", "top_trainers", "Level", 5],
    ["factionpoints", "ranks_faction", "Points", 5],
    ["factionpoints 20", "ranks_faction", "Points", 20],
  ])("loads the right v9 page, metric and row count for %s", async (rest, path, metric, count) => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const points = metric === "Points";
    const rows = Array.from({ length: 21 }, (_, i) => trainingRow(
      `${i + 1}<br><small>(Up 1)</small>`, 501 + i, "Team Galactic", points ? "10,007,784,997 (Commander)" : "23,711"
    ));
    rpgMocks.fetchPage.mockResolvedValueOnce(trainingTable(rows.join(""), "Faction", metric));
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest });
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(`https://www.tppcrpg.net/${path}.php`);
    const body = replyText(message);
    expect(body.match(/ID \d+/g)).toHaveLength(count);
    expect(body).toContain("🥇 Trainer501");
    expect(body).not.toContain("Up 1");
    expect(body).toContain(points ? "10,007,784,997 points" : "Lv 23,711");
    expect(body).toContain(points ? "Team Galactic) • Commander • ID 501" : "Team Galactic) • ID 501");
    expect(storageMocks.upsertLeaderboard.mock.calls[0][0].challenge).toBe(rest.split(" ")[0]);
  });

  it.each(["factionpoints", "faction", "gauntlet", "radio", "radiotower"])("keeps a pre-existing custom %s board accessible with quotes", async name => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    customLbMocks.fetchCustomLeaderboardForGuild.mockResolvedValue({ id: 2, name, metric: "Coins" });
    customLbMocks.fetchCustomLeaderboardEntries.mockResolvedValue([{ name: "Haunter", score: 7 }]);
    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");
    const message = makeMessage();
    if (name === "gauntlet") {
      storageMocks.getLeaderboardHistoryTop.mockResolvedValueOnce([]);
      await handler({ message, rest: "gauntlet history" });
      expect(replyText(message)).toContain("Battle Gauntlet — History");
    } else if (name.startsWith("radio")) {
      await handler({ message, rest: name + " 11" });
      expect(replyText(message)).toContain("!lb radio");
    } else {
      await handler({ message, rest: name + " 21" });
      expect(replyText(message)).toContain("must be an integer");
    }
    expect(customLbMocks.fetchCustomLeaderboardForGuild).not.toHaveBeenCalled();
    await handler({ message, rest: `"${name}"` });
    expect(replyText(message)).toContain("Haunter");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
  });

  it.each(["trainers", "faction", "factionpoints", "poke"])("rejects %s history before looking up any results", async name => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest: name + " history" });
    expect(replyText(message)).toContain("History is not tracked");
    expect(storageMocks.getLeaderboardHistoryTop).not.toHaveBeenCalled();
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
  });

  it.each([
    ["trainers", '<table class="ranks"></table>'],
    ["faction", '<form action="login.php"></form>'],
    ["factionpoints", trainingTable(trainingRow(1, 42, "Team TPPC"), "Faction", "Level")],
    ["factionpoints", trainingTable(trainingRow(1, 42, "Team TPPC", "unknown"), "Faction", "Points")],
    ["pokemon", trainingTable(trainingRow(1, 42, "Team TPPC"), "Faction")],
  ])("does not save unreadable %s standings as empty", async (rest, html) => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest });
    expect(replyText(message)).toContain("Unable to load");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("renders trainers from cached data", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "trainers",
      payload: {
        rows: [
          { rank: "1", trainer: "Ash", faction: "Team TPPC", level: "10", number: "1" },
        ],
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "trainers 1" });

    const body = replyText(message);
    expect(body).toContain("🥊 Top Trainers");
    expect(body).toContain("Ash");
  });

  it("renders faction leaderboard from cached data", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "faction",
      payload: {
        rows: [
          {
            rank: "1",
            trainer: "GratzMatt Gym",
            faction: "Team Galactic",
            level: "22207",
            number: "3476575",
          },
        ],
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "faction" });

    const body = replyText(message);
    expect(body).toContain("🚩 Top Trainers by Faction");
    expect(body).toContain("GratzMatt Gym");
    expect(body).toContain("Team Galactic");
  });

  it("renders history for gauntlet", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboardHistoryTop.mockResolvedValueOnce([
      { trainer_id: "100", wins: 3 },
      { trainer_id: "200", wins: 1 },
    ]);

    const message = makeMessage();
    await handler({ message, rest: "gauntlet history" });

    const body = replyText(message);
    expect(storageMocks.getLeaderboardHistoryTop).toHaveBeenCalledExactlyOnceWith({ challenge: "gauntlet", limit: 5 });
    expect(body).toContain("⚔️ Battle Gauntlet — History");
    expect(body).toContain("🥇 100 — **3 daily titles**");
    expect(body).toContain("🥈 200 — **1 daily title**");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
  });

  it("shows all five v9 Gauntlet scores in the supplied rank order and saves the new cache key", async () => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const rows = [
      ["Runner 30", "TPPC", 100],
      ["Silver", "TPPC", 94],
      ["Ace5", "Aqua", 85],
      ["Team Training", "Galactic", 84],
      ["2nd Normal Vault", "Aqua", 62],
    ];
    const html = gauntletTable(rows.map(([name, team, score], index) =>
      `<tr><td>${index + 1}</td><td><a href="/profile.php?id=${index + 10}">${name}</a></td><td>Team ${team}</td><td>${score}</td></tr>`
    ).join(""));
    rpgMocks.fetchPage.mockResolvedValueOnce('<table class="content-table"><tr><th>Info</th></tr></table>' + html);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest: "Gauntlet" });

    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/gauntlet.php");
    const embed = message.reply.mock.lastCall[0].embeds[0];
    expect(embed.title).toBe("⚔️ Battle Gauntlet");
    const lines = embed.description.split("\n").slice(2);
    expect(lines).toHaveLength(5);
    rows.forEach(([name, team, score], index) => {
      expect(lines[index]).toContain(`${name} — **${score} wins** · (Team ${team})`);
    });
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: "gauntlet",
      payload: { rows: rows.map(([trainer, team, score], i) => ({
        rank: String(i + 1), trainer, trainerId: String(i + 10), faction: `Team ${team}`, wins: String(score),
      })) },
    });
  });

  it("respects the daily rollover and caches the explicit empty Gauntlet table", async () => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    const now = Date.parse("2026-12-22T05:01:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      updatedAt: now - 120000, payload: { rows: [{ trainer: "Yesterday", wins: "5" }] },
    }).mockResolvedValueOnce({ updatedAt: now, payload: { rows: [] } });
    rpgMocks.fetchPage.mockResolvedValueOnce(emptyGauntlet);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    const handler = getHandler(register, "!leaderboard");
    await handler({ message, rest: "gauntlet" });
    await handler({ message, rest: "gauntlet" });
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(1);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({ challenge: "gauntlet", payload: { rows: [] } });
    for (const [reply] of message.reply.mock.calls) {
      expect(reply.embeds[0].description).toContain("No one has completed the Battle Gauntlet today.");
    }
  });

  it.each(["<form>Login</form>", gauntletTable("<tr><td>1</td><td>Missing score</td></tr>")])(
    "does not cache an unreadable Gauntlet page as an empty day", async (html) => {
      process.env.RPG_USERNAME = "user";
      process.env.RPG_PASSWORD = "pass";
      rpgMocks.fetchPage.mockResolvedValueOnce(html);
      const register = makeRegister();
      registerLeaderboard(register);
      const message = makeMessage();
      await getHandler(register, "!leaderboard")({ message, rest: "gauntlet" });
      expect(replyText(message)).toContain("Unable to load Battle Gauntlet");
      expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
    }
  );

  it.each(["ssanne", "ss", "anne", "ssanne history", "ss history", "anne history"])(
    "does not route retired challenge shortcut %s", async rest => {
      process.env.RPG_USERNAME = "user";
      process.env.RPG_PASSWORD = "pass";
      const register = makeRegister();
      registerLeaderboard(register);
      const message = makeMessage();
      await getHandler(register, "!leaderboard")({ message, rest });
      expect(replyText(message)).toContain("Usage:");
      expect(replyText(message)).not.toContain("ssanne");
      expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
      expect(storageMocks.getLeaderboardHistoryTop).not.toHaveBeenCalled();
      expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    }
  );

  it("fetches fresh standings at 11:58 PM TPPC and records tied first places once", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T04:47:00Z"));
      rpgMocks.fetchPage.mockImplementation(historyPage);
      __testables.scheduleHistoryCapture(rpgMocks);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rpgMocks.fetchPage.mock.calls).toEqual([
        ["https://www.tppcrpg.net/gauntlet.php"],
        ["https://www.tppcrpg.net/speed_tower.php"],
        ["https://www.tppcrpg.net/roulette.php"],
      ]);
      expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
      expect(storageMocks.recordDatedWinners.mock.calls).toEqual([
        ["gauntlet", { date: "2026-12-21", winners: [
          { trainerId: "1", trainerName: "Ace" }, { trainerId: "2", trainerName: "Red" },
        ] }],
        ["speedtower", { date: "2026-12-21", winners: [{ trainerId: "4", trainerName: "Blue" }] }],
        ["roulette", { date: "2026-12-21", winners: [{ trainerId: "5", trainerName: "Gold" }] }],
      ]);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(3);
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries an empty Gauntlet at 11:59 without counting the other standings twice", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T04:58:00Z"));
      rpgMocks.fetchPage.mockResolvedValueOnce(emptyGauntlet).mockImplementation(historyPage);
      __testables.scheduleHistoryCapture(rpgMocks);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(4);
      expect(rpgMocks.fetchPage).toHaveBeenLastCalledWith("https://www.tppcrpg.net/gauntlet.php");
      expect(storageMocks.recordDatedWinners.mock.calls.map(([key]) => key)).toEqual(["speedtower", "roulette", "gauntlet"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not record the next day's standings if a request spans midnight", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T04:59:59Z"));
      rpgMocks.fetchPage.mockImplementationOnce(async url => {
        vi.setSystemTime(new Date("2026-12-22T05:00:01Z"));
        return historyPage(url);
      });
      __testables.scheduleHistoryCapture(rpgMocks);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/gauntlet.php");
      expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
      expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps weekly Roulette separate from the daily board on Saturday", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T04:57:00Z"));
      rpgMocks.fetchPage.mockImplementation(url => historyPage(url).replace("December 21", "December 19"));
      __testables.scheduleHistoryCapture(rpgMocks);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledWith("roulette_weekly", {
        date: "2026-12-19", winners: [{ trainerId: "7", trainerName: "Oak" }],
      });
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledWith("roulette", {
        date: "2026-12-19", winners: [{ trainerId: "5", trainerName: "Gold" }],
      });
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders history with trainer names when available", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboardHistoryTop.mockResolvedValueOnce([
      { trainer_id: "1", trainer_name: "Ceci and Hailey", wins: 2 },
      { trainer_id: "2", trainer_name: "", wins: 1 },
    ]);

    const message = makeMessage();
    await handler({ message, rest: "gauntlet history" });

    const body = replyText(message);
    expect(body).toContain("🥇 Ceci and Hailey — **2 daily titles**");
    expect(body).toContain("🥈 2 — **1 daily title**");
  });

  it("credits Saturday's weekly Safari leader to the existing history, never the daily leader", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T03:01:00Z")); // Saturday 10:01 PM in TPPC time
      const board = (title, id) => `<h2 class="event-subhead">${title}</h2>
        <table class="content-table">
          <tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Points</th></tr>
          <tr><td>1</td><td><a href="/profile.php?id=${id}">Trainer${id}</a></td><td>Team Aqua</td><td>500</td></tr>
        </table>`;
      rpgMocks.fetchPage.mockResolvedValueOnce(board("Today's Standings", 1) + board("This Week's Standings", 2));
      __testables.scheduleHistoryCapture(rpgMocks);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith("https://www.tppcrpg.net/safari_zone.php");
      expect(storageMocks.recordDatedWinners).toHaveBeenCalledExactlyOnceWith("safarizone", {
        date: "2026-12-19", winners: [{ trainerId: "2", trainerName: "Trainer2" }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["safari history", "safarizone"], ["sz weekly history", "safarizone"],
    ["speed history", "speedtower"], ["tc history", "tc"],
    ["br history", "roulette"], ["br WEEKLY history", "roulette_weekly"],
    ["br monthly history", null], ["safari daily history", null], ["swarm history", null],
  ])("routes %s only to its own history", async (rest, challenge) => {
    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";
    storageMocks.getLeaderboardHistoryTop.mockResolvedValue([{ trainer_name: "Ace", wins: 1 }]);
    const register = makeRegister();
    registerLeaderboard(register);
    const message = makeMessage();
    await getHandler(register, "!leaderboard")({ message, rest });
    if (challenge) {
      expect(storageMocks.getLeaderboardHistoryTop).toHaveBeenCalledExactlyOnceWith({ challenge, limit: 5 });
      const period = ["speedtower", "roulette"].includes(challenge) ? "daily" : "weekly";
      expect(replyText(message)).toContain(`Ace — **1 ${period} title**`);
      expect(replyText(message)).toContain("TPPC v9");
      expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
      expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    } else {
      expect(storageMocks.getLeaderboardHistoryTop).not.toHaveBeenCalled();
      expect(replyText(message)).toMatch(/not tracked|Usage/);
    }
  });

  it("offers pokemon suggestions with variant buttons", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    pokedexMocks.parsePokemonQuery.mockReturnValue({
      base: "herracross",
      variant: "golden",
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({
      entry: null,
      suggestions: ["Heracross"],
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({
      entry: null,
      suggestions: ["Heracross"],
    });

    const message = makeMessage();
    await handler({ message, rest: "pokemon g.herracross 5" });

    const replyArg = message.reply.mock.calls[0][0];
    const row = replyArg.components[0];
    const button = row.components[0];
    const label = button.data?.label ?? button.label;
    expect(label).toBe("GoldenHeracross");
    expect(replyArg.content).toContain("Did you mean");
  });

  it("accepts accented pokemon subcommand", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "mew", variant: "" });
    pokedexMocks.findPokedexEntry.mockResolvedValue({
      entry: { name: "Mew", key: "151-0" },
      suggestions: [],
    });
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "pokemon:151-0",
      payload: {
        rows: [
          { rank: "1", trainer: "Ash", pokemon: "Mew", level: "5", number: "1" },
        ],
        pageCount: 1,
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "Pokémon Mew 1" });

    const body = replyText(message);
    expect(body).toContain("🐲 Mew");
    expect(body).toContain("Ash");
  });

  it("filters pokemon leaderboard by variant", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    pokedexMocks.parsePokemonQuery.mockReturnValue({
      base: "heracross",
      variant: "golden",
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({
      entry: { key: "214-0", name: "Heracross" },
      suggestions: [],
    });

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "pokemon:214-0",
      payload: {
        rows: [
          {
            rank: "889",
            trainer: "A",
            pokemon: "GoldenHeracross",
            level: "10",
            number: "1",
          },
          {
            rank: "890",
            trainer: "B",
            pokemon: "Heracross",
            level: "9",
            number: "2",
          },
        ],
        pageCount: 1,
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "pokemon g.heracross 5" });

    const body = replyText(message);
    expect(message.reply.mock.lastCall[0].embeds[0].title).toBe("🐲 GoldenHeracross");
    expect(body).toContain("GoldenHeracross");
    expect(body).toContain("Top 1");
    expect(body).toContain("**#889**");
    expect(body).not.toContain("🥇");
  });

  it("renders overall pokemon leaderboard when no name is provided", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "pokemon_overall",
      payload: {
        rows: [
          {
            rank: "1",
            trainer: "Lord Smaug",
            pokemon: "Charizard",
            level: "20405",
            number: "3384868",
          },
        ],
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "pokemon" });

    const body = replyText(message);
    expect(body).toContain("🐲 Top Pokemon");
    expect(body).toContain("Lord Smaug");
    expect(body).toContain("Charizard");
    expect(pokedexMocks.parsePokemonQuery).not.toHaveBeenCalled();
    expect(pokedexMocks.findPokedexEntry).not.toHaveBeenCalled();
  });

  it("excludes both the personal record and the retired week from Speed Tower records", () => {
    const html = `
      <h2 class="event-subhead">Records</h2>
      <table class="content-table">
        <thead><tr><th>Standing</th><th>Trainer Name</th><th>Faction</th><th>Total Moves</th><th>Total Time</th></tr></thead>
        <tbody>
          <tr><td>Fastest Ever</td><td><a href="profile.php?id=1">Alpha</a></td><td>Team TPPC</td><td>39</td><td>00:23</td></tr>
          <tr><td>March's Fastest</td><td><a href="profile.php?id=2">Beta</a></td><td>Team Aqua</td><td>40</td><td>00:30</td></tr>
          <tr><td>This Week's Fastest</td><td><a href="profile.php?id=3">Gamma</a></td><td>Team Rocket</td><td>41</td><td>00:31</td></tr>
          <tr><td>Bot's Fastest This Month</td><td><a href="profile.php?id=5">Bot</a></td><td>Team Aqua</td><td>66</td><td>00:59</td></tr>
          <tr><td>Yesterday's Fastest</td><td><a href="profile.php?id=4">Delta</a></td><td>Team Magma</td><td>42</td><td>00:32</td></tr>
        </tbody>
      </table>
    `;

    const rows = parseSpeedHallOfFame(html);
    expect(rows.map(row => row.kind)).toEqual(["ever", "month", "yesterday"]);
    expect(rows.map(row => row.trainerId)).toEqual(["1", "2", "4"]);
  });

  it("renders speed hall of fame results with placeholders", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-03T12:00:00Z"));

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "speed_hof",
      payload: {
        rows: [
          {
            standing: "Fastest Ever",
            kind: "ever",
            trainer: "Braixen",
            trainerId: "2645731",
            faction: "Team TPPC",
            moves: "39",
            time: "00:23",
          },
          {
            standing: "This Week's Fastest",
            kind: "week",
            trainer: "Braixen",
            trainerId: "2645731",
            faction: "Team TPPC",
            moves: "39",
            time: "00:28",
          },
          {
            standing: "Yesterday's Fastest",
            kind: "yesterday",
            trainer: "the infinity stones",
            trainerId: "3181487",
            faction: "Team TPPC",
            moves: "45",
            time: "00:38",
          },
        ],
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "speed hof" });

    const body = replyText(message);
    expect(body).toContain("⏱️ Speed Tower Hall of Fame");
    expect(body).toContain("Fastest Ever");
    expect(body).toContain("February's Fastest — **not set**");
    expect(body).not.toContain("This Week's Fastest");
    expect(body).toContain("Yesterday's Fastest");
    const entries = message.reply.mock.lastCall[0].embeds[0].description.split("\n");
    expect(entries).toHaveLength(3);
    expect(entries.every(line => line.startsWith("• "))).toBe(true);
    expect(entries.join("\n")).not.toMatch(/🥇|🥈|🥉|\*\*#\d/);

    vi.useRealTimers();
  });

  it("renders roulette weekly results", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "roulette_weekly",
      payload: {
        rows: [
          {
            rank: "1",
            trainer: "Ace",
            faction: "Team TPPC",
            wins: "5",
            battleDate: "January 15, 2026",
          },
        ],
      },
      updatedAt: Date.now(),
    });

    const message = makeMessage();
    await handler({ message, rest: "roulette weekly" });

    const body = replyText(message);
    expect(body).toContain("🎰 Battle Roulette (Weekly)");
    expect(body).toContain("Ace");
    expect(body).toContain("Jan 15, 2026");
  });

  it("rejects invalid swarm row counts", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-06-15T16:00:00Z"));

    const message = makeMessage();
    await handler({ message, rest: "swarm 11" });

    expect(message.reply).toHaveBeenCalledWith(
      "❌ `num_rows` must be an integer between 1 and 10."
    );
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("renders swarm results with custom count", async () => {
    delete process.env.RPG_USERNAME;
    delete process.env.RPG_PASSWORD;

    const register = makeRegister();
    registerLeaderboard(register);
    const handler = getHandler(register, "!leaderboard");

    process.env.RPG_USERNAME = "user";
    process.env.RPG_PASSWORD = "pass";

    const html = `
      <table class="ranks">
        <tbody>
          <tr><td>1</td><td><a href="profile.php?id=1">silverdragon3</a></td><td>21</td></tr>
          <tr><td>2</td><td><a href="profile.php?id=2">Mr Hax</a></td><td>11</td></tr>
          <tr><td>3</td><td><a href="profile.php?id=3">Noxation</a></td><td>4</td></tr>
        </tbody>
      </table>
    `;
    rpgMocks.fetchPage.mockResolvedValueOnce(html);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-06-15T16:00:00Z"));

    const message = makeMessage();
    await handler({ message, rest: "swarm 2" });

    const body = replyText(message);
    expect(body).toContain("🐝 Swarm\nTop 2");
    expect(body).toContain("silverdragon3");
    expect(body).toContain("Mr Hax");
    expect(body).not.toContain("Noxation");

    vi.useRealTimers();
  });

  describe("v9 swarm standings", () => {
    function swarmPage(rows, species = "Scatterbug") {
      return `<section id="content" aria-label="Swarming ${species}">
        <h1 class="stage-title">Swarming ${species}</h1>
        <p class="event-center">You have already found <strong>0</strong> ${species}!</p>
        <table class="content-table" aria-label="Top ${species} reporters">
          <thead><tr><th>Rank</th><th>Trainer Name</th><th>${species} Spotted</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </section>`;
    }

    async function runSwarm(rest = "swarm") {
      process.env.RPG_USERNAME = "user";
      process.env.RPG_PASSWORD = "pass";
      const register = makeRegister();
      registerLeaderboard(register);
      const message = { ...makeMessage(), author: { id: "123456789012345678" } };
      await getHandler(register, "!leaderboard")({ message, rest });
      expect(message.reply).toHaveBeenCalledOnce();
      expect(rpgMocks.fetchPage).toHaveBeenCalledOnce();
      expect(rpgMocks.fetchPage.mock.calls[0][0]).toBe("https://www.tppcrpg.net/swarms.php");
      const [reply] = message.reply.mock.calls[0];
      expect(reply.components ?? []).toHaveLength(0);
      return { body: replyText(message), embed: reply.embeds?.[0] };
    }

    afterEach(() => vi.useRealTimers());

    it.each([
      ["Saturday", "2026-12-26T05:45:00Z"],
      ["Friday", "2026-12-25T16:00:00Z"],
    ])("uses live public reports on %s and ignores the signed-in trainer's count", async (_, timestamp) => {
      vi.useFakeTimers().setSystemTime(new Date(timestamp));
      rpgMocks.fetchPage.mockResolvedValueOnce(swarmPage(
        '<tr><td>1</td><td><a href="/profile.php?id=1">notdemonboi</a></td><td>1</td></tr>'
      ));
      const { body, embed } = await runSwarm();
      expect(embed.title).toContain("Scatterbug");
      expect(embed.description).toMatch(/🥇.*notdemonboi.*1 spotted/i);
      expect(body).not.toMatch(/0 spotted|already found|no active swarm/i);
    });

    it("uses the current species and honors the requested count with grouped scores", async () => {
      rpgMocks.fetchPage.mockResolvedValueOnce(swarmPage(
        '<tr><td>1</td><td><a href="/profile.php?id=1">Ace</a></td><td>1,234</td></tr>' +
        '<tr><td>2</td><td><a href="/profile.php?id=2">Blue</a></td><td>99</td></tr>', "Combee"
      ));
      const { body, embed } = await runSwarm("swarm 1");
      expect(embed.title).toContain("Combee");
      expect(body).toMatch(/Ace.*1,234 spotted/i);
      expect(body).not.toMatch(/Blue|Scatterbug/);
    });

    it.each(["", '<tr><td colspan="3">No sightings yet.</td></tr>'])("recognizes a live swarm with no reports (%s)", async rows => {
      rpgMocks.fetchPage.mockResolvedValueOnce(swarmPage(rows));
      const { body, embed } = await runSwarm();
      expect(embed.title).toContain("Scatterbug");
      expect(body).toMatch(/no .*?(report|sighting|spott|yet)/i);
      expect(body).not.toMatch(/no active swarm/i);
    });

    it.each([
      "There is currently no active swarm.",
      "No Pokémon are currently swarming.",
      "There isn't currently a swarm.",
    ])("shows inactivity when TPPC says %s", async notice => {
      rpgMocks.fetchPage.mockResolvedValueOnce(`<section id="content"><p>${notice}</p></section>`);
      expect((await runSwarm()).body).toMatch(/no active swarm/i);
    });

    it.each([
      ["a login page", '<form action="/login.php">Login</form>'],
      ["an unrelated ranking", swarmPage("").replace("Scatterbug Spotted", "Total Wins")],
      ["an invalid report", swarmPage("<tr><td>1</td><td>Ace</td><td>1,2</td></tr>")],
      ["a failed request", null],
    ])("reports %s as unavailable instead of claiming the swarm has ended", async (_, html) => {
      if (html === null) rpgMocks.fetchPage.mockRejectedValueOnce(new Error("Offline"));
      else rpgMocks.fetchPage.mockResolvedValueOnce(html);
      const { body } = await runSwarm();
      expect(body).toMatch(/unable|unavailable|couldn.t|failed/i);
      expect(body).not.toMatch(/no active swarm|Offline/i);
    });
  });
});

describe("rpg leaderboard interaction", () => {
  it("handles retry buttons and disables them", async () => {
    const row = {
      type: 1,
      components: [
        new ButtonBuilder()
          .setCustomId("lb_retry:pokemon%20Heracross%205")
          .setLabel("Heracross")
          .setStyle(ButtonStyle.Secondary)
          .toJSON(),
      ],
    };
    const interaction = {
      customId: "lb_retry:pokemon%20Heracross%205",
      message: { components: [row] },
      isButton: () => true,
      update: vi.fn(async () => ({})),
      deferUpdate: vi.fn(async () => ({})),
    };

    const result = await handleLeaderboardInteraction(interaction);

    expect(result).toEqual({ cmd: "!leaderboard", rest: "pokemon Heracross 5" });
    expect(interaction.update).toHaveBeenCalledTimes(1);
    const updated = interaction.update.mock.calls[0][0];
    const updatedRow = updated.components[0].toJSON();
    expect(updatedRow.components[0].disabled).toBe(true);
  });
});
