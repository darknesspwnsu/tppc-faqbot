import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const storageMocks = vi.hoisted(() => ({
  getLeaderboard: vi.fn(),
  upsertLeaderboard: vi.fn(),
  recordDatedWinners: vi.fn(),
  incrementLeaderboardHistory: vi.fn(),
}));

const pokedexMocks = vi.hoisted(() => ({
  findPokedexEntry: vi.fn(),
  parsePokemonQuery: vi.fn(),
}));

const rpgMocks = vi.hoisted(() => ({
  fetchPage: vi.fn(),
}));

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
}));

vi.mock("../../rpg/storage.js", () => storageMocks);
vi.mock("../../rpg/pokedex.js", () => pokedexMocks);
vi.mock("../../rpg/rpg_client.js", () => ({
  RpgClient: class {
    fetchPage(...args) {
      return rpgMocks.fetchPage(...args);
    }
  },
}));
vi.mock("node:fs/promises", () => ({ ...fsMocks, default: fsMocks }));
vi.mock("../../shared/scheduler_registry.js", () => ({ registerScheduler: vi.fn() }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), serializeError: (e) => e } }));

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
    author: { id: "123456789012345678" },
    reply: vi.fn(async () => ({})),
  };
}

const WINNERS_URL = "https://www.tppcrpg.net/winners_circle.php";
const WINNERS_KEY = "rpginfo:winners_circle";
const SPEED_URL = "https://www.tppcrpg.net/speed_tower.php";
const SPEED_TIERS_HTML = `<h2 class="event-subhead">This Month's Tiers</h2>
  <div class="content-intro"><p>This month's fastest run so far is <strong>25 moves</strong>.</p></div>
  <table class="content-table">
    <thead><tr><th>Tier</th><th>Best Run of the Month</th></tr></thead>
    <tbody>
      <tr><td>Ninjask Tier</td><td>26 moves or fewer</td></tr>
      <tr><td>Charizard Tier</td><td>27 moves or fewer</td></tr>
      <tr><td>Shuckle Tier</td><td>30 moves or fewer</td></tr>
    </tbody>
  </table>
  <h2 class="event-subhead">Records</h2>
  <table class="content-table"><tr><td>Trainer's Fastest This Month</td><td>32 moves</td></tr></table>`;
const TC_URL = "https://www.tppcrpg.net/training_challenge.php";
const TC_KEY = "rpginfo:tc_ineligible";
const TC_HTML = `<div class="content-intro"><ul>
  <li><strong>Weekly reset:</strong> winners are chosen every Sunday at 9:00 AM TPPC time.</li>
  <li><strong>Past winners:</strong> Pok&eacute;mon that have won in the past year cannot be entered:
    Duraludon, Zygarde (50%), Mr. Mime, Type: Null, Arceus (Normal), Slakoth.</li>
  </ul></div><blockquote class="error">You do not currently have a Pok&eacute;mon entered.</blockquote>`;
const TC_NAMES = ["Duraludon", "Zygarde (50%)", "Mr. Mime", "Type: Null", "Arceus (Normal)", "Slakoth"];

function winnerCard(name, results) {
  return `<article class="choice-card">
    <div class="choice-card-head">${name}</div>
    <div class="choice-card-body"><div class="choice-card-info">${results}</div></div>
    <div class="choice-card-footer"><a>Visit the ${name}</a></div>
  </article>`;
}

const WINNERS_HTML = `<div class="content-body"><div class="choice-grid">
  ${winnerCard("Battle Gauntlet", `
    <p><strong>Daily Winner</strong> &middot; Monday, December 21st<br>
      <a href="/profile.php?id=101">Ash</a> and <a href="/profile.php?id=102">Red</a> with 100 wins</p>
    <p><strong>All-Time Record Holder</strong> &middot; Set December 20th, 2026<br>
      <a href="/profile.php?id=103">Green</a> with 120 wins</p>`)}
  ${winnerCard("Safari Zone Catching Contest", `
    <p><strong>Daily Winner</strong> &middot; Monday, December 21st<br><a href="/profile.php?id=104">Blue</a> with 34,287 points</p>
    <p><strong>Weekly Winner</strong> &middot; December 13th – 19th<br><a href="/profile.php?id=105">Gold</a> with 168,753 points</p>`)}
  ${winnerCard("Speed Tower", `
    <p><strong>Daily Winner</strong> &middot; Monday, December 21st<br><a href="/profile.php?id=106">Silver</a> with 25 moves in 00:41</p>
    <p><strong>Monthly Winner</strong><br>No winner yet</p>
    <p><strong>All-Time Record Holder</strong> &middot; Set December 21st, 2026<br><a href="/profile.php?id=106">Silver</a> with 25 moves in 00:41</p>`)}
  ${winnerCard("Radio Tower Drive", `
    <p><strong>Weekly Winner</strong><br>No winner yet</p>
    <p><strong>Weekly Winning Team</strong><br>No winning team yet</p>
    <p><strong>Weekly Raffle Winner</strong><br>No winner yet</p>`)}
  ${winnerCard("Battle Roulette", `
    <p><strong>Daily Winner</strong> &middot; Monday, December 21st<br><a href="/profile.php?id=107">Crystal</a> with 50 wins</p>
    <p><strong>Weekly Winner</strong><br>No winner yet</p>
    <p><strong>Monthly Winner</strong><br>No winner yet</p>
    <p><strong>All-Time Record Holder</strong> &middot; Set December 21st, 2026<br><a href="/profile.php?id=107">Crystal</a> with 50 wins</p>`)}
</div></div>`;

