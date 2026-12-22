import { escapeMarkdown } from "discord.js";
import { buildInfoReplies } from "../shared/info_embed.js";
import { buildLeaderboardReplies } from "../shared/leaderboard_embed.js";
import { challengeCard } from "../shared/leaderboard_buttons.js";
import { logger } from "../shared/logger.js";
import { formatCacheAge } from "./ranking_time.js";
import { getRadioDrive, RADIO_DRIVE_URL } from "./radio_drive.js";

const USAGE = [
  "Usage: `!lb radio [weekly] [1-10]`, `!lb radio factions` or `!lb radio lastweek`",
  "Use `!info radio requests`, `!info radio pokemon`, `!info radio item` or `!info radio antenna` for drive details.",
].join("\n");

function radioView(args) {
  const query = args.join(" ").toLowerCase();
  if (!query || query === "weekly") return { kind: "trainers", limit: 5 };
  const trainers = /^(?:weekly )?(10|[1-9])$/.exec(query);
  if (trainers) return { kind: "trainers", limit: Number(trainers[1]) };
  if (["teams", "factions"].includes(query)) return { kind: "teams" };
  if (["lastweek", "last week"].includes(query)) return { kind: "lastweek" };
  if (["requests", "pokemon", "item", "antenna"].includes(query)) return { kind: query };
  return null;
}

function requestFields(requests) {
  const groups = new Map();
  for (const { label, name, multiplier } of requests) {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(`${escapeMarkdown(name)} — **×${multiplier} points**`);
  }
  return Array.from(groups, ([label, entries]) => ({ name: escapeMarkdown(label), value: entries.join("\n") }));
}

function radioReplies({ kind, limit }, { data, updatedAt }) {
  const footer = ["TPPC RPG", formatCacheAge(updatedAt)].filter(Boolean).join(" · ");
  const { points, goal, status } = data.antenna;
  const antenna = `${points.toLocaleString("en-US")} / ${goal.toLocaleString("en-US")} points · ${status}`;
  if (kind === "trainers" || kind === "teams") {
    const teams = kind === "teams";
    const standings = teams ? data.teams : data.trainers.filter(row => Number(row.rank) <= limit);
    return buildLeaderboardReplies({
      leaderboardType: "radio",
      title: `Radio Tower — This Week’s ${teams ? "Factions" : "Trainers"}`,
      subtitle: `Antenna · ${antenna}`,
      rows: standings.map(({ rank, name, points, faction }) => ({
        rank, name, value: points, detail: faction,
      })),
      emptyText: "No standings posted yet this week.",
      footer,
    });
  }
  const card = { url: RADIO_DRIVE_URL, footer };
  if (kind === "lastweek") {
    return buildInfoReplies({
      ...card, title: "📻 Radio Tower — Last Week",
      fields: data.lastWeek.map(({ label, value }) => ({
        name: escapeMarkdown(label), value: /^\?+$/.test(value) ? "Pending" : escapeMarkdown(value),
      })),
    });
  }
  if (kind === "antenna") {
    return buildInfoReplies({
      ...card, title: "📻 Radio Tower — This Week’s Antenna", description: escapeMarkdown(antenna),
    });
  }
  const requests = kind === "item" ? data.items : kind === "pokemon" ? data.pokemon : [...data.pokemon, ...data.items];
  const fields = requestFields(requests);
  if (data.limit && kind !== "item") {
    const rule = data.limit.replace("; requested", ". Requested");
    fields.push({ name: "Donation limit", value: escapeMarkdown(rule) });
  }
  return buildInfoReplies({ ...card, title: "📻 Radio Tower — Today’s Requests", fields });
}

export async function replyRadioDrive(message, args, client) {
  const view = radioView(args);
  if (!view) return message.reply(USAGE);
  let replies;
  try {
    replies = radioReplies(view, await getRadioDrive(client));
  } catch (err) {
    logger.warn("radio.drive.fetch.failed", { error: logger.serializeError(err) });
    return message.reply("❌ Unable to load the Radio Tower Drive right now.");
  }
  let active = view.kind === "teams" ? "factions" : view.kind;
  if (view.kind === "trainers") active = view.limit === 10 ? "10" : "standings";
  await message.reply(challengeCard(message, "radio", active, replies, view.limit));
}
