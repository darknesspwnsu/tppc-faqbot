import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPokedex } from "../../rpg/pokedex.js";

const mocks = vi.hoisted(() => ({
  fetchPage: vi.fn(), getPokedexEntry: vi.fn(), upsertPokedexEntry: vi.fn(),
}));
vi.mock("../../rpg/storage.js", () => mocks);
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchPage = mocks.fetchPage; } }));

const graphics = "https://graphics.tppcrpg.net";
const entryUrl = (id, form = 0) => `https://www.tppcrpg.net/pokedex_entry.php?id=${id}&t=${form}`;

// v9 uses the same alt text for every variant. Genderless sprites have M in the
// filename but no gender in the caption. The caught-status icons are separate.
function page(id, name, stats, types, genders = "MF", form = 0) {
  const cells = values => values.map(value => `<td>${value}</td>`).join("");
  const variants = ["Normal", "Shiny", "Dark", "Golden"];
  const gallery = [...genders].flatMap(gender => {
    const suffix = { M: " &#9794;", F: " &#9792;", N: "" }[gender];
    const file = String(id).padStart(3, "0") + (gender === "N" ? "M" : gender) + (form ? `-${form}` : "");
    return variants.map(variant => `<figure><span class="poke-frame poke-frame--large">
      <img src="//graphics.tppcrpg.net/xy/${variant.toLowerCase()}/${file}.gif" alt="${name}">
      </span><figcaption>${variant}${suffix}</figcaption></figure>`);
  }).join("");
  return `<h1 class="stage-title">Pokédex Entry</h1>
    <div class="content-body"><h2 class="page-section-heading">#${id} - ${name}</h2>
    <div class="dex-entry"><div class="dex-entry-info">
      <table class="content-table"><thead><tr><th>Normal</th><th>Shiny</th><th>Dark</th><th>Golden</th></tr></thead>
        <tbody><tr>${'<td><img src="//graphics.tppcrpg.net/misc/ballX.gif" alt="Not Caught"></td>'.repeat(4)}</tr></tbody>
      </table>
      <table class="content-table">
        <thead><tr><th>HP</th><th>Attack</th><th>Defense</th></tr></thead>
        <tbody><tr>${cells(stats.slice(0, 3))}</tr></tbody>
        <thead><tr><th>Speed</th><th>Spec Attack</th><th>Spec Defense</th></tr></thead>
        <tbody><tr>${cells(stats.slice(3))}</tr></tbody>
      </table>
      <table class="content-table">
        <thead><tr><th>Type 1</th><th>Type 2</th><th>Group 1</th><th>Group 2</th></tr></thead>
        <tbody><tr>${cells(types)}</tr></tbody>
      </table>
    </div><div class="dex-gallery">${gallery}</div></div></div>`;
}

const handlers = new Map();
async function run(cmd, rest) {
  const message = { guildId: "guild", reply: vi.fn() };
  await handlers.get(cmd)({ message, cmd, rest });
  expect(message.reply).toHaveBeenCalledTimes(1);
  return message.reply.mock.calls[0][0];
}

