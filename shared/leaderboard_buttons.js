import { ButtonStyle, ComponentType } from "discord.js";

// Each row maps stable action IDs to button labels. Aliases share a board.
export const LB_NAV = "lb_nav:";
export const INFO_NAV = "info_nav:";

// Each challenge has one ordered set of tabs, shared by every entry point.
// The third column is the same command that a reader can type directly.
const challenges = {
  gauntlet: [[
    ["standings", "Standings", "!lb gauntlet"],
    ["winners", "Winner’s Circle", "!info gauntlet"],
  ]],
  safarizone: [[
    ["standings", "Daily", "!lb safarizone"],
    ["weekly", "Weekly", "!lb safarizone weekly"],
    ["winners", "Winner’s Circle", "!info safari"],
  ]],
  speedtower: [[
    ["standings", "Standings", "!lb speedtower"],
    ["hof", "Hall of Fame", "!lb speedtower hof"],
    ["tiers", "Tiers", "!info speed tiers"],
    ["winners", "Winner’s Circle", "!info speed"],
  ]],
  roulette: [[
    ["standings", "Daily", "!lb roulette"],
    ["weekly", "Weekly", "!lb roulette weekly"],
    ["monthly", "Monthly", "!lb roulette monthly"],
    ["winners", "Winner’s Circle", "!info br"],
  ]],
  radio: [
    [
      ["standings", "Trainers", "!lb radio"],
      ["10", "Top 10", "!lb radio 10"],
      ["factions", "Factions", "!lb radio factions"],
      ["lastweek", "Last Week", "!lb radio lastweek"],
    ],
    [
      ["antenna", "Antenna", "!info radio antenna"],
      ["requests", "Requests", "!info radio requests"],
      ["pokemon", "Pokémon", "!info radio pokemon"],
      ["item", "Item", "!info radio item"],
      ["winners", "Winner’s Circle", "!info radio"],
    ],
  ],
  tc: [[
    ["standings", "Standings", "!lb tc"],
    ["restrictions", "Restrictions", "!info tc"],
    ["find", "Check Eligibility", "!info tc"],
  ]],
};
const topicKeys = { safari: "safarizone", speed: "speedtower", br: "roulette" };
const challengeKey = topic => Object.hasOwn(topicKeys, topic) ? topicKeys[topic] : topic;

// Keep long lists on the same message. Page buttons re-read the selected tab
// and use the original card's expiry, without storing per-message sessions.
export function challengeCard(message, topic, active, pages, limit) {
  const key = challengeKey(topic);
  const rows = challenges[key];
  const current = Math.min(message.challengePage || 1, pages.length);
  // Bind every control to the command author, including after a page or tab change.
  const ownerId = message.author?.id;
  if (!ownerId) return pages[current - 1];
  const buttonId = action => `${LB_NAV}${key}:${action}:u${ownerId}`;
  const components = rows.map(row => ({
    type: ComponentType.ActionRow,
    components: row.map(([action, label]) => ({
      type: ComponentType.Button,
      custom_id: buttonId(action),
      label,
      style: action === active ? ButtonStyle.Primary : ButtonStyle.Secondary,
      disabled: action === active && action !== "find",
    })),
  }));
  if (pages.length > 1) {
    const count = key === "radio" && active === "standings" && limit ? `-${limit}` : "";
    const pager = (label, number) => ({
      type: ComponentType.Button, style: ButtonStyle.Secondary, label,
      custom_id: `${buttonId(active)}:p${number}${count}`,
      disabled: number < 1 || number > pages.length,
    });
    components.push({
      type: ComponentType.ActionRow,
      components: [pager("Previous", current - 1), pager("Next", current + 1)],
    });
  }
  return { ...pages[current - 1], components };
}

// Accept only known challenge actions. Old standalone controls are inactive.
export function resolveView(id) {
  const match = /^(?:lb_nav|info_nav):([a-z]+):([a-z0-9]+):u(\d{17,20})(?::p([1-9]\d{0,3})(?:-(10|[1-9]))?)?$/.exec(id);
  if (!match) return null;
  const [, topic, action, ownerId, page, limit] = match;
  const key = challengeKey(topic);
  if (!Object.hasOwn(challenges, key)) return null;
  const tab = challenges[key].flat().find(([id]) => id === action);
  if (!tab) return null;
  const [, label, command] = tab;
  const view = { action, label, ownerId, base: command };
  if (!page) return view;
  if (action === "find" || (limit && (key !== "radio" || action !== "standings"))) return null;
  return { ...view, base: limit ? command + " " + limit : command, page: Number(page) };
}
