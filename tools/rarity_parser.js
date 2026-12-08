import { parse } from "node-html-parser";

const SOURCE_URL = "https://www.tppcrpg.net/rarity.html";
const HEADERS = ["rank", "pokemon", "male", "female", "genderless", "ungendered", "total"];

function cleanText(node) {
  return node.textContent.replace(/\s+/g, " ").trim();
}

function cellsInRow(row) {
  return row.childNodes.filter((node) => node.tagName === "TD" || node.tagName === "TH");
}

function isRarityHeader(row) {
  const cells = cellsInRow(row);
  return cells.length === HEADERS.length && cells.every((cell, index) => (
    cleanText(cell).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase() === HEADERS[index]
  ));
}

function parseCount(text, name, column) {
  // Accept plain integers and properly grouped thousands separators.
  if (!/^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)$/.test(text)) {
    throw new Error(`Invalid ${column} count for ${name}`);
  }
  const value = Number(text.replace(/,/g, ""));
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${column} count for ${name}`);
  }
  return value;
}

export function parseRarityHtml(html) {
  const root = parse(String(html ?? ""));
  for (const node of root.querySelectorAll("script, style")) node.remove();

  const banner = root.structuredText.match(/Last\s+Updated:\s*([^\r\n]*)/i)?.[1]?.trim();
  const updated = banner?.match(/^(\d{2}-\d{2}-\d{4})\s+(\d{2}:\d{2})(?:\s+(EST|EDT))?$/i);
  if (!updated) throw new Error("Rarity page is missing a valid Last Updated banner");
  const lastUpdatedText = `${updated[1]} ${updated[2]}${updated[3] ? ` ${updated[3].toUpperCase()}` : ""}`;

  const table = root.querySelectorAll("table").find((candidate) => {
    const firstRow = candidate.querySelector("tr");
    return firstRow && isRarityHeader(firstRow);
  });
  if (!table) throw new Error("Rarity page is missing the expected seven-column table header");

  const rows = table.querySelectorAll("tr").slice(1);
  if (!rows.length) throw new Error("Rarity page contains no Pokémon rows");

  const data = Object.create(null);
  const names = new Set();
  for (const row of rows) {
    const cells = cellsInRow(row);
    if (cells.length !== HEADERS.length || cells.some((cell) => cell.tagName !== "TD")) {
      throw new Error("Rarity page contains an incomplete or invalid Pokémon row");
    }
    const [rankText, name, maleText, femaleText, genderlessText, ungenderedText, totalText] = cells.map(cleanText);
    if (!name) throw new Error("Rarity page contains an unnamed Pokémon row");
    const nameKey = name.normalize("NFC").toLowerCase();
    if (names.has(nameKey)) throw new Error(`Rarity page contains duplicate Pokémon: ${name}`);

    const rank = parseCount(rankText, name, "rank");
    if (rank === 0) throw new Error(`Invalid rank for ${name}`);
    const male = parseCount(maleText, name, "male");
    const female = parseCount(femaleText, name, "female");
    const genderless = parseCount(genderlessText, name, "genderless");
    const ungendered = parseCount(ungenderedText, name, "ungendered");
    const total = parseCount(totalText, name, "total");
    if (total !== male + female + genderless + ungendered) {
      throw new Error(`Rarity total does not match gender counts for ${name}`);
    }
    data[name] = { rank, male, female, genderless, ungendered, total };
    names.add(nameKey);
  }

  return { meta: { source: SOURCE_URL, lastUpdatedText, count: names.size }, data };
}
