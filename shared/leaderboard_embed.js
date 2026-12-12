import { escapeMarkdown } from "discord.js";
import { truncateText } from "./text_utils.js";

// Match the points cards' gold accent; Discord supplies the surface and type.
const LEADERBOARD_ACCENT = 0xf0ca67;
const MEDALS = ["🥇", "🥈", "🥉"];

function displayName(row) {
  const name = String(row.name || "").replace(/\s+/g, " ").trim();
  if (name) return escapeMarkdown(truncateText(name, 48));
  return /^\d{1,32}$/.test(String(row.userId || "")) ? `<@${row.userId}>` : "Unknown member";
}

export function buildLeaderboardReply({ title, rows, unit = "points", emptyText, footer }) {
  const lines = rows.map((row, index) => {
    const rank = MEDALS[index] || `**#${index + 1}**`;
    const amount = Number(row.value);
    const value = amount.toLocaleString("en-US");
    const label = amount === 1 && unit.endsWith("s") ? unit.slice(0, -1) : unit;
    return `${rank} ${displayName(row)} — **${value} ${label}**`;
  });
  return {
    embeds: [{
      title: `🏆 ${title}`,
      color: LEADERBOARD_ACCENT,
      description: lines.length ? lines.join("\n") : emptyText,
      ...(footer ? { footer: { text: footer } } : {}),
    }],
    allowedMentions: { parse: [], repliedUser: false },
  };
}
