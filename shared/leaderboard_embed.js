import { escapeMarkdown } from "discord.js";
import { truncateText } from "./text_utils.js";
import { DEFAULT_LEADERBOARD_ICON, LEADERBOARD_ICONS } from "../configs/leaderboard_icons.js";

// Match the points cards' gold accent; Discord supplies the surface and type.
const LEADERBOARD_ACCENT = 0xf0ca67;
const MEDALS = ["🥇", "🥈", "🥉"];
const DESCRIPTION_LIMIT = 4096;

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function literal(value, limit) {
  return escapeMarkdown(truncateText(cleanText(value), limit));
}

function displayName(row, nameLimit) {
  const name = cleanText(row.name);
  if (name) return literal(name, nameLimit);
  return /^\d{1,32}$/.test(String(row.userId || "")) ? `<@${row.userId}>` : "Unknown member";
}

function rankMarker(rank, index) {
  if (rank === false) return "•";
  const actual = rank ?? index + 1;
  const numeric = /^(?:#\s*)?(\d+)$/.exec(String(actual));
  if (numeric) {
    const number = Number(numeric[1]);
    return MEDALS[number - 1] || `**#${numeric[1]}**`;
  }
  const position = MEDALS[index] || `**#${index + 1}**`;
  const label = literal(actual, 64);
  return label ? `${position} **${label}**` : position;
}

export function buildLeaderboardReplies({
  title, rows, unit = "points", emptyText = "No leaderboard entries yet.", footer,
  subtitle, icon, leaderboardType, nameLimit = 48, singularUnit,
}) {
  const configuredIcon = Object.hasOwn(LEADERBOARD_ICONS, leaderboardType)
    ? LEADERBOARD_ICONS[leaderboardType] : DEFAULT_LEADERBOARD_ICON;
  const heading = truncateText(`${icon || configuredIcon} ${cleanText(title)}`.trim(), 256);
  const intro = subtitle ? `${literal(subtitle, 512)}\n\n` : "";
  const lines = rows.map((row, index) => {
    const rank = rankMarker(row.rank, index);
    const name = displayName(row, Math.min(128, Math.max(1, nameLimit)));
    let value = "";
    if (row.valueText != null) {
      value = literal(row.valueText, 256);
    } else if (row.value != null) {
      const amount = Number(row.value);
      if (!Number.isFinite(amount)) throw new RangeError("Leaderboard values must be finite.");
      let label = cleanText(unit);
      if (amount === 1 && singularUnit !== false) {
        if (typeof singularUnit === "string") label = singularUnit;
        else if (["points", "messages", "wins"].includes(label.toLowerCase())) label = label.slice(0, -1);
      }
      value = `${amount.toLocaleString("en-US", { maximumFractionDigits: 20 })}${label ? ` ${literal(label, 128)}` : ""}`;
    }
    const detail = row.detail ? ` · ${literal(row.detail, 600)}` : "";
    return `${rank ? `${rank} ` : ""}${name}${value ? ` — **${value}**` : ""}${detail}`;
  });
  const pages = [];
  let description = intro;
  for (const line of lines.length ? lines : [literal(emptyText, 1000)]) {
    const separator = description && description !== intro ? "\n" : "";
    if (description.length + separator.length + line.length > DESCRIPTION_LIMIT) {
      pages.push(description);
      description = intro;
    }
    description += `${description && description !== intro ? "\n" : ""}${line}`;
  }
  pages.push(description);
  return pages.map((description, index) => {
    const pageLabel = pages.length > 1 ? `Page ${index + 1}/${pages.length}` : "";
    const footerText = [truncateText(cleanText(footer), 1000), pageLabel].filter(Boolean).join(" · ");
    return {
      embeds: [{
        title: heading,
        color: LEADERBOARD_ACCENT,
        description,
        ...(footerText ? { footer: { text: footerText } } : {}),
      }],
      allowedMentions: { parse: [], repliedUser: false },
    };
  });
}

export function buildLeaderboardReply(options) {
  const replies = buildLeaderboardReplies(options);
  if (replies.length !== 1) throw new RangeError("Use buildLeaderboardReplies for a multi-page leaderboard.");
  return replies[0];
}
