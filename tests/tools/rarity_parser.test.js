import { describe, expect, it } from "vitest";
import { parseRarityHtml } from "../../tools/rarity_parser.js";

const HEADER = "<tr><th>Rank</th><th>Pok&eacute;mon</th><th>Male</th><th>Female</th><th>Genderless</th><th>Ungendered</th><th>Total</th></tr>";

function row(name = "Mew", counts = ["1", "0", "0", "83", "7", "90"]) {
  return `<tr>${[counts[0], name, ...counts.slice(1)].map((value) => `<td>${value}</td>`).join("")}</tr>`;
}

function page(rows = row(), { banner = "12-08-2026 06:30", header = HEADER } = {}) {
  return `<html><body><p>Last Updated: ${banner}</p><table>${header}${rows}</table></body></html>`;
}

describe("parseRarityHtml", () => {
  it("parses source counts and preserves the source banner without inventing a timezone", () => {
    const result = parseRarityHtml(page());
    expect(result.meta).toEqual({
      source: "https://www.tppcrpg.net/rarity.html",
      lastUpdatedText: "12-08-2026 06:30",
      count: 1,
    });
    expect(result.data.Mew).toEqual({ rank: 1, male: 0, female: 0, genderless: 83, ungendered: 7, total: 90 });
  });

  it("decodes entities, preserves forms and accepts properly grouped counts", () => {
    const result = parseRarityHtml(page(
      row("Flab&eacute;b&eacute; (Blue&nbsp;Flower)", ["1,234", "1,000", "200", "30", "4", "1,234"])
      + row("DarkExeggutor (Alola)", ["1", "1", "0", "0", "0", "1"]),
      { banner: "06-08-2026 06:30 EDT" }
    ));
    expect(result.meta).toMatchObject({ count: 2, lastUpdatedText: "06-08-2026 06:30 EDT" });
    expect(result.data["Flabébé (Blue Flower)"]).toEqual({ rank: 1234, male: 1000, female: 200, genderless: 30, ungendered: 4, total: 1234 });
    expect(result.data["DarkExeggutor (Alola)"].total).toBe(1);
  });

  it("handles markup within the banner and ignores unrelated tables", () => {
    const html = `<table><tr><td>Other content</td></tr></table>${page(row(), { banner: "<b>12-08-2026</b> 06:30 EST" })}`;
    expect(parseRarityHtml(html).meta.lastUpdatedText).toBe("12-08-2026 06:30 EST");
  });

  it.each(["", "yesterday", "2026-12-08 06:30", "12-08-2026 06:30 UTC", "12-08-2026"])(
    "rejects a missing or malformed update banner: %s",
    (banner) => expect(() => parseRarityHtml(page(row(), { banner }))).toThrow(/banner/)
  );

  it("rejects the wrong gender column order", () => {
    const header = HEADER.replace("<th>Genderless</th><th>Ungendered</th>", "<th>Ungendered</th><th>Genderless</th>");
    expect(() => parseRarityHtml(page(row(), { header }))).toThrow(/header/);
  });

  it("rejects an empty table", () => {
    expect(() => parseRarityHtml(page(""))).toThrow(/no Pokémon rows/);
  });

  it.each(["", "unknown", "1.5", "-1", "1,00", "9007199254740992"])(
    "rejects invalid numeric cells: %s",
    (value) => expect(() => parseRarityHtml(page(row("Mew", ["1", value, "0", "83", "7", "90"])))).toThrow(/count/)
  );

  it("rejects zero ranks and inconsistent totals", () => {
    expect(() => parseRarityHtml(page(row("Mew", ["0", "0", "0", "83", "7", "90"])))).toThrow(/rank/);
    expect(() => parseRarityHtml(page(row("Mew", ["1", "0", "0", "83", "7", "91"])))).toThrow(/total/);
  });

  it("rejects incomplete rows even when another row is valid", () => {
    expect(() => parseRarityHtml(page(`${row()}<tr><td>2</td><td>Pikachu</td><td>4</td></tr>`))).toThrow(/row/);
  });

  it("rejects unnamed and duplicate Pokémon rows", () => {
    expect(() => parseRarityHtml(page(row(" ")))).toThrow(/unnamed/);
    expect(() => parseRarityHtml(page(row() + row("mew")))).toThrow(/duplicate/);
  });
});