async function runInfo(rest) {
  const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
  const register = makeRegister();
  registerRpgInfo(register);
  const message = makeMessage();
  await getHandler(register, "!rpginfo")({ message, rest });
  expect(message.reply).toHaveBeenCalledTimes(1);
  return message.reply.mock.calls[0][0];
}

function expectButtons(reply, ...labels) {
  const actual = reply.components.flatMap(row => row.components.map(button => button.label));
  expect(actual.some(label => /history/i.test(label))).toBe(false);
  for (const label of labels) expect(actual).toContainEqual(expect.stringContaining(label));
}

const TEST_SWAP_DB = {
  metadata: {
    generatedAt: "2026-03-16T06:28:33.458Z",
    sourceThreadUrl: "https://forums.tppc.info/showthread.php?t=642002",
    sourceFirstPostUrl: "https://forums.tppc.info/showpost.php?p=11515898&postcount=1",
    forumListSource: "test",
    wikiSourcePath: "data/wiki.xml",
    mapPokemonCount: 1,
    secretSwapPokemonCount: 1,
    wikiPokemonPagesParsed: 2,
    entryCount: 2,
  },
  entries: {
    pikachu: {
      displayName: "Pikachu",
      species: "Pikachu",
      variant: "normal",
      currentSecretSwap: true,
      formerSecretSwap: false,
      currentMap: true,
      mapSources: ["Victory Path"],
    },
    absol: {
      displayName: "Absol",
      species: "Absol",
      variant: "normal",
      currentSecretSwap: false,
      formerSecretSwap: true,
      currentMap: false,
      mapSources: [],
    },
  },
};

