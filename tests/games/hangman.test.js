import { describe, it, expect, vi } from "vitest";
import { __testables, registerHangman } from "../../games/hangman.js";

const { normalizeWord, isLetterGuess, uniqueLettersNeeded, prettyMask, hangmanStage, isMessageInGameChannel } =
  __testables;

describe("hangman helpers", () => {
  it("normalizeWord strips punctuation and normalizes spaces", () => {
    expect(normalizeWord("Hello-World!!")).toBe("hello world");
    expect(normalizeWord("  A--B ")).toBe("a b");
    expect(normalizeWord("123")).toBe("");
  });

  it("isLetterGuess recognizes single letters", () => {
    expect(isLetterGuess("a")).toBe(true);
    expect(isLetterGuess("A")).toBe(true);
    expect(isLetterGuess("ab")).toBe(false);
    expect(isLetterGuess("!")).toBe(false);
  });

  it.each(["Flabébé", "Flabe\u0301be\u0301", "Flabebe"])("folds accented and unaccented secret/whole-word input consistently: %s", (word) => {
    expect(normalizeWord(word)).toBe("flabebe");
  });

  it.each(["Pokémon", "Poke\u0301mon", "Pokemon"])("retains the accented letter in Pokémon guesses: %s", (word) => {
    expect(normalizeWord(word)).toBe("pokemon");
    expect(normalizeWord("Pokmon")).not.toBe(normalizeWord(word));
  });

  it("recognizes folded single letters while retaining whole-word and punctuation semantics", () => {
    for (const guess of ["é", "e\u0301", " É ", "e"]) expect(isLetterGuess(guess)).toBe(true);
    for (const guess of ["éé", "e\u0301 e\u0301", "é!", "ポ"]) expect(isLetterGuess(guess)).toBe(false);
    expect(normalizeWord("  Flabébé--Pokémon!  ")).toBe("flabebe pokemon");
  });

  it("uniqueLettersNeeded returns distinct letters", () => {
    const set = uniqueLettersNeeded("apple pie");
    expect(set.has("a")).toBe(true);
    expect(set.has("p")).toBe(true);
    expect(set.has("l")).toBe(true);
    expect(set.has("e")).toBe(true);
    expect(set.has("i")).toBe(true);
    expect(set.size).toBe(5);
  });

  it("prettyMask renders revealed letters and spaces", () => {
    const st = { wordNorm: "a b", revealed: new Set(["a"]) };
    expect(prettyMask(st)).toBe("A   _");
  });

  it("hangmanStage clamps mistakes to available stages", () => {
    const s0 = hangmanStage(0);
    const s7 = hangmanStage(7);
    const s99 = hangmanStage(99);
    expect(typeof s0).toBe("string");
    expect(typeof s7).toBe("string");
    expect(s7).toBe(s99);
  });

  it("isMessageInGameChannel ignores off-channel messages", () => {
    const st = { channelId: "c1" };
    expect(isMessageInGameChannel(st, { channelId: "c1" })).toBe(true);
    expect(isMessageInGameChannel(st, { channelId: "c2" })).toBe(false);
  });
});

describe("hangman accented letter turns", () => {
  it.each(["é", "e\u0301", " E "])("processes %s as the same correct letter and ignores a later unaccented duplicate", async (guess) => {
    vi.useFakeTimers();
    const commands = new Map();
    let start;
    let onMessage;
    const register = (name, handler) => commands.set(name, handler);
    register.slash = (_definition, handler) => { start = handler; };
    register.onMessage = handler => { onMessage = handler; };
    registerHangman(register);
    const guildId = "hangman-accented-turn";
    const channelId = "hangman-channel";
    const playerId = "player";
    const joinMessage = {
      react: vi.fn(async () => {}),
      edit: vi.fn(async () => {}),
      createReactionCollector: () => ({
        on(event, handler) {
          if (event === "collect") handler({ emoji: { name: "✅" } }, { id: playerId, bot: false });
          if (event === "end") void handler(null, "time");
        },
      }),
    };
    const channel = { id: channelId, send: vi.fn(async () => ({})) };
    channel.send.mockResolvedValueOnce(joinMessage);
    const client = { channels: { cache: new Map([[channelId, channel]]) } };
    const hostMessage = { guildId, channelId, channel, author: { id: "host" }, reply: vi.fn(async () => {}) };
    try {
      await start({ interaction: {
        guildId, channelId, channel, client, user: { id: "host" }, reply: vi.fn(async () => {}),
        options: { getString: () => "Flabébé", getInteger: () => null },
      } });
      const message = { guildId, channelId, channel, author: { id: playerId, bot: false }, content: guess };
      await onMessage({ message });
      expect(channel.send.mock.calls.some(([text]) => String(text).includes("guessed **E** — correct!"))).toBe(true);
      expect(channel.send.mock.lastCall[0]).toContain("Guessed: E");
      expect(channel.send.mock.lastCall[0]).toContain("Mistakes: **0/7**");
      const messagesAfterGuess = channel.send.mock.calls.length;
      await onMessage({ message: { ...message, content: "e" } });
      expect(channel.send).toHaveBeenCalledTimes(messagesAfterGuess);
      await onMessage({ message: { ...message, content: "Flabebe" } });
      expect(channel.send.mock.lastCall[0]).toContain("guessed the word! **Flabebe**");
    } finally {
      await commands.get("!cancelhangman")({ message: hostMessage });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
