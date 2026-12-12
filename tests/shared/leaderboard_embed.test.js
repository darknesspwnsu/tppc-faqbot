import { describe, expect, it } from "vitest";
import { EmbedBuilder } from "discord.js";
import { buildLeaderboardReply } from "../../shared/leaderboard_embed.js";

describe("leaderboard embeds", () => {
  it("highlights the first three places and formats bold values consistently", () => {
    const reply = buildLeaderboardReply({
      title: "Yap leaderboard", unit: "messages", footer: "This server",
      rows: [
        { name: "Alice", value: 504677 }, { name: "Bob", value: 390443 },
        { name: "Charlie", value: 1200 }, { name: "Dana", value: "1" },
      ],
    });
    expect(reply.embeds[0]).toEqual({
      title: "🏆 Yap leaderboard", color: 0xf0ca67,
      description: "🥇 Alice — **504,677 messages**\n🥈 Bob — **390,443 messages**\n🥉 Charlie — **1,200 messages**\n**#4** Dana — **1 message**",
      footer: { text: "This server" },
    });
    expect(reply.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("escapes user names and keeps each participant on one line", () => {
    const { embeds } = buildLeaderboardReply({
      title: "Trivia leaderboard", rows: [{ name: "**name**\nnew row", value: 1 }],
    });
    expect(embeds[0].description).toBe("🥇 \\*\\*name\\*\\* new row — **1 point**");
  });

  it("uses member references only for valid IDs and disables pings", () => {
    const reply = buildLeaderboardReply({ title: "Points", rows: [
      { userId: "123", value: 2 }, { userId: "<@everyone>", value: 1 },
    ] });
    expect(reply.embeds[0].description).toContain("<@123>");
    expect(reply.embeds[0].description).toContain("Unknown member");
    expect(reply.allowedMentions.parse).toEqual([]);
  });

  it("keeps 25 long Unicode names and maximum supported values within Discord's embed budget", () => {
    const reply = buildLeaderboardReply({
      title: "Pokeword leaderboard", unit: "messages", footer: "Game scores · This server",
      rows: Array.from({ length: 25 }, () => ({ name: "**😀".repeat(100), value: Number.MAX_SAFE_INTEGER })),
    });
    const embed = reply.embeds[0];
    expect(embed.description.split("\n")).toHaveLength(25);
    expect(embed.description.length).toBeLessThanOrEqual(4096);
    expect(embed.description).toContain("…");
    expect(embed.description).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(() => new EmbedBuilder(embed).toJSON()).not.toThrow();
  });

  it("keeps empty boards in the same card layout", () => {
    const { embeds } = buildLeaderboardReply({
      title: "Loot leaderboard", rows: [], emptyText: "No loot scores yet.", footer: "Game scores · This server",
    });
    expect(embeds[0].description).toBe("No loot scores yet.");
    expect(embeds[0].footer.text).toBe("Game scores · This server");
  });
});
