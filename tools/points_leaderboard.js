import { listWalletLeaderboard } from "./points_store.js";
import { logger } from "../shared/logger.js";

export function registerWalletLeaderboard(register) {
  register.expose({
    logicalId: "points.leaderboard",
    name: "walletleaderboard",
    handler: async ({ message, rest }) => {
      if (!message?.guildId) return;
      const raw = String(rest || "").trim();
      const limit = raw ? Number(raw) : 10;
      if ((raw && !/^\d+$/.test(raw)) || !Number.isInteger(limit) || limit < 1 || limit > 25) {
        await message.reply("Usage: `!lb [1-25]` or `!lb points [1-25]`.");
        return;
      }

      try {
        const rows = await listWalletLeaderboard(message.guildId, limit);
        const lines = rows.map((row, index) =>
          `${index + 1}. <@${row.userId}> — **${row.balance.toLocaleString("en-US")}** points`
        );
        await message.reply({
          content: [
            "**Spectreon points leaderboard**",
            "Current wallet balances in this server.",
            "",
            ...(lines.length ? lines : ["No positive wallet balances yet."]),
          ].join("\n"),
          allowedMentions: { parse: [], repliedUser: false },
        });
      } catch (err) {
        logger.error("points.leaderboard.failed", { guildId: message.guildId, error: logger.serializeError(err) });
        await message.reply("Points rankings are unavailable right now. Please try again later.");
      }
    },
    opts: { hideFromHelp: true },
  });
}
