import { describe, expect, it } from "vitest";
import { buildMarketPollCsvParts, parseMarketPollExportDates } from "../../tools/marketpoll_export.js";

describe("MarketPoll export dates", () => {
  it("defaults to all history and rejects malformed dates, reversed ranges, and extra arguments", () => {
    expect(parseMarketPollExportDates([])).toEqual({ ok: true, range: {} });
    for (const args of [
      ["2026-02-29"], ["2026-11-00"], ["2026-1-1"], ["today"], ["2026-11-30T12:00:00Z"],
      ["2026-11-30", "2026-11-29"], ["2026-11-30", "2026-12-01", "2026-12-02"],
    ]) expect(parseMarketPollExportDates(args)).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it.each([
    ["2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
    ["2026-11-01", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
  ])("covers the full local day on %s across DST", (day, start, end) => {
    expect(parseMarketPollExportDates([day])).toEqual({
      ok: true, range: { startMs: Date.parse(start), endExclusiveMs: Date.parse(end) },
      label: `${day} (TPPC time)`,
    });
  });

  it("includes both ends of a multi-day range, including a valid leap day", () => {
    expect(parseMarketPollExportDates(["2024-02-29", "2024-03-10"])).toEqual({
      ok: true, label: "2024-02-29 through 2024-03-10 (TPPC time)",
      range: { startMs: Date.parse("2024-02-29T05:00:00Z"), endExclusiveMs: Date.parse("2024-03-11T04:00:00Z") },
    });
  });
});

async function collect(pages, options) {
  const parts = [];
  for await (const part of buildMarketPollCsvParts(pages, options)) parts.push(part);
  return parts;
}

const poll = {
  id: "18446744073709551615",
  guild_id: "1234567890123456789",
  channel_id: "2345678901234567890",
  message_id: "3456789012345678901",
  left_asset_key: "GoldenFlabébé|F",
  left_assets_json: '["GoldenFlabébé|F","GoldenOddish|M"]',
  right_assets_json: null,
  affects_score: 0, total_votes: 0, score_mode: "exhibition", result: "error",
  started_at_ms: "1780272000000", ends_at_ms: "1780275600000", closed_at_ms: null,
  created_at: "2026-06-01 00:00:00",
};

describe("MarketPoll CSV attachments", () => {
  it("preserves raw identifiers, timestamps, bundle text, and unfinalized polls", async () => {
    const [part] = await collect([[{ ...poll, extra_column: 'a,"b"\r\nc' }]]);
    expect(part.rowCount).toBe(1);
    const csv = part.attachment.toString("utf8");
    expect(csv).toContain('"extra_column"');
    expect(csv).toContain('"a,""b""\r\nc"');
    expect(csv).toContain('"18446744073709551615","1234567890123456789","2345678901234567890","3456789012345678901"');
    expect(csv).toContain('"[""GoldenFlabébé|F"",""GoldenOddish|M""]"');
    expect(csv).toContain('"1780272000000","1780275600000","","2026-06-01 00:00:00"');
    expect(csv).toContain('"open","2026-06-01T00:00:00.000Z","2026-06-01T01:00:00.000Z",""');
  });

  it("neutralizes spreadsheet formula text even after leading whitespace", async () => {
    const [part] = await collect([[{ left_asset_key: "  =1+2", right_asset_key: "@example" }]]);
    expect(part.attachment.toString()).toContain(`"'  =1+2"`);
    expect(part.attachment.toString()).toContain(`"'@example"`);
  });

  it("splits exactly at UTF-8 byte boundaries with headers and all original rows in order", async () => {
    const [one] = await collect([[poll]]);
    const header = one.attachment.toString().split("\r\n")[0];
    const maxBytes = one.attachment.length;
    async function* pages() {
      yield [poll, { ...poll, id: "2" }];
      yield [{ ...poll, id: "3" }];
    }
    const parts = await collect(pages(), { maxBytes });
    expect(parts.map(p => [p.part, p.rowCount])).toEqual([[1, 1], [2, 1], [3, 1]]);
    for (const [index, part] of parts.entries()) {
      expect(part.attachment.length).toBeLessThanOrEqual(maxBytes);
      expect(part.attachment.toString()).toMatch(/^\uFEFF/);
      expect(part.attachment.toString().split("\r\n")[0]).toBe(header);
      expect(part.attachment.toString().split("\r\n")[1].split(",")[0]).toBe(
        `"${index === 0 ? poll.id : index + 1}"`
      );
    }
    await expect(collect([[poll]], { maxBytes: maxBytes - 1 })).rejects.toThrow("single MarketPoll row");
  });

  it("exports a header and a zero row count for an empty guild", async () => {
    const [part] = await collect([]);
    expect(part.rowCount).toBe(0);
    expect(part.attachment.toString().split("\r\n")).toHaveLength(2);
    expect(part.attachment.toString()).toContain('"votes_left","votes_right","total_votes"');
  });
});
