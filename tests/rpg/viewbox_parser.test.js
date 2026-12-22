import { describe, it, expect } from "vitest";

import { __testables } from "../../rpg/viewbox.js";
import { parseTrainerBox } from "../../rpg/profile.js";

const { parseViewboxEntries, applyFilter, collapseEntries, buildSections } = __testables;

describe("rpg viewbox parsing", () => {
  const profile = `
    <h1 class="stage-title">Trainer #12,345 - Ace &amp; Co - Vault</h1>
    <div class="pokemon-profile-grid">Charizard ♂ (Level: 50)</div>
    <h2 class="page-section-heading">Full Pok&eacute;mon Box</h2>
    <ul class="profile-box-list">
      <li class="u">ShinyCorsola (Galar) &#9792; (Level: 125)</li>
      <li class="n">ShinyAmpharos (?) (Level: 204)</li>
      <li class="n">DarkAggron &#9794; (Level: 1,250)</li>
      <li class="u">GoldenDratini ♂ (Level: 4)</li>
      <li class="n">GoldenDratini ♂ (Level: 4)</li>
      <li class="y">Darkrai (Level: 100)</li>
      <li class="u">DarkDarkrai (Level: 101)</li>
      <li class="u">Zygarde (10%) (Level: 5)</li>
    </ul>
    <div class="profile-contact"><strong>Trainer Name:</strong>Wrong user</div>`;

  it("reads only the full v9 box and the trainer's own profile heading", () => {
    const { trainerName, entries } = parseTrainerBox(profile, 12345);
    expect(trainerName).toBe("Ace & Co - Vault");
    expect(entries).toHaveLength(8);
    expect(entries[0]).toEqual({ variant: "S", name: "ShinyCorsola (Galar)", gender: "♀", unknown: false, level: "125" });
    expect(entries[2]).toEqual({ variant: "D", name: "DarkAggron", gender: "♂", unknown: false, level: "1250" });
    expect(collapseEntries(entries).find(e => e.name === "GoldenDratini").count).toBe(2);
  });

  it.each([
    ["golden", ["GoldenDratini", "GoldenDratini"]],
    ["normal", ["Darkrai", "Zygarde (10%)"]],
    ["shiny", ["ShinyCorsola (Galar)", "ShinyAmpharos"]],
    ["dark", ["DarkAggron", "DarkDarkrai"]],
    ["shinydark", ["ShinyCorsola (Galar)", "ShinyAmpharos", "DarkAggron", "DarkDarkrai"]],
    ["l4", ["GoldenDratini", "GoldenDratini"]],
    ["unknown", ["ShinyAmpharos"]],
  ])("filters %s using Pokémon labels regardless of v9 row classes", (filter, names) => {
    expect(applyFilter(parseViewboxEntries(profile), filter).map(e => e.name)).toEqual(names);
  });

  it("distinguishes a valid empty box from an unreadable, mismatched or incomplete page", () => {
    expect(parseViewboxEntries('<ul class="profile-box-list"></ul>')).toEqual([]);
    expect(parseViewboxEntries('<ul class="profile-box-list"><li>No Pokémon found.</li></ul>')).toEqual([]);
    expect(() => parseTrainerBox('<form action="/login.php"></form>')).toThrow(/missing trainer box/i);
    expect(() => parseTrainerBox(profile, 99)).toThrow(/trainer ID/i);
    expect(() => parseTrainerBox(profile.replace("(Level: 125)", "level unavailable"))).toThrow(/level/i);
  });

  it("parses entries and collapses duplicates", () => {
    const html = `
      <ul id="allPoke">
        <li class="S ">ShinyBergmite &#9792; (Level: 125)</li>
        <li class="S ">ShinyBergmite &#9792; (Level: 125)</li>
        <li class="D u">DarkAbsol &#9792; (Level: 5)</li>
        <li class="N ">HootHoot (?) (Level: 5)</li>
      </ul>
    `;
    const entries = parseViewboxEntries(html);
    expect(entries).toHaveLength(4);
    const collapsed = collapseEntries(entries);
    const shiny = collapsed.find((e) => e.name === "ShinyBergmite");
    expect(shiny.count).toBe(2);
    expect(shiny.level).toBe("125");
  });

  it("filters by unknown and l4", () => {
    const html = `
      <ul id="allPoke">
        <li class="N ">HootHoot (?) (Level: 5)</li>
        <li class="N ">Abra &#9794; (Level: 4)</li>
        <li class="S ">ShinyAbra &#9794; (Level: 4)</li>
      </ul>
    `;
    const entries = parseViewboxEntries(html);
    expect(applyFilter(entries, "unknown")).toHaveLength(1);
    expect(applyFilter(entries, "l4")).toHaveLength(2);
  });

  it("builds sections for shiny/dark merge", () => {
    const html = `
      <ul id="allPoke">
        <li class="S ">ShinyAbra &#9794; (Level: 4)</li>
        <li class="D ">DarkAbra &#9794; (Level: 4)</li>
      </ul>
    `;
    const entries = collapseEntries(parseViewboxEntries(html));
    const sections = buildSections(entries, "shinydark");
    expect(sections[0].title).toBe("Shiny / Dark");
    expect(sections[0].lines.length).toBeGreaterThan(0);
  });
});
