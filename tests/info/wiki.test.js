import { describe, it, expect, vi } from "vitest";

const fsMocks = vi.hoisted(() => ({
  readFileSync: vi.fn(),
}));

vi.mock("node:fs", () => ({
  default: fsMocks,
  readFileSync: fsMocks.readFileSync,
}));

import { createWikiService, pokemonWikiUrl } from "../../info/wiki.js";

describe("wiki service", () => {
  it.each([
    ["Bulbasaur", "Bulbasaur"],
    ["Arceus (Ice)", "Arceus"],
    ["Aegislash (Blade)", "Aegislash"],
    ["Meowth (Galar)", "Meowth"],
    ["UnownZ", "Unown"],
    ["Unown!", "Unown"],
    ["Unown?", "Unown"],
    ["Mime Jr.", "Mime_Jr"],
    ["MrMime", "MrMime"],
    ["NidoranF", "NidoranF"],
    ["NidoranM", "NidoranM"],
    ["Type: Null", "Type%3A_Null"],
    ["Farfetch'd", "Farfetch'd"],
    ["Flabébé", "Flab%C3%A9b%C3%A9"],
  ])("links %s to its species page", (name, slug) => {
    expect(pokemonWikiUrl(name)).toBe(`https://wiki.tppc.info/${slug}`);
  });

  it("generates links for future entries without reading the static title index", () => {
    expect(pokemonWikiUrl("Futuremon (New Region) (New Form)")).toBe("https://wiki.tppc.info/Futuremon");
    expect(fsMocks.readFileSync).not.toHaveBeenCalled();
  });

  it("does not create a homepage link for a missing name", () => {
    expect(pokemonWikiUrl("  ")).toBeNull();
    expect(pokemonWikiUrl(null)).toBeNull();
  });

  it("searches titles and returns wiki urls", () => {
    fsMocks.readFileSync.mockReturnValueOnce(
      JSON.stringify(["Pokemon", "Pokemon Battle", "Trading", "PokeMart"])
    );

    const wiki = createWikiService({ maxResults: 5, titlesPath: "ignored.json" });
    const results = wiki.search("pokemon");

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].title.toLowerCase()).toContain("pokemon");
    expect(results[0].url).toContain("https://wiki.tppc.info/");
  });

  it("prefers exact matches and shorter titles", () => {
    fsMocks.readFileSync.mockReturnValueOnce(
      JSON.stringify(["Pokemon Battle", "Pokemon", "Pokemon Center"])
    );

    const wiki = createWikiService({ maxResults: 3, titlesPath: "ignored.json" });
    const results = wiki.search("Pokemon");

    expect(results[0].title).toBe("Pokemon");
  });
});
