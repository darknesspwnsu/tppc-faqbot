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

  it("getLeaderboard returns parsed payload and timestamp", async () => {
    const updatedAt = "2025-01-01T00:00:00.000Z";
    const { getLeaderboard } = await loadStorage({
      rows: [{ challenge: "tc", payload: "{\"count\":5}", updated_at: updatedAt }],
    });

    const result = await getLeaderboard({ challenge: "tc" });

    expect(result).toEqual({
      challenge: "tc",
      payload: { count: 5 },
      updatedAt: new Date(updatedAt).getTime(),
    });
  });

  it("getLeaderboard tolerates invalid JSON payload", async () => {
    const { getLeaderboard } = await loadStorage({
      rows: [{ challenge: "tc", payload: "not-json", updated_at: null }],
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

  it("getPokedexEntry returns parsed payload and timestamp", async () => {
    const updatedAt = "2025-01-01T00:00:00.000Z";
    const { getPokedexEntry } = await loadStorage({
      rows: [{ entry_key: "pokedex:001-0", payload: "{\"title\":\"Bulbasaur\"}", updated_at: updatedAt }],
    });

    const result = await getPokedexEntry({ entryKey: "pokedex:001-0" });

    expect(result).toEqual({
      entryKey: "pokedex:001-0",
      payload: { title: "Bulbasaur" },
      updatedAt: new Date(updatedAt).getTime(),
    });
  });

  it("incrementLeaderboardHistory upserts win counts", async () => {
    const { incrementLeaderboardHistory, execute } = await loadStorage();

    await incrementLeaderboardHistory({ challenge: "gauntlet", trainerId: "123" });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO rpg_leaderboard_history"),
      ["gauntlet", "123", null]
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
      ["gauntlet", "Ceci and Hailey", "Ceci and Hailey"]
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
      const { recordGauntletDay, recordTrainingChallengeWeek, getDb } = await loadStorage();
      const connection = {
        beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(async () => {}), release: vi.fn(),
        execute: vi.fn(async (sql, args) => {
          if (sql.includes("FOR UPDATE")) return [[{ payload: JSON.stringify({ date: lastDate }) }]];
          if (sql.startsWith("UPDATE rpg_leaderboards")) lastDate = JSON.parse(args[0]).date;
          return [{}];
        }),
      };
      getDb.mockReturnValue({ getConnection: async () => connection });
      return { recordGauntletDay, recordTrainingChallengeWeek, getDb, connection };
    }

    it("records Sunday TC results once per week with a separate marker", async () => {
      const { recordTrainingChallengeWeek, connection } = await setup();
      expect(await recordTrainingChallengeWeek({ date, winners })).toBe(true);
      expect(await recordTrainingChallengeWeek({ date, winners })).toBe(false);
      expect(await recordTrainingChallengeWeek({ date: "2026-12-27", winners })).toBe(true);
      expect(connection.execute).toHaveBeenCalledWith(expect.stringContaining("FOR UPDATE"), ["tc:last_day"]);
      const writes = connection.execute.mock.calls.filter(([sql]) => sql.includes("INSERT INTO rpg_leaderboard_history"));
      expect(writes.map(([, args]) => args)).toEqual([
        ["tc", "123", "Ace"], ["tc", "456", "Bird"], ["tc", "123", "Ace"], ["tc", "456", "Bird"],
      ]);
    });

    it("locks the marker, counts each tied trainer once and skips duplicate or older results", async () => {
      const { recordGauntletDay, connection } = await setup();
      expect(await recordGauntletDay({ date, winners })).toBe(true);
      expect(connection.execute.mock.calls).toEqual([
        [expect.stringContaining("INSERT INTO rpg_leaderboards"), ["gauntlet:last_day"]],
        [expect.stringContaining("FOR UPDATE"), ["gauntlet:last_day"]],
        [expect.stringContaining("INSERT INTO rpg_leaderboard_history"), ["gauntlet", "123", "Ace"]],
        [expect.stringContaining("INSERT INTO rpg_leaderboard_history"), ["gauntlet", "456", "Bird"]],
        [expect.stringContaining("UPDATE rpg_leaderboards"), [JSON.stringify({ date }), "gauntlet:last_day"]],
      ]);
      expect(connection.beginTransaction).toHaveBeenCalledBefore(connection.execute);
      expect(connection.commit).toHaveBeenCalledBefore(connection.release);
      expect(await recordGauntletDay({ date, winners })).toBe(false);
      expect(await recordGauntletDay({ date: "2026-12-19", winners })).toBe(false);
      expect(connection.execute).toHaveBeenCalledTimes(9);
      expect(connection.release).toHaveBeenCalledTimes(3);
    });

    it("rolls back a failed tie and permits a retry", async () => {
      const { recordGauntletDay, connection } = await setup("2026-12-19");
      const execute = connection.execute.getMockImplementation();
      connection.execute.mockImplementationOnce(execute).mockImplementationOnce(execute)
        .mockImplementationOnce(execute).mockRejectedValueOnce(new Error("write failed"));
      await expect(recordGauntletDay({ date, winners })).rejects.toThrow("write failed");
      expect(connection.commit).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledBefore(connection.release);
      expect(await recordGauntletDay({ date, winners })).toBe(true);
      expect(connection.commit).toHaveBeenCalledOnce();
      expect(connection.release).toHaveBeenCalledTimes(2);
    });

    it("never advances the date for empty or invalid results", async () => {
      const { recordGauntletDay, getDb } = await setup();
      expect(await recordGauntletDay({ date, winners: [] })).toBe(false);
      await expect(recordGauntletDay({ date: "2026-02-30", winners })).rejects.toThrow("YYYY-MM-DD");
      await expect(recordGauntletDay({ date, winners: [...winners, { trainerId: "" }] })).rejects.toThrow("ID");
      expect(getDb).not.toHaveBeenCalled();
    });
  });

  it("getLeaderboardHistoryTop returns rows", async () => {
    const rows = [
      { trainer_id: "1", trainer_name: "Ace", wins: 3 },
      { trainer_id: "2", wins: 1 },
    ];
    const { getLeaderboardHistoryTop, execute } = await loadStorage({ rows });

    const result = await getLeaderboardHistoryTop({ challenge: "gauntlet", limit: 2 });

    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining("FROM rpg_leaderboard_history"),
      ["gauntlet"]
    );
    expect(result).toEqual(rows);
  });
});
