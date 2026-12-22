import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchPage: vi.fn(), getLeaderboard: vi.fn(), upsertLeaderboard: vi.fn() }));
vi.mock("../../rpg/storage.js", () => mocks);
vi.mock("../../rpg/rpg_client.js", () => ({ RpgClient: class { fetchPage = mocks.fetchPage; } }));
vi.mock("../../contests/custom_leaderboard.js", () => ({ fetchCustomLeaderboardForGuild: async () => null }));
vi.mock("../../shared/logger.js", () => ({ logger: { warn: vi.fn(), error: vi.fn(), serializeError: String } }));
vi.mock("../../shared/metrics.js", () => ({ metrics: { increment: vi.fn() } }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));

const url = "https://www.tppcrpg.net/ranks_individual.php";

function row(rank, name, pokemon, level = "5,000") {
  const id = 500000 + rank;
  return `<tr><td>${rank}</td><td><a href="/profile.php?id=${id}">${name}</a></td>
    <td>${pokemon}</td><td>${level}</td><td><a href="/battle.php?Battle=Trainer&Trainer=${id}">${id}</a></td></tr>`;
}

function page(rows, current = 1, total = 1) {
  const pager = `<div class="legacy-pager">Page ${current} of ${total}&nbsp;&nbsp;<strong>${current}</strong></div>`;
  return `${pager}<table class="content-table">
    <thead><tr><th>Rank</th><th>Trainer Name</th><th>Pok&eacute;mon</th><th>Level</th><th>Number</th></tr></thead>
    <tbody>${rows}</tbody></table>${pager}`;
}

let handler;
async function run(rest) {
  const message = { guildId: "guild", reply: vi.fn() };
  await handler({ message, rest });
  expect(message.reply).toHaveBeenCalledTimes(1);
  const [reply] = message.reply.mock.calls[0];
  return typeof reply === "string" ? reply : reply.embeds?.[0]?.description ?? reply.content;
}

