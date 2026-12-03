import { MessageFlags } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { COMMAND_CHANNEL_POLICY_BY_GUILD, DEFAULT_SLASH_EXPOSURE, SLASH_EXPOSURE_BY_GUILD } from "../configs/command_exposure.js";

export class RewardsAccessError extends Error {}

// Components are dispatched independently of slash commands, so each click
// checks the current exposure and channel settings again.
export function assertRewardsAccess(interaction, commandName, logicalId) {
  const { guildId, channelId } = interaction;
  if (!guildId) throw new RewardsAccessError("Use this command in a server.");
  if ((SLASH_EXPOSURE_BY_GUILD[guildId]?.[commandName] ?? DEFAULT_SLASH_EXPOSURE) === "off") {
    throw new RewardsAccessError("This command is not available in this server.");
  }
  if (!channelId) return;
  const allowed = String(process.env.ALLOWED_CHANNEL_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(channelId))) {
    throw new RewardsAccessError("Use this command in a bot-enabled channel.");
  }
  const policy = COMMAND_CHANNEL_POLICY_BY_GUILD[guildId]?.[logicalId];
  if (!policy || (policy.allowAdminBypass && isAdminOrPrivileged(interaction))) return;
  const denied = Array.isArray(policy.deny) && policy.deny.map(String).includes(String(channelId));
  const outsideAllow = Array.isArray(policy.allow) && policy.allow.length && !policy.allow.map(String).includes(String(channelId));
  if (denied || outsideAllow) throw new RewardsAccessError("This command is not available in this channel.");
}

export async function privateReply(interaction, payload) {
  const response = typeof payload === "string" ? { content: payload } : payload;
  const allowedMentions = { parse: [], repliedUser: false };
  if (interaction.replied) return interaction.followUp({ ...response, allowedMentions, flags: (Number(response.flags) || 0) | MessageFlags.Ephemeral });
  if (interaction.deferred) {
    const { flags, ...edit } = response;
    return interaction.editReply({ ...edit, ...(flags ? { flags: Number(flags) & ~MessageFlags.Ephemeral } : {}), allowedMentions });
  }
  return interaction.reply({ ...response, allowedMentions, flags: (Number(response.flags) || 0) | MessageFlags.Ephemeral });
}
