import { parse } from "node-html-parser";
import { loadChallengeView } from "./challenge_cache.js";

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

function text(node) {
  return (node?.text || "").replace(/\s+/g, " ").trim();
}

function parseResult(entry) {
  const label = text(entry.querySelector("strong"));
  const [heading, ...details] = entry.structuredText.split("\n").map(s => s.trim()).filter(Boolean);
  if (!label || !details.length) return null;
  const date = heading.split("·")[1]?.trim() || "";
  // Preserve each challenge's units, tied winners and explicit "No winner yet" results.
  return { label, date, result: details.join("\n") };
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

const WINNERS_PAGE = {
  url: WINNERS_CIRCLE_URL,
  parsers: { [CACHE_KEY]: parseWinnersCircle },
  // Results fetched during rollover can be displayed once, but never saved.
  allowUncachedRollover: true,
};

export async function getWinnersCircle(client, topic) {
  const { payload } = await loadChallengeView(client, WINNERS_PAGE, CACHE_KEY,
    data => Array.isArray(data?.[topic]) && data[topic].length > 0, CACHE_MS);
  return payload[topic];
}
