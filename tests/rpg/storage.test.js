import { describe, it, expect, vi, afterEach } from "vitest";

async function loadStorage({ rows = [], executeImpl } = {}) {
  vi.resetModules();

  const execute = vi.fn(executeImpl ?? (async () => [rows]));
  const getDb = vi.fn(() => ({ execute }));
  vi.doMock("../../db.js", () => ({ getDb }));

  const mod = await import("../../rpg/storage.js");
  return { ...mod, execute, getDb };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("rpg/storage", () => {
  it("upsertLeaderboard persists payload JSON", async () => {
    const { upsertLeaderboard, execute } = await loadStorage();

    await upsertLeaderboard({ challenge: "speedtower", payload: { top: 5 } });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_leaderboards"),
      ["speedtower", JSON.stringify({ top: 5 })]
    );
  });

  it("upsertLeaderboard defaults to empty payload", async () => {
    const { upsertLeaderboard, execute } = await loadStorage();

    await upsertLeaderboard({ challenge: "safarizone" });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_leaderboards"),
      ["safarizone", "{}"]
    );
  });

  it("getLeaderboard returns null when missing", async () => {
    const { getLeaderboard } = await loadStorage({ rows: [] });

    const result = await getLeaderboard({ challenge: "tc" });

    expect(result).toBeNull();
  });

  it("reads Speed Tower's pre-reset timestamp as an absolute instant across time zones", async () => {
    const updatedAt = Date.parse("2026-12-21T23:54:29-05:00");
    const { getLeaderboard, execute } = await loadStorage({
      rows: [{ challenge: "speedtower", payload: "{\"count\":5}", updated_at_ms: String(updatedAt) }],
    });

    const result = await getLeaderboard({ challenge: "speedtower" });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UNIX_TIMESTAMP(updated_at) * 1000 AS updated_at_ms"),
      ["speedtower"]
    );
    expect(result).toEqual({
      challenge: "speedtower",
      payload: { count: 5 },
      updatedAt: Date.parse("2026-12-22T04:54:29Z"),
    });
  });

  it("getLeaderboard tolerates invalid JSON payload", async () => {
    const { getLeaderboard } = await loadStorage({
      rows: [{ challenge: "tc", payload: "not-json", updated_at_ms: null }],
    });

    const result = await getLeaderboard({ challenge: "tc" });

    expect(result).toEqual({
      challenge: "tc",
      payload: null,
      updatedAt: null,
    });
  });

  it("upsertPokedexEntry persists payload JSON", async () => {
    const { upsertPokedexEntry, execute } = await loadStorage();

    await upsertPokedexEntry({ entryKey: "pokedex:001-0", payload: { title: "Bulbasaur" } });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_pokedex"),
      ["pokedex:001-0", JSON.stringify({ title: "Bulbasaur" })]
    );
  });

  it("upsertPokedexEntry strips gender symbols from JSON payload", async () => {
    const { upsertPokedexEntry, execute } = await loadStorage();

    await upsertPokedexEntry({
      entryKey: "pokedex:002-0",
      payload: { sprites: { "normal ♂": "url", "normal ♀": "url2" } },
    });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_pokedex"),
      ["pokedex:002-0", "{\"sprites\":{\"normal M\":\"url\",\"normal F\":\"url2\"}}"]
    );
  });

  it("getPokedexEntry returns parsed payload and database epoch milliseconds", async () => {
    const updatedAt = Date.parse("2025-01-01T00:00:00.000Z");
    const { getPokedexEntry, execute } = await loadStorage({
      rows: [{ entry_key: "pokedex:001-0", payload: "{\"title\":\"Bulbasaur\"}", updated_at_ms: updatedAt }],
    });

    const result = await getPokedexEntry({ entryKey: "pokedex:001-0" });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("UNIX_TIMESTAMP(updated_at) * 1000 AS updated_at_ms"),
      ["pokedex:001-0"]
    );
    expect(result).toEqual({
      entryKey: "pokedex:001-0",
      payload: { title: "Bulbasaur" },
      updatedAt,
    });
  });

  it("incrementLeaderboardHistory upserts win counts", async () => {
    const { incrementLeaderboardHistory, execute } = await loadStorage();

    await incrementLeaderboardHistory({ challenge: "gauntlet", trainerId: "123" });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_leaderboard_history"),
      ["v9:gauntlet", "123", null]
    );
  });

  it("incrementLeaderboardHistory falls back to trainer name", async () => {
    const { incrementLeaderboardHistory, execute } = await loadStorage();

    await incrementLeaderboardHistory({
      challenge: "gauntlet",
      trainerId: "",
      trainerName: "Ceci and Hailey",
    });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_leaderboard_history"),
      ["v9:gauntlet", "Ceci and Hailey", "Ceci and Hailey"]
    );
  });

  describe("dated challenge results", () => {
    const date = "2026-12-20";
    const winners = [
      { trainerId: "123", trainerName: "Ace" },
      { trainerId: "456", trainerName: "Bird" },
      { trainerId: " 123 ", trainerName: "Ace" },
    ];

    async function setup(lastDate) {
      const { recordDatedWinners, getDb } = await loadStorage();
      const connection = {
        beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(async () => {}), release: vi.fn(),
        execute: vi.fn(async (sql, args) => {
          if (sql.includes("FOR UPDATE")) return [[{ payload: JSON.stringify({ date: lastDate }) }]];
          if (sql.startsWith("UPDATE rpg_leaderboards")) lastDate = JSON.parse(args[0]).date;
          return [{}];
        }),
      };
      getDb.mockReturnValue({ getConnection: async () => connection });
      return { recordDatedWinners, getDb, connection };
    }

    it("records Sunday TC results once per week with a separate marker", async () => {
      const { recordDatedWinners, connection } = await setup();
      expect(await recordDatedWinners("tc", { date, winners })).toBe(true);
      expect(await recordDatedWinners("tc", { date, winners })).toBe(false);
      expect(await recordDatedWinners("tc", { date: "2026-12-27", winners })).toBe(true);
      expect(connection.execute).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE"), ["v9:tc:last_day"]);
      const writes = connection.execute.mock.calls.filter(([sql]) => sql.includes("INSERT INTO rpg_leaderboard_history"));
      expect(writes.map(([, args]) => args)).toEqual([
        ["v9:tc", "123", "Ace"], ["v9:tc", "456", "Bird"], ["v9:tc", "123", "Ace"], ["v9:tc", "456", "Bird"],
      ]);
    });

    it("locks the marker, counts each tied trainer once and skips duplicate or older results", async () => {
      const { recordDatedWinners, connection } = await setup();
      expect(await recordDatedWinners("gauntlet", { date, winners })).toBe(true);
      expect(connection.execute.mock.calls).toEqual([
        [expect.stringContaining("INSERT INTO rpg_leaderboards"), ["v9:gauntlet:last_day"]],
        [expect.stringContaining("FOR UPDATE"), ["v9:gauntlet:last_day"]],
        [expect.stringContaining("INSERT INTO rpg_leaderboard_history"), ["v9:gauntlet", "123", "Ace"]],
        [expect.stringContaining("INSERT INTO rpg_leaderboard_history"), ["v9:gauntlet", "456", "Bird"]],
        [expect.stringContaining("UPDATE rpg_leaderboards"), [JSON.stringify({ date }), "v9:gauntlet:last_day"]],
      ]);
      expect(connection.beginTransaction).toHaveBeenCalledBefore(connection.execute);
      expect(connection.commit).toHaveBeenCalledBefore(connection.release);
      expect(await recordDatedWinners("gauntlet", { date, winners })).toBe(false);
      expect(await recordDatedWinners("gauntlet", { date: "2026-12-19", winners })).toBe(false);
      expect(connection.execute).toHaveBeenCalledTimes(9);
      expect(connection.release).toHaveBeenCalledTimes(3);
    });

    it("rolls back a failed tie and permits a retry", async () => {
      const { recordDatedWinners, connection } = await setup("2026-12-19");
      const execute = connection.execute.getMockImplementation();
      connection.execute.mockImplementationOnce(execute).mockImplementationOnce(execute)
        .mockImplementationOnce(execute).mockRejectedValueOnce(new Error("write failed"));
      await expect(recordDatedWinners("gauntlet", { date, winners })).rejects.toThrow("write failed");
      expect(connection.commit).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledBefore(connection.release);
      expect(await recordDatedWinners("gauntlet", { date, winners })).toBe(true);
      expect(connection.commit).toHaveBeenCalledOnce();
      expect(connection.release).toHaveBeenCalledTimes(2);
    });

    it.each(["roulette", "roulette_weekly", "speedtower", "safarizone"])(
      "keeps %s titles and retry markers separate from v8, including trainers without profile links", async challenge => {
        const { recordDatedWinners, connection } = await setup();
        const entries = [...winners, { trainerName: "No link", trainerId: null }];
        expect(await recordDatedWinners(challenge, { date, winners: entries })).toBe(true);
        expect(await recordDatedWinners(challenge, { date, winners: entries })).toBe(false);
        expect(connection.execute).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE"), [`v9:${challenge}:last_day`]);
        const writes = connection.execute.mock.calls.filter(([sql]) => sql.includes("INSERT INTO rpg_leaderboard_history"));
        expect(writes.map(([, args]) => args)).toEqual([
          [`v9:${challenge}`, "123", "Ace"], [`v9:${challenge}`, "456", "Bird"], [`v9:${challenge}`, "No link", "No link"],
        ]);
      }
    );

    it("never advances the date for empty or invalid results", async () => {
      const { recordDatedWinners, getDb } = await setup();
      expect(await recordDatedWinners("gauntlet", { date, winners: [] })).toBe(false);
      await expect(recordDatedWinners("gauntlet", { date: "2026-02-30", winners })).rejects.toThrow("YYYY-MM-DD");
      await expect(recordDatedWinners("gauntlet", { date, winners: [...winners, { trainerId: "" }] })).rejects.toThrow("ID");
      expect(getDb).not.toHaveBeenCalled();
    });
  });

  it.each(["gauntlet", "tc", "roulette", "roulette_weekly", "speedtower", "safarizone"])(
    "reads only v9 history for %s", async challenge => {
      const rows = [
        { trainer_id: "1", trainer_name: "Ace", wins: 3 },
        { trainer_id: "2", wins: 1 },
      ];
      const { getLeaderboardHistoryTop, execute } = await loadStorage({ rows });

      const result = await getLeaderboardHistoryTop({ challenge, limit: 2 });

      expect(execute).toHaveBeenCalledWith(
        expect.stringContaining("FROM rpg_leaderboard_history"),
        [`v9:${challenge}`]
      );
      expect(result).toEqual(rows);
    }
  );
});
