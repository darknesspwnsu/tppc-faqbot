import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));

import { registerTrivia } from "../../tools/trivia.js";
import { registerLoot } from "../../tools/loot.js";
import { registerPokemonScramble } from "../../tools/pokemon_scramble.js";

describe.each([
  ["trivia", registerTrivia, "trivia_scores", "Trivia", "No trivia scores yet.", "💡"],
  ["loot", registerLoot, "loot_scores", "Loot", "No loot scores yet.", "🪎"],
  ["pokeword", registerPokemonScramble, "pokemon_scramble_scores", "Pokeword", "No Pokemon Scramble scores yet.", "🧩"],
])("%s leaderboard shortcuts", (name, registerGame, table, title, emptyText, icon) => {
  let command;

  beforeEach(() => {
    mocks.execute.mockReset().mockResolvedValue([[{ user_id: "winner", display_name: "Winner", score: 7 }]]);
    registerGame({
      listener: () => {},
      component: () => {},
      onMessage: () => {},
      expose: ({ handler }) => { command = handler; },
    });
  });

  it.each([
    ["leaderboard", 10], ["lb", 10],
    ["leaderboard 3", 3], ["lb 3", 3], ["LB 3", 3],
  ])("lets members use %s and preserves the requested limit", async (rest, limit) => {
    const reply = vi.fn();
    await command({ message: { guildId: "guild", reply }, rest, cmd: `!${name}` });

    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`FROM ${table}`), ["guild"]
    );
    expect(mocks.execute.mock.lastCall[0]).toContain(`LIMIT ${limit}`);
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      embeds: [expect.objectContaining({
        title: `${icon} ${title} leaderboard`,
        description: expect.stringMatching(/🥇.*Winner.*7.*points/),
        footer: { text: "Game scores · This server" },
      })],
      allowedMentions: { parse: [], repliedUser: false },
    }));
  });

  it("renders an identical embed for both leaderboard spellings", async () => {
    const reply = vi.fn();
    const message = { guildId: "guild", reply };
    await command({ message, rest: "leaderboard 3", cmd: `!${name}` });
    await command({ message, rest: "lb 3", cmd: `!${name}` });
    expect(reply.mock.calls[0][0]).toEqual(reply.mock.calls[1][0]);
  });

  it("keeps game rankings free of panels at every size", async () => {
    const message = { guildId: "guild", content: `!!lb ${name}`, author: { id: "123" }, reply: vi.fn() };
    await command({ message, rest: "lb", cmd: `!${name}` });
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");

    message.content = `!lb ${name} 3`;
    await command({ message, rest: "lb 3", cmd: `!${name}` });
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");

    message.content = `!${name} lb`;
    await command({ message, rest: "lb", cmd: `!${name}` });
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");
  });

  it("keeps the empty leaderboard inside the shared embed", async () => {
    mocks.execute.mockResolvedValueOnce([[]]);
    const reply = vi.fn();
    await command({ message: { guildId: "guild", reply }, rest: "lb", cmd: `!${name}` });
    expect(reply.mock.lastCall[0].embeds[0]).toMatchObject({
      title: `${icon} ${title} leaderboard`,
      description: emptyText,
    });
  });

  it("documents the shortcut using the active command prefix", async () => {
    const reply = vi.fn();
    await command({ message: { guildId: "guild", reply }, rest: "help", cmd: `?${name}` });
    expect(reply.mock.lastCall[0]).toContain(`shortcut: \`?${name} lb [limit]\``);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
