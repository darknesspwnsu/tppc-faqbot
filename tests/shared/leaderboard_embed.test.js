import { describe, expect, it } from "vitest";
import { EmbedBuilder } from "discord.js";
import { buildLeaderboardReply, buildLeaderboardReplies } from "../../shared/leaderboard_embed.js";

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

  it("supports the speaking head icon for Yap", () => {
    const reply = buildLeaderboardReply({ title: "Yap leaderboard", leaderboardType: "yap", rows: [] });
    expect(reply.embeds[0].title).toBe("🗣️ Yap leaderboard");
  });

  it("uses the type's icon independently of the board title and keeps the trophy fallback", () => {
    expect(buildLeaderboardReply({ title: "History", leaderboardType: "speedtower", rows: [] }).embeds[0].title).toBe("⏱️ History");
    expect(buildLeaderboardReply({ title: "Faction", leaderboardType: "faction", rows: [] }).embeds[0].title).toBe("🚩 Faction");
    for (const leaderboardType of [undefined, "unknown", "toString"]) {
      expect(buildLeaderboardReply({ title: "Trivia", leaderboardType, rows: [] }).embeds[0].title).toBe("🏆 Trivia");
    }
    expect(buildLeaderboardReply({ title: "Override", leaderboardType: "speedtower", icon: "✨", rows: [] }).embeds[0].title).toBe("✨ Override");
  });

  it("preserves actual source ranks and unranked participant or Hall of Fame rows", () => {
    const reply = buildLeaderboardReply({ title: "Rankings", rows: [
      { rank: "#889", name: "Trainer", value: 10 },
      { rank: false, name: "Fastest ever", valueText: "Trainer", detail: "Team Rocket · 1 move · 00:01" },
    ] });
    expect(reply.embeds[0].description).toBe("**#889** Trainer — **10 points**\n• Fastest ever — **Trainer** · Team Rocket · 1 move · 00:01");
  });

  it("keeps an entry marker when the source rank is a named category", () => {
    const reply = buildLeaderboardReply({ title: "Speed Tower", rows: [
      { rank: "Today's Fastest", name: "Trainer", valueText: "Floor 100" },
    ] });
    expect(reply.embeds[0].description).toBe("🥇 **Today's Fastest** Trainer — **Floor 100**");
  });

  it("keeps arbitrary custom metric labels literal and handles negative and fractional scores", () => {
    const reply = buildLeaderboardReply({ title: "Custom", unit: "Points", singularUnit: false, rows: [
      { name: "One", value: 1 }, { name: "Other", value: -1000.12345 },
    ] });
    expect(reply.embeds[0].description).toContain("**1 Points**");
    expect(reply.embeds[0].description).toContain("**-1,000.12345 Points**");
    expect(buildLeaderboardReply({ title: "Custom", unit: "class", rows: [{ name: "Member", value: 1 }] }).embeds[0].description).toContain("**1 class**");
  });

  it("paginates every row in order without resetting rank or overflowing native embed limits", () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ name: `Participant ${String(i + 1).padStart(3, "0")} ${"*".repeat(100)}`, value: i }));
    const options = {
      title: "😀".repeat(200), rows, nameLimit: 128, unit: "*".repeat(64),
      subtitle: "*".repeat(512), footer: "*".repeat(2000),
    };
    const replies = buildLeaderboardReplies(options);
    expect(replies.length).toBeGreaterThan(1);
    const descriptions = replies.map(reply => reply.embeds[0].description).join("\n");
    let previous = -1;
    for (let i = 0; i < rows.length; i++) {
      const position = descriptions.indexOf(`Participant ${String(i + 1).padStart(3, "0")}`);
      expect(position).toBeGreaterThan(previous);
      previous = position;
    }
    expect(descriptions).toContain("**#150**");
    replies.forEach((reply, index) => {
      const embed = reply.embeds[0];
      expect(embed.description.length).toBeLessThanOrEqual(4096);
      expect(embed.title.length).toBeLessThanOrEqual(256);
      expect(embed.footer.text).toContain(`Page ${index + 1}/${replies.length}`);
      expect(embed.title.length + embed.description.length + embed.footer.text.length).toBeLessThanOrEqual(6000);
      expect(() => new EmbedBuilder(embed).toJSON()).not.toThrow();
      expect(reply.allowedMentions.parse).toEqual([]);
    });
    expect(() => buildLeaderboardReply(options)).toThrow("multi-page");
  });
});
