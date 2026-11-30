import { logger } from "../shared/logger.js";

const DEFAULT_REACTIONS = ["👍", "👎"];
const USAGE = "Usage: `!vote`, `!vote range A:E`, or `!vote range 1:5`. Use an ascending range within A-Z or 0-10, with at most 20 choices.";

function voteReactions(rest) {
  const input = String(rest ?? "").trim();
  if (!input) return DEFAULT_REACTIONS;

  const range = input.match(/^range\s+([a-z]|10|[0-9]):([a-z]|10|[0-9])$/i);
  if (!range) return null;
  const [, first, last] = range;
  const letters = /^[a-z]$/i.test(first) && /^[a-z]$/i.test(last);
  const numbers = /^\d+$/.test(first) && /^\d+$/.test(last);
  if (!letters && !numbers) return null;

  const start = letters ? first.toUpperCase().charCodeAt(0) - 65 : Number(first);
  const end = letters ? last.toUpperCase().charCodeAt(0) - 65 : Number(last);
  if (start > end || end - start + 1 > 20) return null;

  return Array.from({ length: end - start + 1 }, (_, index) => {
    const value = start + index;
    if (letters) return String.fromCodePoint(0x1F1E6 + value);
    return value === 10 ? "🔟" : `${value}\uFE0F\u20E3`;
  });
}

export function registerVote(register) {
  register(
    "!vote",
    async ({ message, rest }) => {
      if (!message.guild) return;

      const reactions = voteReactions(rest);
      if (!reactions) {
        await message.reply(USAGE);
        return;
      }

      const guildId = message.guild.id;
      const channelId = message.channelId ?? message.channel.id;
      const reference = message.reference;
      const referenceId = reference?.messageId;
      if (referenceId && ((reference.channelId && reference.channelId !== channelId) ||
          (reference.guildId && reference.guildId !== guildId))) {
        await message.reply("I can only add votes to a message in this channel.");
        return;
      }

      let target;
      try {
        if (referenceId) {
          target = await message.channel.messages.fetch(referenceId);
        } else {
          const previous = await message.channel.messages.fetch({ limit: 1, before: message.id });
          target = previous.first();
        }
      } catch (err) {
        logger.warn("tools.vote.target_fetch_failed", {
          guildId,
          channelId,
          error: logger.serializeError(err),
        });
      }

      if (!target) {
        await message.reply(referenceId
          ? "I couldn't find that replied-to message in this channel."
          : "I couldn't find an earlier message in this channel to vote on.");
        return;
      }
      if (target.channelId !== channelId || target.guildId !== guildId) {
        await message.reply("I can only add votes to a message in this channel.");
        return;
      }

      try {
        for (const emoji of reactions) await target.react(emoji);
      } catch (err) {
        logger.warn("tools.vote.reaction_failed", {
          guildId,
          channelId,
          error: logger.serializeError(err),
        });
        await message.reply("I couldn't add all vote reactions. Check my reaction permissions and access to those emoji.");
        return;
      }

      try {
        await message.delete();
      } catch (err) {
        logger.warn("tools.vote.cleanup_failed", {
          guildId,
          channelId,
          error: logger.serializeError(err),
        });
        await message.reply("Votes added, but I couldn't delete your command message.");
      }
    },
    "!vote [range A:E|1:5] — add vote reactions to a replied-to message or the previous message"
  );
}
