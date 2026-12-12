import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const storageMocks = vi.hoisted(() => ({
  getLeaderboard: vi.fn(),
  upsertLeaderboard: vi.fn(),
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
    reply: vi.fn(async () => ({})),
  };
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

  it("fetches SS Anne battle requirement", async () => {
    storageMocks.getLeaderboard.mockResolvedValueOnce(null);
    rpgMocks.fetchPage.mockResolvedValueOnce(
      "<p>win the SS Anne Endurance Battle</em> by more than 27,920 battles</p>"
    );

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "ssanne" });

    expect(message.reply).toHaveBeenCalledWith(
      "Number of battles required to win GoldenVolcanion: 27,921"
    );
    expect(storageMocks.upsertLeaderboard).toHaveBeenCalledWith({
      challenge: "rpginfo:ssanne",
      payload: { battles: 27921 },
    });
  });

  it("registers !info as an alias", async () => {
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);

    const call = register.calls.find((c) => c.name === "!rpginfo");
    expect(call?.opts?.aliases || []).toContain("!info");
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
    expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("accepts swap aliases (swap/isswap/secretswap/issecretswap/isss/ss)", async () => {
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

    const variants = ["swap", "isswap", "secretswap", "issecretswap", "isss", "ss"];
    for (const variant of variants) {
      const message = makeMessage();
      await handler({ message, rest: `${variant} pikachu` });
      const embed = message.reply.mock.calls[0][0].embeds[0];
      expect(embed).not.toHaveProperty("description");
      expect(embed.fields).toContainEqual({ name: "Matched Pokémon", value: "Pikachu", inline: true });
      expect(embed.fields).toContainEqual({ name: "Other acquisition and history", value: "• this pokemon is obtainable via Victory Path map" });
    }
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

    const embed = message.reply.mock.calls[0][0].embeds[0];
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
    expect(reply).toContain("`!rpginfo tc eligible <pokemon>`");
    expect(reply).not.toContain("`!rpginfo tc iseligible <pokemon>`");
    expect(reply).toContain("`!info swap <pokemon>`");
    expect(reply).not.toContain("`!rpginfo swap <pokemon>`");
    expect(reply).toContain("`!rpginfo gym [count]`");
    expect(reply).not.toContain("`!rpginfo traininggyms [count]`");
  });

  it("lists top training gyms", async () => {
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

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "traininggyms" });

    const reply = message.reply.mock.calls[0][0];
    expect(reply.embeds[0].title).toBe("🏆 Training gym leaderboard");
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

  it("supports a custom count for training gym aliases", async () => {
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

    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const handler = getHandler(register, "!rpginfo");

    const message = makeMessage();
    await handler({ message, rest: "gym 2" });

    const reply = message.reply.mock.calls[0][0];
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

    const embed = message.reply.mock.lastCall[0].embeds[0];
    expect(embed.description).toContain(`🥇 ${firstGym}`);
    expect(embed.description).toContain(`${exp} EXP/battle`);
    expect(embed.description).toContain(period === "DAY" ? "Trainer #123 · Lvl 1000" : "Trainer #456 · Lvl 2000");
    expect(embed.footer.text).toBe(`TPPC ${period} · Top 1 training gym`);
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
    storageMocks.getLeaderboard.mockResolvedValueOnce({
      challenge: "rpginfo:tc_ineligible",
      payload: { list },
      updatedAt: Date.now(),
    });
    const { registerRpgInfo } = await import("../../rpg/rpginfo.js");
    const register = makeRegister();
    registerRpgInfo(register);
    const message = makeMessage();

    await getHandler(register, "!rpginfo")({ message, rest: "tc" });

    const payloads = message.reply.mock.calls.map(([payload]) => payload);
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
