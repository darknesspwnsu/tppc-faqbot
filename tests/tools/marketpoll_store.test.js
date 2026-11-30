import { beforeEach, describe, expect, it, vi } from "vitest";

const execute = vi.fn();
const getConnection = vi.fn();

vi.mock("../../db.js", () => ({
  getDb: () => ({ execute, getConnection }),
}));

import {
  listMarketPollSeedOverrides,
  upsertMarketPollSeedOverride,
  deleteMarketPollSeedOverride,
  countMarketPollSeedOverrides,
  insertMarketPollRun,
  listDueMarketPollRuns,
  iterateMarketPollExportPages,
} from "../../tools/marketpoll_store.js";

describe("marketpoll_store", () => {
  beforeEach(() => {
    execute.mockReset();
  });

  it("lists seed overrides with mapped fields", async () => {
    execute.mockResolvedValueOnce([
      [
        {
          asset_key: "GoldenAudino|F",
          seed_range: "5kx",
          is_provisional: 1,
          updated_by: "u1",
          created_at: "2026-01-01 00:00:00",
          updated_at: "2026-01-02 00:00:00",
        },
      ],
    ]);

    const rows = await listMarketPollSeedOverrides();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      assetKey: "GoldenAudino|F",
      seedRange: "5kx",
      isProvisional: true,
      updatedBy: "u1",
    });
    expect(rows[0].updatedAtMs).toBeGreaterThan(0);
  });

  it("upserts and deletes seed overrides", async () => {
    execute.mockResolvedValue([[], []]);
    await upsertMarketPollSeedOverride({
      assetKey: "GoldenAudino|F",
      seedRange: "5kx",
      isProvisional: false,
      updatedBy: "u1",
    });
    await deleteMarketPollSeedOverride({ assetKey: "GoldenAudino|F" });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][0]).toContain("INSERT INTO goldmarket_seed_overrides");
    expect(execute.mock.calls[1][0]).toContain("DELETE FROM goldmarket_seed_overrides");
  });

  it("returns seed override count signature fields", async () => {
    execute.mockResolvedValueOnce([
      [
        {
          total: 3,
          latest_updated_at: "2026-02-01 10:00:00",
        },
      ],
    ]);

    const out = await countMarketPollSeedOverrides();
    expect(out.total).toBe(3);
    expect(out.latestUpdatedAtMs).toBeGreaterThan(0);
  });

  it("persists score_mode on poll run inserts and maps it on reads", async () => {
    execute.mockResolvedValueOnce([{ insertId: 22 }]);
    const id = await insertMarketPollRun({
      guildId: "g1",
      channelId: "c1",
      messageId: "m1",
      pairKey: "a||b",
      leftAssetKeys: ["GoldenAudino|F"],
      rightAssetKeys: ["GoldenPichu|G"],
      scoreMode: "exhibition",
      startedAtMs: 1,
      endsAtMs: 2,
    });
    expect(id).toBe(22);
    expect(execute.mock.calls[0][0]).toContain("score_mode");
    expect(execute.mock.calls[0][1]).toContain("exhibition");

    execute.mockResolvedValueOnce([
      [
        {
          id: 1,
          guild_id: "g1",
          channel_id: "c1",
          message_id: "m2",
          pair_key: "a||b",
          left_asset_key: "GoldenAudino|F",
          left_assets_json: '["GoldenAudino|F"]',
          right_asset_key: "GoldenPichu|G",
          right_assets_json: '["GoldenPichu|G"]',
          score_mode: "exhibition",
          started_at_ms: 1,
          ends_at_ms: 2,
        },
      ],
    ]);

    const due = await listDueMarketPollRuns({ nowMs: 999, limit: 1 });
    expect(due).toHaveLength(1);
    expect(due[0].scoreMode).toBe("exhibition");
  });
});

describe("MarketPoll export snapshot", () => {
  let connection;
  beforeEach(() => {
    connection = {
      query: vi.fn().mockResolvedValue([[]]),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      destroy: vi.fn(),
    };
    getConnection.mockReset().mockResolvedValue(connection);
  });

  it("reads every raw row with the guild and exact previous ID on every page", async () => {
    const start = 9007199254740992n;
    const firstPage = Array.from({ length: 500 }, (_, i) => ({ id: String(start + BigInt(i)) }));
    const lastRow = { id: String(start + 500n), closed_at_ms: null, score_mode: "exhibition" };
    connection.query.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([firstPage]).mockResolvedValueOnce([[lastRow]]);
    const rows = [];
    for await (const page of iterateMarketPollExportPages({ guildId: "123" })) rows.push(...page);
    expect(rows).toEqual([...firstPage, lastRow]);
    const calls = connection.query.mock.calls;
    expect(calls.slice(0, 2)).toEqual([
      ["SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"],
      ["START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY"],
    ]);
    const reads = calls.slice(2);
    expect(reads.map(([, params]) => params)).toEqual([["123", "0", 500], ["123", firstPage.at(-1).id, 500]]);
    for (const [query] of reads) {
      expect(query.sql.replace(/\s+/g, " ")).toBe("SELECT * FROM goldmarket_poll_runs WHERE guild_id = ? AND id > CAST(? AS UNSIGNED) ORDER BY id ASC LIMIT ?");
      expect(query).toMatchObject({ supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
    }
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it("returns its pooled connection when the export stops consuming pages", async () => {
    connection.query.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[{ id: "1" }]]);
    const pages = iterateMarketPollExportPages({ guildId: "123" });
    expect((await pages.next()).done).toBe(false);
    await pages.return();
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it("uses the same inclusive-start, exclusive-end time filter for every page", async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({ id: String(index + 1) }));
    connection.query.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([firstPage]).mockResolvedValueOnce([[]]);
    const startMs = Date.parse("2026-11-01T04:00:00Z");
    const endExclusiveMs = Date.parse("2026-11-02T05:00:00Z");
    const pages = iterateMarketPollExportPages({ guildId: "123", startMs, endExclusiveMs });
    await pages.next();
    expect((await pages.next()).done).toBe(true);
    const reads = connection.query.mock.calls.slice(2);
    for (const [query] of reads) {
      expect(query.sql).toContain("guild_id = ? AND started_at_ms >= ? AND started_at_ms < ? AND id >");
    }
    expect(reads.map(([, values]) => values)).toEqual([
      ["123", startMs, endExclusiveMs, "0", 500],
      ["123", startMs, endExclusiveMs, "500", 500],
    ]);
  });

  it.each([{ startMs: NaN }, { endExclusiveMs: Infinity }, { startMs: 1.5 }, { startMs: 100, endExclusiveMs: 100 }])(
    "rejects invalid date bounds %o before acquiring a connection", async (bounds) => {
      const pages = iterateMarketPollExportPages({ guildId: "123", ...bounds });
      await expect(pages.next()).rejects.toThrow("MarketPoll export requires");
      expect(getConnection).not.toHaveBeenCalled();
    }
  );

  it("rolls back after a failed page read and discards an unusable connection", async () => {
    connection.query.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]).mockRejectedValueOnce(new Error("read failed"));
    connection.rollback.mockRejectedValueOnce(new Error("connection lost"));
    await expect(iterateMarketPollExportPages({ guildId: "123" }).next()).rejects.toThrow("connection lost");
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(connection.release).not.toHaveBeenCalled();
  });
});
