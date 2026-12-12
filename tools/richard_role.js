import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { assertRewardsAccess, privateReply, RewardsAccessError } from "../shared/rewards_interactions.js";
import { configureRichardRole, getRichardSettings, RichardRoleError, withRichardGuildLock } from "./richard_role_store.js";
import { validateRichardRole } from "./richard_role_validation.js";
import { syncRichardRole } from "./richard_role_worker.js";
import { refreshGuild } from "./shop_actions.js";

function definition() {
  return new SlashCommandBuilder()
    .setName("richardrole").setDescription("Manage the role for the member with the most wallet points").setDMPermission(false)
    .addSubcommand(sub => sub.setName("enable").setDescription("Award the Richard role and keep it up to date")
      .addRoleOption(option => option.setName("role").setDescription("Richard role to use (omit to reuse the saved role)")))
    .addSubcommand(sub => sub.setName("disable").setDescription("Remove the Richard title and keep the selected role for later"))
    .addSubcommand(sub => sub.setName("status").setDescription("Check the Richard role, its holder, and any pending handoff"))
    .toJSON();
}

function statusCard(settings) {
  const card = new EmbedBuilder().setTitle("Richard role").setColor(settings?.enabled ? 0xd4a52a : 0x737783);
  if (!settings?.roleId) {
    card.setDescription("Disabled. When the role is ready, choose it with `/richardrole enable`.");
  } else {
    card.setDescription(settings.enabled ? "Enabled. The highest wallet balance above 50 points wins. The first member to reach a tied balance holds the role." : "Disabled.");
    card.addFields(
      { name: "Selected role", value: `<@&${settings.roleId}>`, inline: true },
      { name: "Last confirmed holder", value: settings.holderId ? `<@${settings.holderId}>` : "None", inline: true },
    );
  }
  if (settings?.lastError) card.addFields({ name: "Needs attention", value: settings.lastError });
  else if (settings?.pending) card.addFields({ name: "Update pending", value: "Spectreon will check the role assignment again shortly." });
  return { embeds: [card] };
}

async function updateSettings(guild, enabled, selectedRoleId) {
  return withRichardGuildLock(guild.id, async db => {
    const current = await getRichardSettings(guild.id, db);
    if (!enabled && !current?.enabled) return current;
    const roleId = selectedRoleId || current?.roleId;
    if (enabled) {
      if (!roleId) throw new RichardRoleError("Choose a Discord role the first time you run /richardrole enable.");
      await refreshGuild(guild);
      let role;
      try {
        role = await guild.roles.fetch(roleId, { force: true });
      } catch (error) {
        if (error.code !== 10011) throw error; // Unknown Role
      }
      validateRichardRole(guild, role);
    }
    return configureRichardRole(guild.id, { enabled, roleId }, db);
  });
}

export function registerRichardRole(register) {
  register.slash(definition(), async ({ interaction }) => {
    try {
      assertRewardsAccess(interaction, "richardrole", "richardrole");
      if (!isAdminOrPrivileged(interaction, { allowManageGuild: false })) {
        throw new RichardRoleError("Only administrators and configured privileged members can manage the Richard role.");
      }
    } catch (error) {
      if (error instanceof RichardRoleError || error instanceof RewardsAccessError) return privateReply(interaction, error.message);
      throw error;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();
    let response;
    try {
      if (sub === "status") {
        response = statusCard(await getRichardSettings(interaction.guildId));
      } else {
        const enabled = sub === "enable";
        if (!enabled && sub !== "disable") throw new RichardRoleError("Choose enable, disable, or status.");
        const selectedRoleId = enabled ? interaction.options.getRole("role")?.id : null;
        const settings = await updateSettings(interaction.guild, enabled, selectedRoleId);
        response = statusCard(settings);
        if (settings?.pending) {
          try {
            response = statusCard(await syncRichardRole(interaction.guild) ?? settings);
          } catch (error) {
            logger.error("richardrole.sync.failed", { guildId: interaction.guildId, error: logger.serializeError(error) });
            response = "The settings were saved. Spectreon will retry the role update. Check /richardrole status for the result.";
          }
        }
      }
    } catch (error) {
      if (error instanceof RichardRoleError) response = error.message;
      else {
        logger.error("richardrole.command.failed", { guildId: interaction.guildId, error: logger.serializeError(error) });
        response = "The Richard role settings are unavailable. Try /richardrole status again shortly.";
      }
    }
    return privateReply(interaction, response);
  }, { category: "Tools", admin: true });
}