describe("v9 Pokédex commands", () => {
  beforeEach(() => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
    const cache = new Map();
    mocks.getPokedexEntry.mockImplementation(async ({ entryKey }) => cache.get(entryKey));
    mocks.upsertPokedexEntry.mockImplementation(async ({ entryKey, payload }) => {
      // Mirror the storage layer's JSON round trip and gender-symbol conversion.
      const json = JSON.stringify(payload).replaceAll("♂", "M").replaceAll("♀", "F");
      cache.set(entryKey, { entryKey, payload: JSON.parse(json), updatedAt: Date.now() });
    });
    registerPokedex((name, handler, _help, { aliases = [] }) => {
      for (const command of [name, ...aliases]) handlers.set(command, handler);
    });
  });
  afterEach(() => {
    handlers.clear();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("shares one gallery across genders, variants, aliases and sprite libraries", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(1, "Bulbasaur", [45, 49, 49, 45, 65, 65], ["Grass", "Poison", "Monster", ""]));
    expect(await run("!sprite", "Bulbasaur")).toBe(`${graphics}/xy/normal/001M.gif`);
    expect(await run("!sprite", "GoldenBulbasaur F")).toBe(`${graphics}/xy/golden/001F.gif`);
    expect(await run("!gif", "s.bulbasaur hgss F")).toBe(`${graphics}/hgss/shiny/001F.gif`);
    expect(await run("!pokesprite", "Dark Bulbasaur M bw")).toBe(`${graphics}/blackwhite/dark/001M.gif`);
    expect(await run("!sprite", "#1")).toBe(`${graphics}/xy/normal/001M.gif`);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(entryUrl(1));
    expect(mocks.upsertPokedexEntry).toHaveBeenCalledTimes(1);
  });

  it("chooses the male default even if a female sprite is listed first", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(1, "Bulbasaur", [45, 49, 49, 45, 65, 65],
      ["Grass", "Poison", "Monster", ""], "FM"));
    expect(await run("!sprite", "Bulbasaur")).toBe(`${graphics}/xy/normal/001M.gif`);
    expect(await run("!sprite", "Bulbasaur F")).toBe(`${graphics}/xy/normal/001F.gif`);
    expect(mocks.fetchPage).toHaveBeenCalledTimes(1);
  });

  it("explains a gender fallback and keeps the listed sprite for a female-only species", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(113, "Chansey", [250, 5, 5, 50, 35, 105], ["Normal", "", "Fairy", ""], "F"));
    const reply = await run("!sprite", "GoldenChansey M");
    expect(reply).toContain(`${graphics}/xy/golden/113F.gif`);
    expect(reply).toMatch(/no male sprite/i);
  });

  it("does not substitute catch icons or another variant for a missing sprite", async () => {
    const valid = page(1, "Bulbasaur", [45, 49, 49, 45, 65, 65], ["Grass", "Poison", "Monster", ""]);
    const incomplete = valid.replaceAll(/xy\/golden\/001[MF]\.gif/g, "misc/ballX.gif");
    mocks.fetchPage.mockResolvedValueOnce(incomplete).mockResolvedValueOnce(incomplete).mockResolvedValueOnce(valid);
    expect(await run("!sprite", "GoldenBulbasaur")).toMatch(/no sprite/i);
    const { embeds: [card] } = await run("!dex", "GoldenBulbasaur");
    expect(card).not.toHaveProperty("thumbnail");
    expect(card).not.toHaveProperty("footer");
    expect(card.fields[0].value).toBe("45(+15)");
    expect(mocks.upsertPokedexEntry).not.toHaveBeenCalled();
    expect(await run("!sprite", "GoldenBulbasaur")).toBe(`${graphics}/xy/golden/001M.gif`);
  });

  it("retries a partial gallery if just the female image for one variant is missing", async () => {
    const valid = page(1, "Bulbasaur", [45, 49, 49, 45, 65, 65], ["Grass", "Poison", "Monster", ""]);
    const incomplete = valid.replace("xy/golden/001F.gif", "misc/ballX.gif");
    mocks.fetchPage.mockResolvedValueOnce(incomplete).mockResolvedValueOnce(valid);
    expect(await run("!sprite", "Bulbasaur")).toBe(`${graphics}/xy/normal/001M.gif`);
    expect(mocks.upsertPokedexEntry).not.toHaveBeenCalled();
    expect(await run("!sprite", "GoldenBulbasaur F")).toBe(`${graphics}/xy/golden/001F.gif`);
  });

  it.each([
    ["a login form", '<form action="/login.php"></form>'],
    ["another Pokédex entry", page(25, "Pikachu", [35, 55, 40, 90, 50, 50], ["Electric", "", "Ground", ""])],
  ])("keeps %s out of the cache and lets a retry recover", async (_, html) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchPage.mockResolvedValueOnce(html).mockResolvedValueOnce(
      page(1, "Bulbasaur", [45, 49, 49, 45, 65, 65], ["Grass", "Poison", "Monster", ""])
    );
    expect(await run("!stats", "Bulbasaur")).toMatch(/failed|unable/i);
    expect(mocks.upsertPokedexEntry).not.toHaveBeenCalled();
    expect((await run("!stats", "Bulbasaur")).embeds[0].thumbnail.url).toBe(`${graphics}/xy/normal/001M.gif`);
  });

  it("still shows Pikachu when the separate Pichu page fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.fetchPage
      .mockResolvedValueOnce(page(25, "Pikachu", [35, 55, 40, 90, 50, 50], ["Electric", "", "Ground", ""]))
      .mockRejectedValueOnce(new Error("Could not load Pichu"));
    const { embeds: [card] } = await run("!dex", "Pikachu");
    expect(card.title).toBe("#25 - Pikachu");
    expect(card.thumbnail.url).toBe(`${graphics}/xy/normal/025M.gif`);
    expect(card.fields.at(-1)).toMatchObject({ name: expect.stringContaining("Egg Time"), value: "Unknown" });
    expect(mocks.upsertPokedexEntry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Chansey", 113, "F", [250, 5, 5, 50, 35, 105], ["Normal", "", "Fairy", ""], "113F"],
    ["Magnemite", 81, "N", [25, 35, 70, 45, 95, 55], ["Electric", "Steel", "Mineral", ""], "081M"],
  ])("uses the only gender available for %s on fresh and cached results", async (name, id, gender, stats, types, file) => {
    mocks.fetchPage.mockResolvedValueOnce(page(id, name, stats, types, gender));
    expect(await run("!sprite", name)).toBe(`${graphics}/xy/normal/${file}.gif`);
    expect(await run("!sprite", `g.${name}`)).toBe(`${graphics}/xy/golden/${file}.gif`);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(entryUrl(id));
  });

  it("keeps Deoxys's Attack form in HGSS", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(386, "Deoxys (Attack)", [50, 180, 20, 150, 180, 20], ["Psychic", "", "", ""], "N", 1));
    expect(await run("!sprite", "Deoxys (Attack) hgss")).toBe(`${graphics}/hgss/normal/386M-1.gif`);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(entryUrl(386, 1));
  });

  it("keeps the Dark form separate from the Golden variant in Black/White", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(493, "Arceus (Dark)", [120, 120, 120, 120, 120, 120], ["Dark", "", "", ""], "N", 2));
    expect(await run("!sprite", "GoldenArceus (Dark) bw")).toBe(`${graphics}/blackwhite/golden/493M-2.gif`);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(entryUrl(493, 2));
  });

  it("uses the Mega X gallery for XY and explains the base form fallback in Black/White", async () => {
    mocks.fetchPage
      .mockResolvedValueOnce(page(6, "Charizard (Mega X)", [78, 130, 111, 100, 130, 85], ["Fire", "Dragon", "Monster", ""], "MF", 1))
      .mockResolvedValueOnce(page(6, "Charizard", [78, 84, 78, 100, 109, 85], ["Fire", "Flying", "Monster", ""]));
    expect(await run("!sprite", "Charizard (Mega X) F")).toBe(`${graphics}/xy/normal/006F-1.gif`);
    const fallback = await run("!sprite", "Charizard (Mega X) F blackwhite");
    expect(fallback).toContain(`${graphics}/blackwhite/normal/006F.gif`);
    expect(fallback).toMatch(/does not support forms|falling back/i);
    expect(mocks.fetchPage.mock.calls).toEqual([[entryUrl(6, 1)], [entryUrl(6)]]);
  });

  it("uses the entry heading, links and selected thumbnail with Pikachu's egg time based on Pichu", async () => {
    mocks.fetchPage
      .mockResolvedValueOnce(page(25, "Pikachu", [35, 55, 40, 90, 50, 50], ["Electric", "", "Ground", ""]))
      .mockResolvedValueOnce(page(172, "Pichu", [20, 40, 15, 60, 35, 35], ["Electric", "", "", ""]));
    const reply = await run("!dex", "ShinyPikachu");
    const embed = reply.embeds[0];
    expect(embed.title).toBe("#25 - Pikachu");
    expect(embed.url).toBe(entryUrl(25));
    expect(embed.thumbnail.url).toBe(`${graphics}/xy/shiny/025M.gif`);
    expect(reply.components[0].components[0].url).toBe("https://wiki.tppc.info/Pikachu");
    expect(embed.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Type", value: "Electric" }),
      expect.objectContaining({ name: "Egg Group", value: "Ground" }),
      { name: "Egg Time (Base: Pichu)", value: "01:42:30 (normal)\n00:51:00 (Power Plant)" },
    ]));
    expect(mocks.fetchPage.mock.calls).toEqual([[entryUrl(25)], [entryUrl(172)]]);
  });

  it("keeps variant bonuses out of the stat total and links the form to its species wiki", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(681, "Aegislash (Blade)", [60, 150, 50, 60, 150, 50],
      ["Steel", "Ghost", "Mineral", ""], "MF", 1));
    expect(await run("!sprite", "ShinyAegislash (Blade) F")).toBe(`${graphics}/xy/shiny/681F-1.gif`);
    const reply = await run("!stats", "DarkAegislash (Blade)");
    const embed = reply.embeds[0];
    expect(embed.title).toBe("#681 - DarkAegislash (Blade)");
    expect(embed.url).toBe(entryUrl(681, 1));
    expect(embed.thumbnail.url).toBe(`${graphics}/xy/dark/681M-1.gif`);
    expect(embed.fields.map(field => field.value)).toEqual([
      "60(+15/-4)", "150(+15/-4)", "50(+15/-4)", "150(+15/-4)", "50(+15/-4)", "60(+15/-4)", "**520**",
    ]);
    expect(reply.components[0].components[0].url).toBe("https://wiki.tppc.info/Aegislash");
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(entryUrl(681, 1));
  });
});
