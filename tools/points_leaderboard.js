import { listWalletLeaderboard } from "./points_store.js";
import { logger } from "../shared/logger.js";
import { buildLeaderboardReply } from "../shared/leaderboard_embed.js";

export function registerWalletLeaderboard(register) {
  register.expose({
    logicalId: "points.leaderboard",
    name: "walletleaderboard",
    handler: async ({ message, rest }) => {
      if (!message?.guildId) return;
      const raw = String(rest || "").trim();
      const limit = raw ? Number(raw) : 10;
      if ((raw && !/^\d+$/.test(raw)) || !Number.isInteger(limit) || limit < 1 || limit > 25) {
        await message.reply("Usage: `!lb points [1-25]` (or `!lb <1-25>`).");
        return;
      }

      try {
        const rows = await listWalletLeaderboard(message.guildId, limit);
        await message.reply(buildLeaderboardReply({
          title: "Spectreon points leaderboard",
          rows: rows.map(row => ({ userId: row.userId, value: row.balance })),
          emptyText: "No positive wallet balances yet. Earn points through trivia, loot, and Pokeword.",
          footer: "Current wallet balances · This server",
        }));
      } catch (err) {
        logger.error("points.leaderboard.failed", { guildId: message.guildId, error: logger.serializeError(err) });
        await message.reply("Points rankings are unavailable right now. Please try again later.");
      }
    },
    opts: { hideFromHelp: true },
  });
}
