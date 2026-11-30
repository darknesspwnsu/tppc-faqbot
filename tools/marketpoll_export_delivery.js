import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sendDm } from "../shared/dm.js";
import { logger } from "../shared/logger.js";
import { buildMarketPollCsvParts } from "./marketpoll_export.js";
import { iterateMarketPollExportPages } from "./marketpoll_store.js";

const activeGuilds = new Set();

// Finish the database read before uploading. Discord's rate-limit waits can
// outlast a database transaction, especially when several files are needed.
export async function deliverMarketPollExport(message, { range, label = "all dates" }) {
  const { guildId, author } = message;
  if (activeGuilds.has(guildId)) return "A MarketPoll export is already running for this server. Try again after it finishes.";
  activeGuilds.add(guildId);
  let directory;
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "marketpoll-"));
    const pages = iterateMarketPollExportPages({ guildId, ...range });
    const parts = [];
    let totalRows = 0;
    for await (const { attachment, part, rowCount } of buildMarketPollCsvParts(pages)) {
      const file = path.join(directory, `${part}.csv`);
      await fs.writeFile(file, attachment, { mode: 0o600 });
      parts.push({ file, part, rowCount });
      totalRows += rowCount;
    }

    for (const { file, part, rowCount } of parts) {
      const name = `marketpoll-${guildId}-${message.id}-part-${part}.csv`;
      const content = [
        `MarketPoll export for server ${guildId} · ${label} · part ${part} of ${parts.length} · ${rowCount} of ${totalRows} polls.`,
        ...(part === 1 ? ["When importing into a spreadsheet, set the ID columns to text to preserve every digit."] : []),
      ].join("\n");
      const result = await sendDm({
        user: author,
        feature: "marketpoll_export",
        payload: { content, files: [{ attachment: file, name }] },
      });
      if (!result.ok) {
        const retry = Number(result.code) === 50007
          ? "Allow direct messages from this server, then run the command again."
          : "Run the command again to request a fresh export.";
        return `MarketPoll export incomplete. Discord confirmed ${part - 1} of ${parts.length} files. ${retry}`;
      }
    }
    return `Sent all ${totalRows} MarketPoll records to your DMs in ${parts.length} CSV file${parts.length === 1 ? "" : "s"}.`;
  } catch (error) {
    logger.error("marketpoll.export.failed", { guildId, error: logger.serializeError(error) });
    return "I couldn’t prepare the MarketPoll export. Please try again.";
  } finally {
    try {
      if (directory) await fs.rm(directory, { recursive: true, force: true });
    } catch (error) {
      logger.error("marketpoll.export.cleanup_failed", { guildId, error: logger.serializeError(error) });
    } finally {
      activeGuilds.delete(guildId);
    }
  }
}
