// rpg/findmyid.js
//
// Slash-only helper to find RPG trainer IDs by name.

import { MessageFlags } from "discord.js";
import { parse } from "node-html-parser";

import { createRpgClientFactory } from "./client_factory.js";
import { requireRpgCredentials } from "./credentials.js";
import { parseProfileHeading } from "./profile.js";

const FIND_MY_ID_URL = "https://www.tppcrpg.net/view_profile.php";

function getText(node) {
  if (!node) return "";
  return String(node.text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseIdFromHref(href) {
  try {
    const url = new URL(href, FIND_MY_ID_URL);
    if (!/^(?:www\.)?tppcrpg\.net$/i.test(url.hostname) || url.pathname !== "/profile.php") return "";
    const id = url.searchParams.get("id");
    return /^\d+$/.test(id) ? id : "";
  } catch {
    return "";
  }
}

function parseFindMyIdMatches(html) {
  const root = parse(String(html || ""));
  let results = root.querySelector("ul.trainer-matches");
  if (!results) {
    // A v9 search with zero matches has only the heading. Never pick up
    // unrelated profile links from the navigation or the logged-in trainer.
    if (root.querySelector("h2.trainer-search-heading")) return [];
    const profile = parseProfileHeading(root);
    if (profile) return [profile];
    results = root.querySelector("table.m");
    if (!results) {
      if (/\bno (?:trainer )?matches\b/i.test(getText(root))) return [];
      throw new Error("Trainer search results missing.");
    }
  }

  const matches = [];
  const seen = new Set();
  for (const link of results.querySelectorAll("a")) {
    const name = getText(link);
    const id = parseIdFromHref(link.getAttribute("href"));
    if (!name || !id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    matches.push({ name, id });
  }
  if (!matches.length && results.querySelector("li")) throw new Error("Unreadable trainer matches.");
  return matches;
}

async function fetchFindMyIdMatches(client, name) {
  const form = new URLSearchParams();
  form.set("Trainer", name);
  const html = await client.fetchForm(FIND_MY_ID_URL, form);
  return parseFindMyIdMatches(html);
}

export function registerFindMyId(register) {
  const getClient = createRpgClientFactory();

  register(
    "!findmyid",
    async ({ message }) => {
      if (!message.guildId) return;
      await message.reply("Use `/findmyid name:<name>` to search for a trainer ID.");
    },
    "!findmyid — usage for the trainer ID lookup",
    { hideFromHelp: true }
  );

  register.slash(
    {
      name: "findmyid",
      description: "Find TPPC RPG trainer IDs by name",
      options: [
        {
          type: 3, // STRING
          name: "name",
          description: "Trainer name to search for",
          required: true,
        },
      ],
    },
    async ({ interaction }) => {
      const name = String(interaction.options?.getString?.("name") || "").trim();
      if (!name) {
        await interaction.reply({ content: "Please provide a trainer name.", flags: MessageFlags.Ephemeral });
        return;
      }

      if (!requireRpgCredentials("/findmyid")) {
        await interaction.reply({
          content: "❌ RPG credentials are not configured.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      // The shared RPG client may need to queue and log in before searching.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let matches;
      try {
        matches = await fetchFindMyIdMatches(getClient(), name);
      } catch (err) {
        console.error("[rpg] findmyid failed:", err);
        await interaction.editReply({
          content: "Failed to fetch trainer matches. Please try again later.",
        });
        return;
      }

      let content;
      if (!matches.length) {
        content = `❌ No trainer matches found for "${name}".`;
      } else if (matches.length === 1) {
        content = `✅ Match found! ${matches[0].name} — ${matches[0].id}`;
      } else {
        const lines = matches.map((m) => `• ${m.name} — ${m.id}`);
        content = `☑️ Matches found!\n${lines.join("\n")}`;
      }
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    }
  );
}

export { fetchFindMyIdMatches };

export const __testables = { parseFindMyIdMatches, parseIdFromHref };