describe("rpginfo command", () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    storageMocks.getLeaderboard.mockReset();
    storageMocks.upsertLeaderboard.mockReset();
    storageMocks.recordDatedWinners.mockReset();
    storageMocks.incrementLeaderboardHistory.mockReset();
    pokedexMocks.findPokedexEntry.mockReset();
    pokedexMocks.parsePokemonQuery.mockReset();
    rpgMocks.fetchPage.mockReset();
    fsMocks.readFile.mockReset();
    fsMocks.readFile.mockResolvedValue(JSON.stringify({ base_by_name: {} }));
    process.env = { ...envSnapshot, RPG_USERNAME: "user", RPG_PASSWORD: "pass" };
  });

  afterEach(() => {
    process.env = { ...envSnapshot };
    vi.useRealTimers();
  });

  const safariResults = [
    ["Daily Winner", "December 21st", "Blue", "34,287 points"],
    ["Weekly Winner", "December 13th – 19th", "Gold", "168,753 points"],
  ];
  it.each([
    ["gauntlet", "Battle Gauntlet", [
      ["Daily Winner", "December 21st", "Ash", "Red", "100 wins"],
      ["All-Time Record Holder", "Set December 20th, 2026", "Green", "120 wins"],
    ]],
    ["safari", "Safari Zone Catching Contest", safariResults],
    ["safarizone", "Safari Zone Catching Contest", safariResults],
    ["sz", "Safari Zone Catching Contest", safariResults],
    ["speed", "Speed Tower", [
      ["Daily Winner", "December 21st", "Silver", "25 moves", "00:41"],
      ["Monthly Winner", "No winner yet"],
      ["All-Time Record Holder", "Set December 21st, 2026", "Silver", "25 moves", "00:41"],
    ]],
    ["radio", "Radio Tower Drive", [
      ["Weekly Winner", "No winner yet"],
      ["Weekly Winning Team", "No winning team yet"],
      ["Weekly Raffle Winner", "No winner yet"],
    ]],
    ["br", "Battle Roulette", [
      ["Daily Winner", "December 21st", "Crystal", "50 wins"],
      ["Weekly Winner", "No winner yet"],
      ["Monthly Winner", "No winner yet"],
      ["All-Time Record Holder", "Set December 21st, 2026", "Crystal", "50 wins"],
    ]],
  ])("shows the Winner's Circle card for !info %s", async (rest, title, results) => {
    rpgMocks.fetchPage.mockResolvedValueOnce(WINNERS_HTML);
    const reply = await runInfo(rest);
    const [embed] = reply.embeds;
    expect(embed.footer.text).toBe("TPPC · Winner’s Circle");
    const selected = reply.components.flatMap(row => row.components).filter(button => button.disabled);
    expect(selected.map(button => button.label)).toEqual(["Winner’s Circle"]);
    if (rest === "radio") expectButtons(reply, "Requests", "Antenna");
    else if (rest === "speed") expectButtons(reply, "Standings", "Tiers");
    else expectButtons(reply, rest === "gauntlet" ? "Standings" : "Daily");
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(WINNERS_URL);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ challenge: WINNERS_KEY })
    );
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
    expect(storageMocks.incrementLeaderboardHistory).not.toHaveBeenCalled();
    expect(embed.title).toContain(title);
    expect(embed.url).toBe(WINNERS_URL);
    expect(embed.fields).toHaveLength(results.length);
    for (const [label, ...values] of results) {
      const field = embed.fields.find(({ name }) => name.includes(label));
      expect(field).toBeDefined();
      for (const value of values) expect(`${field.name} ${field.value}`).toContain(value);
    }
  });

  it.each(["saf", "safar", "SAFAR", "safarizon"])("rejects the partial Safari topic !info %s", async rest => {
    const reply = await runInfo(rest);
    expect(reply).toContain("Usage:");
    expect(reply).toContain("|safari|");
    expect(reply).not.toContain("|safar|");
    expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
  });

  it.each(["br weekly", "roulette invalid", "battleroulette monthly"])(
    "directs !info %s to the standings command before reading Winner's Circle", async rest => {
      const reply = await runInfo(rest);
      expect(reply).toContain("!info br");
      expect(reply).toContain("!lb br [daily|weekly|monthly]");
      expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
      expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    }
  );

  it("shows the monthly tier table separately from Speed Tower winners and records", async () => {
    rpgMocks.fetchPage.mockResolvedValueOnce(SPEED_TIERS_HTML).mockResolvedValueOnce(WINNERS_HTML);
    const reply = await runInfo("speed tiers");
    expectButtons(reply, "Standings", "Hall of Fame", "Tiers", "Winner’s Circle");
    expect(reply.components[0].components.find(button => button.disabled).label).toBe("Tiers");
    const [embed] = reply.embeds;
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(SPEED_URL, { retryGatewayErrors: true });
    expect(embed.url).toBe(SPEED_URL);
    expect(embed.title).toContain("This Month’s Tiers");
    expect(embed.fields).toEqual([
      { name: "Ninjask Tier", value: "26 moves or fewer", inline: true },
      { name: "Charizard Tier", value: "27 moves or fewer", inline: true },
      { name: "Shuckle Tier", value: "30 moves or fewer", inline: true },
    ]);
    expect((await runInfo("speed")).embeds[0].url).toBe(WINNERS_URL);
    expect(storageMocks.upsertLeaderboard.mock.calls.map(([entry]) => entry.challenge))
      .toEqual(["rpginfo:speed_tiers", WINNERS_KEY]);
  });

  it.each([
    ["after five minutes", "2026-12-21T17:00:00Z", 300_000],
    ["when the TPPC month changes", "2027-01-01T04:59:00Z", 60_000],
  ])("refreshes changing tier cutoffs %s", async (_, start, delay) => {
    vi.useFakeTimers();
    const updatedAt = Date.parse(start);
    vi.setSystemTime(updatedAt);
    rpgMocks.fetchPage.mockResolvedValueOnce(SPEED_TIERS_HTML).mockResolvedValueOnce(
      SPEED_TIERS_HTML.replace("Month's Tiers", "Month’s Tiers").replace("26 moves", "25 moves")
    );
    const original = await runInfo("speed tiers");
    const [{ payload }] = storageMocks.upsertLeaderboard.mock.calls[0];
    storageMocks.getLeaderboard.mockResolvedValue({ payload, updatedAt });
    vi.setSystemTime(updatedAt + delay - 1);
    expect(await runInfo("SpeedTower TIERS")).toEqual(original);
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(1);
    vi.setSystemTime(updatedAt + delay);
    expect((await runInfo("speed tiers")).embeds[0].fields[0].value).toBe("25 moves or fewer");
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["missing section", "<h2>Log in</h2>"],
    ["wrong month", SPEED_TIERS_HTML.replace("This Month", "Last Month")],
    ["missing tier", SPEED_TIERS_HTML.replace(/<tr><td>Shuckle.*?<\/tr>/, "")],
    ["duplicate tier", SPEED_TIERS_HTML.replace("Shuckle", "Ninjask")],
    ["invalid cutoff", SPEED_TIERS_HTML.replace("27 moves or fewer", "??")],
  ])("doesn't cache or guess Speed Tower tier cutoffs on %s", async (_, html) => {
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    expect(await runInfo("speed tiers")).toContain("Unable to load this month’s Speed Tower tiers");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("doesn't cache tiers from a fetch that spans the monthly reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T04:59:59Z"));
    rpgMocks.fetchPage.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2027-01-01T05:00:01Z"));
      return SPEED_TIERS_HTML;
    });
    expect(await runInfo("speed tiers")).toContain("Unable to load");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("reuses a fresh Winner's Circle snapshot across challenges", async () => {
    rpgMocks.fetchPage.mockResolvedValueOnce(WINNERS_HTML);
    await runInfo("gauntlet");
    const [{ payload }] = storageMocks.upsertLeaderboard.mock.calls[0];
    storageMocks.getLeaderboard.mockResolvedValueOnce({ payload, updatedAt: Date.now() });
    const reply = await runInfo("BR");
    expect(reply.embeds[0].title).toContain("Battle Roulette");
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(1);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("shows the same Gauntlet score under both published records without crediting history", async () => {
    const score = '<a href="/profile.php?id=101">Runner 30</a> with 100 wins';
    rpgMocks.fetchPage.mockResolvedValueOnce(winnerCard("Battle Gauntlet", `
      <p><strong>Daily Winner</strong> &middot; Monday, December 21st<br />${score}</p>
      <p><strong>All-Time Record Holder</strong> &middot; Set December 21st, 2026<br />${score}</p>`));
    const { embeds: [embed] } = await runInfo("gauntlet");
    expect(embed.fields).toEqual([
      { name: "Daily Winner · Monday, December 21st", value: "Runner 30 with 100 wins" },
      { name: "All-Time Record Holder · Set December 21st, 2026", value: "Runner 30 with 100 wins" },
    ]);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: WINNERS_KEY,
      payload: { gauntlet: [
        { label: "Daily Winner", date: "Monday, December 21st", result: "Runner 30 with 100 wins" },
        { label: "All-Time Record Holder", date: "Set December 21st, 2026", result: "Runner 30 with 100 wins" },
      ] },
    });
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
    expect(storageMocks.incrementLeaderboardHistory).not.toHaveBeenCalled();
  });

  it.each([
    ["after ten minutes", "2026-12-22T04:50:00Z", "2026-12-22T04:40:00Z"],
    ["at TPPC midnight", "2026-12-22T05:00:00Z", "2026-12-22T04:59:00Z"],
  ])("refreshes Winner's Circle %s and preserves tied names", async (_, now, cachedAt) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      payload: { gauntlet: [{ label: "Daily Winner", date: "Sunday, December 20th", result: "Old score" }] },
      updatedAt: Date.parse(cachedAt),
    });
    rpgMocks.fetchPage.mockResolvedValueOnce(WINNERS_HTML);
    const { embeds: [embed] } = await runInfo("gauntlet");
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(WINNERS_URL);
    expect(embed.fields[0]).toEqual({
      name: "Daily Winner · Monday, December 21st", value: "Ash and Red with 100 wins",
    });
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
  });

  it("skips caching a Winner's Circle request that spans TPPC midnight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T04:59:59Z"));
    rpgMocks.fetchPage.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-12-22T05:00:01Z"));
      return WINNERS_HTML;
    });
    expect((await runInfo("gauntlet")).embeds[0].url).toBe(WINNERS_URL);
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it.each([
    ["Sunday, December 20th", "Ash with 70 wins"],
    ["", "No winner yet"],
  ])("preserves the published Gauntlet date %s and result %s", async (date, result) => {
    rpgMocks.fetchPage.mockResolvedValueOnce(winnerCard("Battle Gauntlet", `
      <p><strong>Daily Winner</strong>${date ? " &middot; " + date : ""}<br />${result}</p>
      <p><strong>All-Time Record Holder</strong><br />Green with 120 wins</p>`));
    const { embeds: [embed] } = await runInfo("gauntlet");
    expect(embed.fields).toEqual([
      { name: date ? `Daily Winner · ${date}` : "Daily Winner", value: result },
      { name: "All-Time Record Holder", value: "Green with 120 wins" },
    ]);
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
    expect(storageMocks.incrementLeaderboardHistory).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing card", WINNERS_HTML.replace("Battle Gauntlet", "Other Contest")],
    ["a missing score", winnerCard("Battle Gauntlet", "<p><strong>Daily Winner</strong><br /></p>")],
    ["a login page", '<form action="/login.php"><input name="LoginID"></form>'],
  ])("reports %s without saving an invalid Winner's Circle snapshot", async (_, html) => {
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    expect(await runInfo("gauntlet")).toContain("Unable to load");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
    expect(storageMocks.recordDatedWinners).not.toHaveBeenCalled();
  });

  it("retires ssanne without redirecting to the Gauntlet", async () => {
    const reply = await runInfo("ssanne");
    expect(reply).toContain("Usage");
    expect(reply).not.toContain("ssanne");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    expect(storageMocks.getLeaderboard).not.toHaveBeenCalled();
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("registers !info as an alias", async () => {
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);

    const call = register.calls.find((c) => c.name === "!rpginfo");
    expect(call?.opts?.aliases || []).toContain("!info");
  });

  const swapAliases = ["swap", "swaps", "isswap", "secretswap", "issecretswap", "isss", "ss"];
  it.each(swapAliases)("shows plain usage for !info %s without a Pokémon", async (rest) => {
    expect(await runInfo(rest)).toBe("Usage: `!info swap <pokemon>`");
  });

  it("shows swap status and acquisition details without a repeated summary", async () => {
    fsMocks.readFile.mockImplementation((filePath) => {
      if (String(filePath).includes("swap_status.json")) {
        return Promise.resolve(JSON.stringify(TEST_SWAP_DB));
      }
      return Promise.resolve(JSON.stringify({ base_by_name: {} }));
    });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "swap pikachu" });

    const payload = message.reply.mock.calls[0][0];
    expect(payload.embeds[0]).toMatchObject({
      title: "🔄 Secret Swap",
      fields: [
        { name: "Matched Pokémon", value: "Pikachu", inline: true },
        { name: "Current Secret Swap status", value: "**Available**", inline: true },
        { name: "Other acquisition and history", value: "• this pokemon is obtainable via Victory Path map" },
      ],
    });
    expect(payload.embeds[0]).not.toHaveProperty("description");
    expect(payload).not.toHaveProperty("components");
    expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it.each(swapAliases)("shows swap results without buttons for !info %s pikachu", async (alias) => {
    fsMocks.readFile.mockImplementation((filePath) => {
      if (String(filePath).includes("swap_status.json")) {
        return Promise.resolve(JSON.stringify(TEST_SWAP_DB));
      }
      return Promise.resolve(JSON.stringify({ base_by_name: {} }));
    });

    const reply = await runInfo(`${alias} pikachu`);
    expect(reply).not.toHaveProperty("components");
    const [embed] = reply.embeds;
    expect(embed).not.toHaveProperty("description");
    expect(embed.fields).toContainEqual({ name: "Matched Pokémon", value: "Pikachu", inline: true });
    expect(embed.fields).toContainEqual({ name: "Other acquisition and history", value: "• this pokemon is obtainable via Victory Path map" });
  });

  it("returns former-swap footnote when not currently swappable", async () => {
    fsMocks.readFile.mockImplementation((filePath) => {
      if (String(filePath).includes("swap_status.json")) {
        return Promise.resolve(JSON.stringify(TEST_SWAP_DB));
      }
      return Promise.resolve(JSON.stringify({ base_by_name: {} }));
    });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "swap Absol" });

    const reply = message.reply.mock.calls[0][0];
    expect(reply).not.toHaveProperty("components");
    const [embed] = reply.embeds;
    expect(embed).not.toHaveProperty("description");
    expect(embed.fields).toContainEqual({ name: "Matched Pokémon", value: "Absol", inline: true });
    expect(embed.fields).toContainEqual({ name: "Current Secret Swap status", value: "**Not available**", inline: true });
    expect(embed.fields).toContainEqual({ name: "Other acquisition and history", value: "• pokemon was formerly obtained via secret swap" });
  });

  it("returns unavailable message when swap data is missing", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fsMocks.readFile.mockImplementation((filePath) => {
        if (String(filePath).includes("swap_status.json")) {
          const err = new Error("no such file");
          err.code = "ENOENT";
          return Promise.reject(err);
        }
        return Promise.resolve(JSON.stringify({ base_by_name: {} }));
      });

      const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
      const register = makeRegister();
      registerRpgInfo(register);
      const handler = getHandler(register, "!rpginfo");

      const message = makeMessage();
      await handler({ message, rest: "swap Pikachu" });

      expect(message.reply).toHaveBeenCalledWith("❌ Swap status data is unavailable right now.");
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("shows de-duplicated aliases in help", async () => {
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "help" });

    const reply = message.reply.mock.calls[0][0];
    expect(reply).toContain("`!rpginfo gauntlet`");
    expect(reply).not.toContain("`!info safar`");
    for (const topic of ["safari", "speed", "speed tiers", "radio", "br"]) {
      expect(reply).toContain(`\`!info ${topic}\``);
    }
    expect(reply).not.toContain("ssanne");
    expect(reply).toContain("`!rpginfo tc eligible <pokemon>`");
    expect(reply).not.toContain("`!rpginfo tc iseligible <pokemon>`");
    expect(reply).toContain("`!info swap <pokemon>`");
    expect(reply).not.toContain("`!rpginfo swap <pokemon>`");
    expect(reply).toContain("`!rpginfo gym [count]`");
    expect(reply).not.toContain("`!rpginfo traininggyms [count]`");
  });

  const gymAliases = ["gym", "gyms", "traininggyms"];
  it.each(gymAliases)("lists top training gyms without buttons for !info %s", async (alias) => {
    fsMocks.readFile.mockImplementation((filePath) => {
      if (String(filePath).includes("training_gyms.json")) {
        return Promise.resolve(
          JSON.stringify({
            data: [
              { name: "GymA", number: 1, expDay: 100, expNight: 100, level: "100" },
              { name: "GymB", number: 2, expDay: 200, expNight: 200, level: "200" },
              { name: "GymC", number: 3, expDay: 150, expNight: 150, level: "150" },
              { name: "GymD", number: 4, expDay: 50, expNight: 50, level: "50" },
              { name: "GymE", number: 5, expDay: 25, expNight: 25, level: "25" },
              { name: "GymF", number: 6, expDay: 10, expNight: 10, level: "10" },
            ],
          })
        );
      }
      return Promise.resolve(JSON.stringify({ base_by_name: {} }));
    });

    const reply = await runInfo(alias);
    expect(reply.embeds[0].title).toBe("🏆 Training gym leaderboard");
    expect(reply).not.toHaveProperty("components");
    const description = reply.embeds[0].description;
    expect(description).toContain("GymB");
    expect(description).toContain("GymC");
    expect(description).toContain("GymA");
    expect(description.indexOf("GymB")).toBeLessThan(description.indexOf("GymC"));
    expect(description.indexOf("GymC")).toBeLessThan(description.indexOf("GymA"));
    expect(description).toContain("200 EXP/battle");
    expect(description).toContain("Trainer #2 · Lvl 200");
    expect(reply.embeds[0].footer.text).toContain("Top 5 training gyms");
    expect(reply.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it.each(gymAliases)("respects the count without buttons for !info %s 2", async (alias) => {
    fsMocks.readFile.mockImplementation((filePath) => {
      if (String(filePath).includes("training_gyms.json")) {
        return Promise.resolve(
          JSON.stringify({
            data: [
              { name: "GymA", number: 1, expDay: 100, expNight: 100 },
              { name: "GymB", number: 2, expDay: 200, expNight: 200 },
              { name: "GymC", number: 3, expDay: 150, expNight: 150 },
            ],
          })
        );
      }
      return Promise.resolve(JSON.stringify({ base_by_name: {} }));
    });

    const reply = await runInfo(`${alias} 2`);
    expect(reply).not.toHaveProperty("components");
    expect(reply.embeds[0].description).toContain("GymB");
    expect(reply.embeds[0].description).toContain("GymC");
    expect(reply.embeds[0].description).not.toContain("GymA");
    expect(reply.embeds[0].footer.text).toContain("Top 2 training gyms");
  });

  it.each([
    ["2026-12-12T17:00:00Z", "DAY", "DayGym", "1,234"],
    ["2026-12-12T00:00:00Z", "NIGHT", "NightGym", "5,678"],
  ])("preserves %s training-gym ordering and metadata in the embed", async (at, period, firstGym, exp) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    fsMocks.readFile.mockResolvedValue(JSON.stringify({ data: [
      { name: "DayGym", number: 123, expDay: 1234, expNight: 100, level: "1000" },
      { name: "NightGym", number: 456, expDay: 200, expNight: 5678, level: "2000" },
    ] }));
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");
    const message = makeMessage();
    await handler({ message, rest: "gyms 1" });

    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");
    const embed = message.reply.mock.lastCall[0].embeds[0];
    expect(embed.description).toContain(`🥇 ${firstGym}`);
    expect(embed.description).toContain(`${exp} EXP/battle`);
    expect(embed.description).toContain(period === "DAY" ? "Trainer #123 · Lvl 1000" : "Trainer #456 · Lvl 2000");
    expect(embed.footer.text).toBe(`TPPC ${period} · Top 1 training gym`);
  });

  it("reads v9 past winners without swallowing the rule or stripping form punctuation", async () => {
    rpgMocks.fetchPage.mockResolvedValueOnce(TC_HTML);
    const reply = await runInfo("trainingchallenge");
    expectButtons(reply, "Check Eligibility");
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(TC_URL);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: TC_KEY, payload: { list: TC_NAMES },
    });
    expect(reply.embeds[0].description).toEqual(TC_NAMES.join(", "));
  });

  it("uses the last v9 list entry for a variant's base-evolution check", async () => {
    rpgMocks.fetchPage.mockResolvedValueOnce(TC_HTML);
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: null })
      .mockResolvedValueOnce({ entry: { name: "Slaking" } });
    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "Slaking", variant: "golden" });
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ base_by_name: { slaking: "Slakoth" } }));
    const reply = await runInfo("training iseligible GoldenSlaking");
    expectButtons(reply, "Standings", "Restrictions", "Check Eligibility");
    const [embed] = reply.embeds;
    expect(embed.fields).toContainEqual({ name: "Base evolution", value: "Slakoth", inline: true });
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Ineligible**" });
  });

  it("still recognizes the older ineligible paragraph", async () => {
    rpgMocks.fetchPage.mockResolvedValueOnce("<p>Ineligible for the Training Challenge: Ralts, Mr. Mime</p>");
    const reply = await runInfo("tc");
    expect(reply.embeds[0].description).toEqual("Ralts, Mr. Mime");
  });

  it.each([
    '<form action="login.php">Login</form>',
    "<li><strong>Past winners:</strong> Results unavailable.</li>",
    "<li><strong>Past winners:</strong> Pokémon that won cannot be entered: .</li>",
  ])("rejects invalid restrictions without poisoning the cache (%s)", async html => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpgMocks.fetchPage.mockResolvedValueOnce(html);
    expect(await runInfo("tc")).toContain("Unable to load Training Challenge");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("invalidates a fresh list at Sunday's 9 AM Eastern reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T13:59:59Z"));
    storageMocks.getLeaderboard.mockResolvedValue({
      payload: { list: ["Ralts"] }, updatedAt: Date.now() - 60000,
    });
    rpgMocks.fetchPage.mockResolvedValueOnce(TC_HTML);
    expect((await runInfo("tc")).embeds[0].description).toBe("Ralts");
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-12-20T14:00:00Z"));
    expect((await runInfo("tc")).embeds[0].description).toBe(TC_NAMES.join(", "));
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(TC_URL);
  });

  it("refuses to cache an in-flight response from the previous challenge", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.setSystemTime(new Date("2026-12-20T13:59:59Z"));
    rpgMocks.fetchPage.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-12-20T14:00:01Z"));
      return TC_HTML;
    });
    expect(await runInfo("tc")).toContain("Unable to load Training Challenge");
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("retries a failed scheduled refresh after the Sunday reset, then reuses the week's list", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.setSystemTime(new Date("2026-07-05T12:50:00Z")); // Eastern daylight time, Sunday 8:50 AM
    storageMocks.getLeaderboard.mockResolvedValue({ payload: { list: ["Ralts"] }, updatedAt: Date.now() });
    rpgMocks.fetchPage.mockResolvedValueOnce("<p>Unavailable</p>").mockResolvedValueOnce(TC_HTML);
    const { registerScheduler } = await import("../../shared/scheduler_registry.js");
    const { registerRpgInfoScheduler } = await import("../../rpg/rpginfo.js");
    registerRpgInfoScheduler();
    registerScheduler.mock.calls.find(([key]) => key === "rpginfo_training_challenge")[1]();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(rpgMocks.fetchPage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rpgMocks.fetchPage).toHaveBeenCalledExactlyOnceWith(TC_URL);
    expect(storageMocks.upsertLeaderboard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(rpgMocks.fetchPage).toHaveBeenCalledTimes(2);
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledExactlyOnceWith({
      challenge: TC_KEY, payload: { list: TC_NAMES },
    });
  });

  it("returns the cached Training Challenge ineligible list", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Kangaskhan", "Diglett"] },
      updatedAt: Date.now(),
    });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc" });

    expect(message.reply.mock.calls[0][0].embeds[0]).toMatchObject({
      title: "🧤 Training Challenge restrictions",
      description: "Kangaskhan, Diglett",
      footer: { text: "2 ineligible Pokémon · Current Training Challenge" },
    });
  });

  it("rejects banned Pokemon for Training Challenge eligibility", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Kangaskhan"] },
      updatedAt: Date.now(),
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: { name: "Kangaskhan" }, suggestions: [] });
    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "Kangaskhan", variant: "" });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc iseligible Kangaskhan" });

    const embed = message.reply.mock.calls[0][0].embeds[0];
    expect(embed.description).toBe("**Kangaskhan** is ineligible for the current Training Challenge.");
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Ineligible**" });
  });

  it("paginates compact Training Challenge restrictions without splitting names", async () => {
    const list = Array.from({ length: 250 }, (_, index) => `Pokemon ${index + 1} with a lengthy name`);
    storageMocks.getLeaderboard.mockResolvedValue({
      challenge: "rpginfo:tc_ineligible",
      payload: { list },
      updatedAt: Date.now(),
    });
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const message = makeMessage();

    const payloads = [];
    for (let page = 1; page <= 10; page++) {
      message.challengePage = page;
      await getHandler(register, "!rpginfo")({ message, rest: "tc" });
      expect(message.reply).toHaveBeenCalledTimes(page);
      const payload = message.reply.mock.calls.at(-1)[0];
      payloads.push(payload);
      expectButtons(payload, "Check Eligibility", "Previous", "Next");
      const [previous, next] = payload.components.at(-1).components;
      expect(previous.disabled).toBe(page === 1);
      if (next.disabled) break;
      expect(next.custom_id).toBe(`lb_nav:tc:restrictions:u${message.author.id}:p${page + 1}`);
    }
    expect(payloads.length).toBeGreaterThan(1);
    const descriptions = payloads.map((payload) => payload.embeds[0].description);
    for (const name of list) expect(descriptions.some((description) => description.includes(name))).toBe(true);
    expect(descriptions.flatMap((description) => description.split(", "))).toEqual(list);
    for (const [index, payload] of payloads.entries()) {
      expect(payload.embeds[0].description.length).toBeLessThanOrEqual(4096);
      expect(payload.embeds[0].description).not.toContain("\n");
      expect(payload.embeds[0].footer.text).toContain("250 ineligible Pokémon · Current Training Challenge");
      expect(payload.embeds[0].footer.text).toContain(`Page ${index + 1}/${payloads.length}`);
      expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
    }
  });

  it("shows the banned base evolution when checking an evolved Pokemon", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Ralts"] },
      updatedAt: Date.now(),
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: { name: "Gallade" }, suggestions: [] });
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ base_by_name: { gallade: "Ralts" } }));
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const message = makeMessage();

    await getHandler(register, "!rpginfo")({ message, rest: "tc eligible Gallade" });

    const embed = message.reply.mock.calls[0][0].embeds[0];
    expect(embed.fields).toContainEqual({ name: "Pokémon", value: "Gallade", inline: true });
    expect(embed.fields).toContainEqual({ name: "Base evolution", value: "Ralts", inline: true });
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Ineligible**" });
    expect(embed.description).toBe("**Ralts** is ineligible for the current Training Challenge.");
  });

  it("offers did you mean buttons for Training Challenge eligibility", async () => {
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({
      entry: null,
      suggestions: ["Alakazam"],
    });
    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "alakazammm", variant: "" });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc eligible alakazammm" });

    const replyArg = message.reply.mock.calls[0][0];
    expect(replyArg.content).toContain("Did you mean");
    const button = replyArg.components[0].components[0];
    const customId =
      button.data?.customId ||
      button.data?.custom_id ||
      button.customId ||
      button.custom_id;
    expect(customId).toContain("rpginfo_retry:");
    expect(customId).toContain("tc%20eligible%20Alakazam");
  });

  it("rejects non-base evolutions for Training Challenge eligibility", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Diglett"] },
      updatedAt: Date.now(),
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: { name: "Gallade" }, suggestions: [] });
    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "Gallade", variant: "" });
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ base_by_name: { gallade: "Ralts", ralts: "Ralts" } })
    );

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc eligible Gallade" });

    const embed = message.reply.mock.calls[0][0].embeds[0];
    expect(embed.fields).toContainEqual({ name: "Pokémon", value: "Gallade", inline: true });
    expect(embed.fields).toContainEqual({ name: "Base evolution", value: "Ralts", inline: true });
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Might be eligible**" });
    expect(embed.description).toContain("if it either evolves through the Pokemon Center, or is a basic pokemon that does not evolve");
  });

  it("accepts base evolutions for Training Challenge eligibility", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Diglett"] },
      updatedAt: Date.now(),
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: { name: "Ralts" }, suggestions: [] });
    pokedexMocks.parsePokemonQuery.mockReturnValue({ base: "Ralts", variant: "" });
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ base_by_name: { ralts: "Ralts" } })
    );

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc iseligible Ralts" });

    const embed = message.reply.mock.calls[0][0].embeds[0];
    expect(embed.fields).toContainEqual({ name: "Pokémon", value: "Ralts", inline: true });
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Might be eligible**" });
    expect(embed.fields.some((field) => field.name === "Base evolution")).toBe(false);
    expect(embed.description).toContain("if it either evolves through the Pokemon Center, or is a basic pokemon that does not evolve");
  });

  it("does not treat leading s/d/g as a variant when the pokemon exists", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: ["Diglett"] },
      updatedAt: Date.now(),
    });
    pokedexMocks.findPokedexEntry.mockResolvedValueOnce({ entry: { name: "Slaking" }, suggestions: [] });
    fsMocks.readFile.mockResolvedValueOnce(
      JSON.stringify({ base_by_name: { slaking: "Slakoth", slakoth: "Slakoth" } })
    );
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list: [] },
      updatedAt: Date.now(),
    });

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "tc eligible slaking" });

    expect(pokedexMocks.parsePokemonQuery).not.toHaveBeenCalled();
    const embed = message.reply.mock.calls[0][0].embeds[0];
    expect(embed.fields).toContainEqual({ name: "Pokémon", value: "Slaking", inline: true });
    expect(embed.fields).toContainEqual({ name: "Base evolution", value: "Slakoth", inline: true });
    expect(embed.fields).toContainEqual({ name: "Eligibility", value: "**Might be eligible**" });
  });

  it("maps rpginfo did you mean buttons back to the command", async () => {
    const { handleRpgInfoInteraction } = await import("../../rpg/rpginfo.js");

    const interaction = {
      isButton: () => true,
      customId: "rpginfo_retry:tc%20eligible%20Alakazam",
      update: vi.fn(async () => ({})),
      deferUpdate: vi.fn(async () => ({})),
      message: { components: [] },
    };

    const res = await handleRpgInfoInteraction(interaction);
    expect(res).toEqual({ cmd: "!rpginfo", rest: "tc eligible Alakazam" });
  });
});
