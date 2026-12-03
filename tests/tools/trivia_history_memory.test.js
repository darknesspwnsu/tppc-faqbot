import { describe, expect, it } from "vitest";
import { TRIVIA_HISTORY_MEMORY_GUILD_LIMIT, TRIVIA_QUESTION_COOLDOWN_MS } from "../../configs/trivia.js";
import { TriviaHistoryMemory } from "../../tools/trivia_history_memory.js";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const shown = (cache, guildId, questionId = "a", askedAtMs = NOW) => cache.recordShown({ guildId, questionId, askedAtMs });

describe("bounded trivia history memory", () => {
  it("retains only 20 recent IDs and drops successfully saved fallback timestamps", () => {
    const ids = Array.from({ length: 100 }, (_, i) => `q${i}`);
    const cache = new TriviaHistoryMemory(ids);
    for (const [i, id] of ids.entries()) {
      shown(cache, "guild", id, NOW + i);
      cache.markSaved("guild", id, NOW + i);
    }
    expect(cache.get("guild", NOW + 100)).toEqual({ recentIds: ids.slice(-20), pendingHistory: new Map() });
  });

  it("caps servers and evicts the least recently used cache without affecting durable history", () => {
    const cache = new TriviaHistoryMemory(["a"]);
    for (let i = 0; i < TRIVIA_HISTORY_MEMORY_GUILD_LIMIT; i++) shown(cache, `g${i}`);
    cache.get("g0", NOW + 1);
    for (let i = TRIVIA_HISTORY_MEMORY_GUILD_LIMIT; i < 1000; i++) {
      shown(cache, `g${i}`, "a", NOW + 2);
      if (i === TRIVIA_HISTORY_MEMORY_GUILD_LIMIT) {
        expect(cache.get("g1", NOW + 2).recentIds).toEqual([]);
        expect(cache.get("g0", NOW + 2).recentIds).toEqual(["a"]);
      }
    }
    expect(cache.size).toBe(TRIVIA_HISTORY_MEMORY_GUILD_LIMIT);
    expect(cache.get("g999", NOW + 3).recentIds).toEqual(["a"]);
  });

  it("bounds repeated failed writes by known question IDs and keeps newer writes pending", () => {
    const cache = new TriviaHistoryMemory(["a", "b"]);
    for (let i = 0; i < 1000; i++) shown(cache, "guild", i % 2 ? "b" : "a", NOW + i);
    const state = cache.get("guild", NOW + 1000);
    expect(state.pendingHistory.size).toBe(2);
    expect(state.recentIds).toHaveLength(20);
    cache.markSaved("guild", "a", NOW);
    expect(cache.get("guild", NOW + 1000).pendingHistory.get("a")).toBe(NOW + 998);
    cache.markSaved("guild", "a", NOW + 998);
    expect(cache.get("guild", NOW + 1000).pendingHistory.has("a")).toBe(false);
    expect(() => shown(cache, "guild", "unknown")).toThrow("Unknown trivia question ID");
  });

  it("expires inactive servers and old fallback entries exactly at the cooldown boundary", () => {
    const cache = new TriviaHistoryMemory(["a", "b"]);
    shown(cache, "inactive");
    shown(cache, "active");
    shown(cache, "active", "b", NOW + 100);
    const state = cache.get("active", NOW + TRIVIA_QUESTION_COOLDOWN_MS);
    expect(state).toEqual({ recentIds: ["b"], pendingHistory: new Map([["b", NOW + 100]]) });
    expect(cache.size).toBe(1);
    expect(cache.get("inactive", NOW + TRIVIA_QUESTION_COOLDOWN_MS).recentIds).toEqual([]);
    expect(cache.get("active", NOW + TRIVIA_QUESTION_COOLDOWN_MS + 100).pendingHistory.size).toBe(0);
  });

  it("returns snapshots so callers cannot bypass its bounds", () => {
    const cache = new TriviaHistoryMemory(["a"]);
    shown(cache, "guild");
    const state = cache.get("guild", NOW);
    state.recentIds.length = 0;
    state.pendingHistory.set("unknown", NOW);
    expect(cache.get("guild", NOW)).toEqual({ recentIds: ["a"], pendingHistory: new Map([["a", NOW]]) });
  });
});
