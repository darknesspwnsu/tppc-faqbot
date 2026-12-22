import { describe, it, expect } from "vitest";

import { __testables } from "../../rpg/findmyid.js";

const { parseFindMyIdMatches } = __testables;

describe("rpg findmyid parsing", () => {
  it("keeps distinct v9 trainers in order even when the first name matches exactly", () => {
    const html = `
      <a href="/profile.php?id=999">Signed in trainer</a>
      <h2 class="trainer-search-heading">Searching Trainer Names For &quot;Ace&quot;</h2>
      <ul class="trainer-matches">
        <li><a href="/profile.php?id=1">Ace</a> (Trainer ID: 1)</li>
        <li><a href="/profile.php?id=1">Ace</a> (Trainer ID: 1)</li>
        <li><a href="profile.php?id=2">Ace   &amp; Co.</a> (Trainer ID: 2)</li>
        <li><a href="https://www.tppcrpg.net/profile.php?View=All&amp;id=3">Ace</a></li>
        <li><a href="/other.php?id=5">Wrong page</a></li>
        <li><a href="/profile.php?id=6invalid">Invalid ID</a></li>
        <li><a href="https://example.net/profile.php?id=7">External</a></li>
      </ul>
      <table class="m"><tr><td><a href="profile.php?id=8">Other table</a></td></tr></table>`;
    expect(parseFindMyIdMatches(html)).toEqual([
      { name: "Ace", id: "1" },
      { name: "Ace & Co.", id: "2" },
      { name: "Ace", id: "3" },
    ]);
  });

  it("treats a bare v9 search heading as an empty result and ignores unrelated links", () => {
    expect(parseFindMyIdMatches(`
      <h2 class="trainer-search-heading">Searching Trainer Names For &quot;Missing&quot;</h2>
      <table class="m"><tr><td><a href="/profile.php?id=1">Other trainer</a></td></tr></table>
    `)).toEqual([]);
  });

  it("reads a directly returned profile from its v9 title", () => {
    expect(parseFindMyIdMatches('<h1 class="stage-title">Trainer #123 - Ace - Vault</h1>'))
      .toEqual([{ name: "Ace - Vault", id: "123" }]);
  });

  it.each([
    '<form action="/login.php"><input name="LoginID"></form>',
    '<ul class="trainer-matches"><li><a href="/profile.php?id=x">Broken</a></li></ul>',
  ])("distinguishes an unreadable page from a legitimate no-match result", html => {
    expect(() => parseFindMyIdMatches(html)).toThrow();
  });

  it("extracts name/id pairs from the matches table", () => {
    const html = `
      <h3>Searching Trainer Names For "abaci"</h3>
      <table class="m">
        <thead><tr><th colspan="2">Trainer Matches</th></tr></thead>
        <tbody>
          <tr class="r0">
            <td class="center"><a href="profile.php?id=2594462">abacia</a> (Trainer ID: 2594462)</td>
            <td class="center"><a href="profile.php?id=3473840">Abacinate</a> (Trainer ID: 3473840)</td>
          </tr>
          <tr class="r1">
            <td class="center"><a href="profile.php?id=3486635">Abacination</a> (Trainer ID: 3486635)</td>
          </tr>
        </tbody>
      </table>
    `;
    expect(parseFindMyIdMatches(html)).toEqual([
      { name: "abacia", id: "2594462" },
      { name: "Abacinate", id: "3473840" },
      { name: "Abacination", id: "3486635" },
    ]);
  });

  it("returns empty array when no matches table exists", () => {
    expect(parseFindMyIdMatches("<div>No matches</div>")).toEqual([]);
  });
});
