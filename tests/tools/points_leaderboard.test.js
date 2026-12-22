import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../tools/points_store.js", () => ({ listWalletLeaderboard: vi.fn() }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), serializeError: err => ({ message: err.message }) } }));

import { registerWalletLeaderboard } from "../../tools/points_leaderboard.js";
import { listWalletLeaderboard } from "../../tools/points_store.js";

function setup() {
  const expose = vi.fn();
  registerWalletLeaderboard({ expose });
  const definition = expose.mock.calls[0][0];
  const message = { guildId: "g1", reply: vi.fn() };
  return { definition, message, run: rest => definition.handler({ message, rest }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  listWalletLeaderboard.mockResolvedValue([
    { userId: "123", balance: 1250 }, { userId: "456", balance: 25 },
  ]);
});

describe("public wallet leaderboard", () => {
  it.each([["", 10], ["3", 3], ["25", 25]])("shows current balances for limit %s without pinging members", async (rest, limit) => {
    const { definition, message, run } = setup();
    expect(definition).toMatchObject({ logicalId: "points.leaderboard", name: "walletleaderboard" });
    await run(rest);

    expect(listWalletLeaderboard).toHaveBeenCalledExactlyOnceWith("g1", limit);
    expect(message.reply).toHaveBeenCalledExactlyOnceWith({
      embeds: [{
        title: "🏆 Spectreon points leaderboard",
        color: 0xf0ca67,
        description: "🥇 <@123> — **1,250 points**\n🥈 <@456> — **25 points**",
        footer: { text: "Current wallet balances · This server" },
      }],
      allowedMentions: { parse: [], repliedUser: false },
    });
  });

  it("uses typed counts for the points leaderboard", async () => {
    const { message, run } = setup();
    message.author = { id: "123" };
    message.content = "!lb points";
    await run("");
    expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");

    for (const [content, rest] of [["!lb points 3", "3"], ["!lb 3", "3"], ["!walletleaderboard", ""]]) {
      message.content = content;
      await run(rest);
      expect(message.reply.mock.lastCall[0]).not.toHaveProperty("components");
    }
  });

  it("reads fresh balances from the invoking server on each request", async () => {
    const { message, run } = setup();
    await run("");
    message.guildId = "g2";
    listWalletLeaderboard.mockResolvedValueOnce([{ userId: "123", balance: 1000 }]);
    await run("");
    expect(listWalletLeaderboard).toHaveBeenLastCalledWith("g2", 10);
    expect(message.reply.mock.lastCall[0].embeds[0].description).toContain("**1,000 points**");
  });

  it("explains an empty leaderboard", async () => {
    listWalletLeaderboard.mockResolvedValueOnce([]);
    const { message, run } = setup();
    await run("");
    expect(message.reply.mock.lastCall[0].embeds[0].description).toContain("No positive wallet balances yet.");
  });

  it.each(["0", "-1", "26", "1.5", "3 extra", "Infinity"])("rejects invalid limit %s before reading wallets", async rest => {
    const { message, run } = setup();
    await run(rest);
    expect(listWalletLeaderboard).not.toHaveBeenCalled();
    expect(message.reply.mock.lastCall[0]).toContain("Usage:");
  });

  it("does not read wallets in DMs", async () => {
    const { message, run } = setup();
    message.guildId = null;
    await run("");
    expect(listWalletLeaderboard).not.toHaveBeenCalled();
    expect(message.reply).not.toHaveBeenCalled();
  });

  it("reports a read failure without showing a misleading empty board", async () => {
    listWalletLeaderboard.mockRejectedValueOnce(new Error("Database unavailable"));
    const { message, run } = setup();
    await run("");
    expect(message.reply).toHaveBeenCalledExactlyOnceWith("Points rankings are unavailable right now. Please try again later.");
  });
});
