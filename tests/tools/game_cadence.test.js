import { describe, expect, it, vi } from "vitest";
import { formatGameCadence, nextGameRunAtMs, parseGameCadence, parseGameEnabled } from "../../shared/game_cadence.js";

describe("game cadence parsing", () => {
  it.each([
    [["180"], 180], [["2h"], 120], [["2", "hours"], 120],
    [["1", "day"], 1440], [["300s"], 5], [["330s"], 6],
    [["5"], 5], [["7d"], 10080],
  ])("preserves a fixed cadence from %j", (tokens, minutes) => {
    expect(parseGameCadence(tokens)).toEqual({ cadenceMinutes: minutes, cadenceMaxMinutes: null });
  });

  it.each([
    [["120", "240"], 120, 240], [["2h", "4h"], 120, 240],
    [["2", "hours", "4", "hours"], 120, 240],
    [["2", "hours", "240"], 120, 240], [["5", "7d"], 5, 10080],
  ])("parses both bounds from %j", (tokens, minimum, maximum) => {
    expect(parseGameCadence(tokens)).toEqual({ cadenceMinutes: minimum, cadenceMaxMinutes: maximum });
  });

  it("normalizes equal bounds to a fixed cadence", () => {
    expect(parseGameCadence(["2h", "120"])).toEqual({ cadenceMinutes: 120, cadenceMaxMinutes: null });
  });

  it.each([
    [], [""], ["0"], ["4"], ["10081"], ["4", "10"], ["10", "4"],
    ["240", "120"], ["5", "10081"], ["2h", "4h", "6h"],
    ["two", "hours"], ["2h-4h"], ["NaN"], ["Infinity"], ["1e3"],
    ["0x100"], ["+30"], ["-30"], ["5min", "garbage"], ["5", "minutes", "extra"],
  ])("rejects malformed or out-of-bounds cadence %j", (tokens) => {
    expect(parseGameCadence(tokens)).toBeNull();
  });

  it("honors explicit bounds", () => {
    expect(parseGameCadence(["1", "4"], { minMinutes: 1, maxMinutes: 4 }))
      .toEqual({ cadenceMinutes: 1, cadenceMaxMinutes: 4 });
    expect(parseGameCadence(["5"], { minMinutes: 1, maxMinutes: 4 })).toBeNull();
    expect(parseGameCadence(["5"], { minMinutes: 10, maxMinutes: 5 })).toBeNull();
    expect(parseGameCadence(["5"], { minMinutes: NaN })).toBeNull();
    expect(parseGameCadence(null)).toBeNull();
  });
});

describe("game cadence scheduling", () => {
  const nowMs = 1_700_000_000_123;

  it("keeps fixed schedules exact without consuming randomness", () => {
    const random = vi.fn(() => { throw new Error("Fixed cadence must not draw"); });
    for (const cadenceMaxMinutes of [null, undefined, 180]) {
      expect(nextGameRunAtMs({ cadenceMinutes: 180, cadenceMaxMinutes }, { nowMs, random }))
        .toBe(nowMs + 180 * 60_000);
    }
    expect(random).not.toHaveBeenCalled();
  });

  it("draws each inclusive whole-minute bucket independently on every call", () => {
    const settings = { cadenceMinutes: 120, cadenceMaxMinutes: 122 };
    const random = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1 / 3)
      .mockReturnValueOnce(2 / 3).mockReturnValueOnce(0.999999999);
    expect(Array.from({ length: 4 }, () => nextGameRunAtMs(settings, { nowMs, random })))
      .toEqual([120, 121, 122, 122].map(minutes => nowMs + minutes * 60_000));
    expect(random).toHaveBeenCalledTimes(4);
  });

  it("falls back for absent legacy values and disregards an invalid maximum", () => {
    const random = vi.fn();
    expect(nextGameRunAtMs({}, { nowMs })).toBe(nowMs + 180 * 60_000);
    expect(nextGameRunAtMs(null, { nowMs, defaultCadenceMinutes: 120 })).toBe(nowMs + 120 * 60_000);
    expect(nextGameRunAtMs({ cadenceMinutes: 60, cadenceMaxMinutes: 30 }, { nowMs, random }))
      .toBe(nowMs + 60 * 60_000);
    expect(random).not.toHaveBeenCalled();
  });

  it("formats fixed and random cadences without drawing a schedule", () => {
    expect(formatGameCadence({ cadenceMinutes: 180 })).toBe("180 minutes");
    expect(formatGameCadence({ cadenceMinutes: 120, cadenceMaxMinutes: 240 }))
      .toBe("120–240 minutes (random)");
  });
});

describe("game enable parsing", () => {
  it.each(["on", "true", "1", "yes", "enabled", "ON"])("enables ASAP with %s", (value) => {
    expect(parseGameEnabled([value])).toEqual({ enabled: true, delayMs: 0 });
  });

  it.each(["off", "false", "0", "no", "disabled", "OFF"])("disables with %s", (value) => {
    expect(parseGameEnabled([value])).toEqual({ enabled: false, delayMs: 0 });
  });

  it.each([
    [["on", "1h"], 3_600_000], [["yes", "1", "hour"], 3_600_000],
    [["enabled", "30"], 1_800_000], [["on", "30s"], 30_000],
    [["on", "0s"], 0], [["on", "0"], 0], [["on", "7d"], 604_800_000],
  ])("accepts a one-time enable delay from %j", (tokens, delayMs) => {
    expect(parseGameEnabled(tokens)).toEqual({ enabled: true, delayMs });
  });

  it.each([
    [], ["maybe"], ["off", "1h"], ["off", "0s"], ["on", "8d"],
    ["on", "10081"], ["on", "-1"], ["on", "1h", "2h"],
    ["on", "1e3"], ["on", "NaN"], ["on", "0x10"], ["on", "garbage"],
  ])("rejects an invalid enable command %j", (tokens) => {
    expect(parseGameEnabled(tokens)).toBeNull();
  });
});
