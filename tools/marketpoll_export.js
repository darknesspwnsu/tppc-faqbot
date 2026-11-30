import { DateTime } from "luxon";

const TPPC_ZONE = "America/New_York";

export function parseMarketPollExportDates(tokens = []) {
  if (tokens.length === 0) return { ok: true, range: {} };
  if (tokens.length > 2) return { ok: false, error: "Use one day or a start and end date, each in YYYY-MM-DD format." };

  const dates = [];
  for (const token of tokens) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(token) && DateTime.fromISO(token, { zone: TPPC_ZONE });
    if (!day || !day.isValid || day.toISODate() !== token) {
      return { ok: false, error: "Enter a valid calendar date in YYYY-MM-DD format." };
    }
    dates.push(day);
  }
  const [start, end = start] = dates;
  if (end < start) return { ok: false, error: "The end date must be on or after the start date." };
  const label = tokens[0] === tokens.at(-1) ? tokens[0] : `${tokens[0]} through ${tokens[1]}`;
  return {
    ok: true,
    range: { startMs: start.toMillis(), endExclusiveMs: end.plus({ days: 1 }).toMillis() },
    label: `${label} (TPPC time)`,
  };
}

// Match the poll table even when the server has no rows or predates bundle polls.
const POLL_COLUMNS = [
  "id", "guild_id", "channel_id", "message_id", "pair_key",
  "left_asset_key", "left_assets_json", "right_asset_key", "right_assets_json",
  "votes_left", "votes_right", "total_votes", "result", "affects_score", "score_mode",
  "started_at_ms", "ends_at_ms", "closed_at_ms", "created_at",
];

function utcTime(milliseconds) {
  if (milliseconds == null || milliseconds === "") return "";
  const date = new Date(Number(milliseconds));
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

function csvField(value) {
  let text = String(value ?? "");
  // Quotes protect field boundaries. The apostrophe makes formula-like text literal.
  if (/^[\t\r\n]|^\s*[=+@-]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function csvLine(values) {
  return values.map(csvField).join(",") + "\r\n";
}

export async function* buildMarketPollCsvParts(pages, { maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("CSV part size must be a positive integer");
  }

  let columns;
  let header;
  let lines = [];
  let size = 0;
  let part = 1;

  function startFile(row) {
    // Include future table columns if the deployed database has added any.
    columns = [...new Set([...POLL_COLUMNS, ...Object.keys(row)])];
    header = "\uFEFF" + csvLine([...columns, "poll_state", "started_at_utc", "ends_at_utc", "closed_at_utc"]);
    size = Buffer.byteLength(header);
    if (size > maxBytes) throw new RangeError("CSV header exceeds the attachment size limit");
  }

  for await (const page of pages) {
    for (const row of page) {
      if (!header) startFile(row);
      const line = csvLine([
        ...columns.map(key => row[key]),
        row.closed_at_ms == null ? "open" : "closed",
        utcTime(row.started_at_ms), utcTime(row.ends_at_ms), utcTime(row.closed_at_ms),
      ]);
      const lineSize = Buffer.byteLength(line);
      if (Buffer.byteLength(header) + lineSize > maxBytes) {
        throw new RangeError("A single MarketPoll row exceeds the attachment size limit");
      }
      if (size + lineSize > maxBytes) {
        yield { attachment: Buffer.from(header + lines.join("")), part, rowCount: lines.length };
        part++;
        lines = [];
        size = Buffer.byteLength(header);
      }
      lines.push(line);
      size += lineSize;
    }
  }
  if (!header) startFile({});
  yield { attachment: Buffer.from(header + lines.join("")), part, rowCount: lines.length };
}
