// TPPC trainer profile markup shared by trainer search and both box commands.
import { parse } from "node-html-parser";

function text(node) {
  return String(node?.text || "").replace(/\s+/g, " ").trim();
}

export function parseProfileHeading(root) {
  const heading = text(root.querySelector("h1.stage-title"));
  const match = /^Trainer\s+#([\d,]+)\s*[-–—]\s*(.+)$/i.exec(heading);
  if (!match) return null;
  return { id: match[1].replace(/,/g, ""), name: match[2] };
}

function legacyTrainerName(root) {
  for (const label of root.querySelectorAll("strong")) {
    if (text(label).toLowerCase() !== "trainer name:") continue;
    for (let node = label.nextSibling; node; node = node.nextSibling) {
      const name = text(node);
      if (name) return name;
    }
  }
  return "";
}

function parseBoxEntry(li) {
  const line = text(li).replace(/&#9794;|&#x2642;/gi, "♂").replace(/&#9792;|&#x2640;/gi, "♀");
  const level = /\(Level:\s*(\d+|\d{1,3}(?:,\d{3})+)\)$/i.exec(line);
  if (!level) throw new Error("Missing or invalid Pokémon level in trainer box.");
  const label = line.slice(0, level.index);
  const name = label.replace(/\(\?\)|[♀♂]/g, "").replace(/\s+/g, " ").trim();
  if (!name) throw new Error("Missing Pokémon name in trainer box.");

  // v9 mixes variants within each of the u/n/y classes. The capital letter
  // after a variant distinguishes DarkRaichu from the species Darkrai.
  const legacy = /(?:^|\s)([NSDG])(?:\s|$)/.exec(li.getAttribute("class") || "");
  const hasVariant = /^(?:Golden|Shiny|Dark)(?=[A-Z])/.test(name);
  return {
    variant: legacy?.[1] || (hasVariant ? name[0] : "N"),
    name,
    level: level[1].replace(/,/g, ""),
    gender: label.match(/[♀♂]/)?.[0] || "",
    unknown: label.includes("(?)"),
  };
}

export function parseTrainerBox(html, expectedId) {
  const root = parse(String(html || ""));
  const trainer = parseProfileHeading(root);
  if (trainer && expectedId != null && Number(trainer.id) !== Number(expectedId)) {
    throw new Error("Unexpected trainer ID on profile page.");
  }
  const list = root.querySelector("ul.profile-box-list") || root.querySelector("ul#allPoke");
  if (!list) throw new Error("Missing trainer box on profile page.");

  const rows = list.querySelectorAll("li");
  const empty = rows.length === 1 && /^(?:no pok[eé]mon\b|(?:this |the )?box is empty\b)/i.test(text(rows[0]));
  // Avoid sending an incomplete inventory if the page structure changes.
  return {
    entries: empty ? [] : rows.map(parseBoxEntry),
    trainerName: trainer?.name || legacyTrainerName(root),
  };
}

export async function fetchViewboxEntries(client, id) {
  const url = "https://www.tppcrpg.net/profile.php?id=" + encodeURIComponent(id) + "&View=All";
  return parseTrainerBox(await client.fetchPage(url), id);
}
