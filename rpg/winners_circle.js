import { DateTime } from "luxon";
import { parse } from "node-html-parser";
import { getLeaderboard, upsertLeaderboard, recordGauntletDay } from "./storage.js";

export const WINNERS_CIRCLE_URL = "https://www.tppcrpg.net/winners_circle.php";
export const WINNERS_CIRCLE_TITLES = {
  gauntlet: "Battle Gauntlet",
  safari: "Safari Zone Catching Contest",
  speed: "Speed Tower",
  radio: "Radio Tower Drive",
  br: "Battle Roulette",
};
const CACHE_KEY = "rpginfo:winners_circle";
const CACHE_MS = 10 * 60_000;
const tppcTime = { zone: "America/New_York", locale: "en-US" };

function text(node) {
  return (node?.text || "").replace(/\s+/g, " ").trim();
}

function parseResult(entry) {
  const label = text(entry.querySelector("strong"));
  const [heading, ...details] = entry.structuredText.split("\n").map(s => s.trim()).filter(Boolean);
  if (!label || !details.length) return null;
  const date = heading.split("·")[1]?.trim() || "";
  const trainers = [];
  for (const link of entry.querySelectorAll('a[href*="profile.php?id="]')) {
    const trainerId = link.getAttribute("href").match(/[?&]id=(\d+)/)?.[1];
    const trainerName = text(link);
    if (trainerId && trainerName) trainers.push({ trainerId, trainerName });
  }
  // Preserve each challenge's units, tied winners and explicit "No winner yet" results.
  return { label, date, result: details.join("\n"), trainers };
}

export function parseWinnersCircle(html) {
  const root = parse(html);
  const results = {};
  for (const card of root.querySelectorAll("article.choice-card")) {
    const title = text(card.querySelector(".choice-card-head"));
    const topic = Object.keys(WINNERS_CIRCLE_TITLES).find(key => WINNERS_CIRCLE_TITLES[key] === title);
    if (!topic) continue;
    const entries = card.querySelectorAll(".choice-card-info p").map(parseResult);
    if (entries.length && entries.every(Boolean)) results[topic] = entries;
  }
  return results;
}

export async function getWinnersCircle(client, topic) {
  const cached = await getLeaderboard({ challenge: CACHE_KEY });
  const now = DateTime.fromMillis(Date.now(), tppcTime);
  if (cached?.payload?.[topic]?.length && cached.updatedAt >= now.startOf("day").toMillis() &&
      now.toMillis() - cached.updatedAt < CACHE_MS) {
    return cached.payload[topic];
  }
  const payload = parseWinnersCircle(await client.fetchPage(WINNERS_CIRCLE_URL));
  if (!payload[topic]?.length) throw new Error("Missing challenge on Winner’s Circle.");
  await upsertLeaderboard({ challenge: CACHE_KEY, payload });
  return payload[topic];
}

// Only count the completed TPPC day, never a provisional leader near midnight.
export async function captureGauntletDay(client) {
  const yesterday = DateTime.fromMillis(Date.now(), tppcTime).minus({ days: 1 });
  const entries = await getWinnersCircle(client, "gauntlet");
  const winners = entries.filter(entry => {
    if (!/^Daily Winners?$/i.test(entry.label)) return false;
    const date = entry.date.replace(/(\d)(st|nd|rd|th)\b/gi, "$1");
    return date === yesterday.toFormat("cccc, LLLL d") || date === yesterday.toFormat("cccc, LLLL d, yyyy");
  }).flatMap(entry => entry.trainers);
  if (!winners.length) return false;
  await recordGauntletDay({ date: yesterday.toISODate(), winners });
  return true;
}