describe("v9 individual Pokémon rankings", () => {
  beforeEach(async () => {
    vi.stubEnv("RPG_USERNAME", "test");
    vi.stubEnv("RPG_PASSWORD", "test");
    // Each test starts with a cold in-memory cache and the real Pokédex name map.
    vi.resetModules();
    const { registerLeaderboard } = await import("../../rpg/leaderboard.js");
    const register = vi.fn();
    registerLeaderboard(register);
    handler = register.mock.calls.find(([name]) => name === "!leaderboard")[1];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("fetches only the first overall page for a numeric limit", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(
      row(1, "Ash", "Charizard", "21,195") + row(2, "Red", "DarkUrsaluna") + row(3, "Blue", "ShinyWeavile"),
      1, 200
    ));
    const body = await run("poke 2");
    expect(body).toMatch(/Ash.*21,195.*Charizard.*500001/);
    expect(body).toContain("DarkUrsaluna");
    expect(body).not.toContain("ShinyWeavile");
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(url);
  });

  it.each(["poke 0", "pokemon Bulbasaur 21", "poke -1", "poke Mew 1.5"])("rejects invalid counts before fetching for %s", async rest => {
    expect(await run(rest)).toMatch(/1.*20/);
    expect(mocks.fetchPage).not.toHaveBeenCalled();
  });

  it("keeps the form ID for a multiword variant query", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(row(920, "Nova", "GoldenArceus (Dark)")));
    expect(await run("poke GoldenArceus (Dark) 1")).toMatch(/#920.*Nova.*GoldenArceus/);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(`${url}?p=1&f=493-2`);
  });

  it("refuses to cache a different form under the selected Pokédex key", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(row(920, "Nova", "GoldenArceus (Fighting)")));
    expect(await run("poke Arceus (Dark)")).toContain("Unable to load");
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it("allows a bare species label when the map names its default form", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(row(920, "Nova", "GoldenArceus")));
    expect(await run("poke GoldenArceus")).toMatch(/#920.*Nova.*GoldenArceus/);
    expect(mocks.fetchPage).toHaveBeenCalledExactlyOnceWith(`${url}?p=1&f=493-0`);
  });

  it("filters before limiting, preserves source ranks and reuses both pages for all variants", async () => {
    mocks.fetchPage
      .mockResolvedValueOnce(page(row(911, "Ivy", "DarkBulbasaur") + row(1003, "Oak", "GoldenBulbasaur"), 1, 2))
      .mockResolvedValueOnce(page(row(1599, "Leaf", "GoldenBulbasaur", "4,499") +
        row(1694, "Green", "GoldenBulbasaur") + row(9851, "Mint", "ShinyBulbasaur"), 2, 2));
    const golden = await run("Pokémon g.bulbasaur 2");
    expect(golden).toMatch(/#1003.*Oak.*GoldenBulbasaur/);
    expect(golden).toMatch(/#1599.*Leaf.*4,499/);
    expect(golden).not.toMatch(/Ivy|Green|Mint|🥇/);
    expect(await run("poke shiny bulbasaur 1")).toMatch(/#9851.*Mint/);
    expect(await run("pokemon Bulbasaur 1")).toMatch(/#911.*Ivy.*DarkBulbasaur/);
    expect(mocks.fetchPage.mock.calls.map(([path]) => path)).toEqual([
      `${url}?p=1&f=001-0`, `${url}?p=2&f=001-0`,
    ]);
    expect(mocks.upsertLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("distinguishes Swoobat from the explicit ShinyWoobat shortcut", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(row(9, "Sky", "Swoobat")))
      .mockResolvedValueOnce(page(row(10, "Cloud", "ShinyWoobat")));
    expect(await run("poke Swoobat")).toContain("Sky");
    expect(await run("poke s.woobat")).toContain("Cloud");
    expect(mocks.fetchPage.mock.calls.map(([path]) => path)).toEqual([
      `${url}?p=1&f=528-0`, `${url}?p=1&f=527-0`,
    ]);
  });

  it.each([
    ["a login screen", '<form action="/login.php"></form>'],
    ["a malformed row", page('<tr><td>9</td><td>Missing level</td></tr>', 2, 2)],
    ["a repeat of page one", page(row(1051, "Gold", "GoldenPikachu"), 1, 2)],
    ["a changed page count", page(row(1062, "Silver", "ShinyPikachu"), 2, 3)],
    ["a broken pager", page(row(1062, "Silver", "ShinyPikachu"), 2, 2).replaceAll("Page 2 of 2", "More")],
  ])("refuses to cache a partial result when the next page contains %s", async (_, second) => {
    const first = page(row(1051, "Gold", "GoldenPikachu"), 1, 2);
    mocks.fetchPage.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
      .mockResolvedValueOnce(first).mockResolvedValueOnce(page(row(1062, "Silver", "ShinyPikachu"), 2, 2));
    expect(await run("poke Pikachu")).toMatch(/unable|couldn.t|unavailable|try again|failed/i);
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
    expect(await run("poke Pikachu")).toContain("Silver");
    expect(mocks.fetchPage).toHaveBeenCalledTimes(4);
    expect(mocks.upsertLeaderboard).toHaveBeenCalledTimes(1);
  });

  it("stops before downloading the global leaderboard if TPPC ignores the species filter", async () => {
    mocks.fetchPage.mockResolvedValueOnce(page(row(1, "Ash", "Charizard") + row(2, "Ivy", "DarkUrsaluna"), 1, 200));
    expect(await run("poke Pikachu")).toContain("Unable to load");
    expect(mocks.fetchPage).toHaveBeenCalledTimes(1);
    expect(mocks.upsertLeaderboard).not.toHaveBeenCalled();
  });

  it.each([
    ["2026-12-21T09:59:00Z", "2026-12-21T10:01:00Z"],
    ["2026-07-21T08:59:00Z", "2026-07-21T09:01:00Z"],
  ])("expires memory and storage at the 5 AM TPPC snapshot after %s", async (before, after) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(before));
    mocks.getLeaderboard.mockResolvedValue({
      updatedAt: Date.now() - 60_000,
      payload: { rows: [{ rank: "15", trainer: "Ivy", pokemon: "Pikachu", level: "100" }], pageCount: 1 },
    });
    expect(await run("poke Pikachu")).toContain("Ivy");
    expect(mocks.fetchPage).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(after));
    mocks.fetchPage.mockResolvedValueOnce(page(row(13, "Ash", "Pikachu")));
    expect(await run("poke Pikachu")).toContain("Ash");
    expect(mocks.fetchPage).toHaveBeenCalledTimes(1);
  });
});
