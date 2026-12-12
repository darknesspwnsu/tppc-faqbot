import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: () => false }));

import { registerTrivia } from "../../tools/trivia.js";
import { registerLoot } from "../../tools/loot.js";
import { registerPokemonScramble } from "../../tools/pokemon_scramble.js";

describe.each([
  ["trivia", registerTrivia, "trivia_scores", "Trivia"],
  ["loot", registerLoot, "loot_scores", "Loot"],
  ["pokeword", registerPokemonScramble, "pokemon_scramble_scores", "Pokemon Scramble"],
])("%s leaderboard shortcuts", (name, registerGame, table, title) => {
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
    expect(reply).toHaveBeenCalledExactlyOnceWith(`**${title} Leaderboard**\n1. Winner — **7**`);
  });

  it("documents the shortcut using the active command prefix", async () => {
    const reply = vi.fn();
    await command({ message: { guildId: "guild", reply }, rest: "help", cmd: `?${name}` });
    expect(reply.mock.lastCall[0]).toContain(`shortcut: \`?${name} lb [limit]\``);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
