import {
  TRIVIA_HISTORY_MEMORY_GUILD_LIMIT,
  TRIVIA_QUESTION_COOLDOWN_MS,
  TRIVIA_RECENT_QUESTION_LIMIT,
} from "../configs/trivia.js";

// Keep only the short recent list and writes that have not reached MySQL.
// Successful durable history reads belong to one selection call, not this cache.
export class TriviaHistoryMemory {
  #guilds = new Map();
  #questionIds;

  constructor(questionIds) {
    this.#questionIds = new Set(questionIds);
  }

  get size() { return this.#guilds.size; }

  #sweep(nowMs) {
    const cutoff = nowMs - TRIVIA_QUESTION_COOLDOWN_MS;
    for (const [guildId, state] of this.#guilds) {
      if (state.lastUsedAtMs <= cutoff) {
        this.#guilds.delete(guildId);
        continue;
      }
      state.recent = state.recent.filter(entry => entry.askedAtMs > cutoff);
      for (const [questionId, askedAtMs] of state.pending) {
        if (askedAtMs <= cutoff) state.pending.delete(questionId);
      }
    }
  }

  get(guildId, nowMs = Date.now()) {
    this.#sweep(nowMs);
    const state = this.#guilds.get(guildId);
    if (!state) return { recentIds: [], pendingHistory: new Map() };
    state.lastUsedAtMs = nowMs;
    this.#guilds.delete(guildId);
    this.#guilds.set(guildId, state);
    return {
      recentIds: state.recent.map(entry => entry.questionId),
      pendingHistory: new Map(state.pending),
    };
  }

  recordShown({ guildId, questionId, askedAtMs }) {
    if (!this.#questionIds.has(questionId)) throw new Error("Unknown trivia question ID.");
    this.#sweep(askedAtMs);
    const state = this.#guilds.get(guildId) || { recent: [], pending: new Map() };
    state.lastUsedAtMs = askedAtMs;
    state.recent.push({ questionId, askedAtMs });
    state.recent = state.recent.slice(-TRIVIA_RECENT_QUESTION_LIMIT);
    state.pending.set(questionId, Math.max(state.pending.get(questionId) ?? 0, askedAtMs));
    this.#guilds.delete(guildId);
    this.#guilds.set(guildId, state);
    while (this.#guilds.size > TRIVIA_HISTORY_MEMORY_GUILD_LIMIT) {
      this.#guilds.delete(this.#guilds.keys().next().value);
    }
  }

  markSaved(guildId, questionId, askedAtMs) {
    const state = this.#guilds.get(guildId);
    if (state && state.pending.get(questionId) <= askedAtMs) state.pending.delete(questionId);
  }
}
