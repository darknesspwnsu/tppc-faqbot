import { PermissionsBitField } from "discord.js";
import { isProtectedShopRole } from "../configs/cosmetic_shop.js";
import verificationConfig from "../configs/verification_config.json" with { type: "json" };
import { RichardRoleError } from "./richard_role_store.js";

export function validateRichardRole(guild, role) {
  if (!role) throw new RichardRoleError("That role no longer exists. Select a new role with /richardrole enable.");
  const verification = verificationConfig.guilds[guild.id];
  if (role.id === guild.id || role.managed || Object.keys(role.tags || {}).length ||
      isProtectedShopRole(guild.id, role.id) || verification?.adminRoleIds?.includes(role.id) ||
      verification?.approvalRoles?.some(approval => approval.id === role.id)) {
    throw new RichardRoleError("Choose a dedicated Richard role. This role is reserved for another purpose.");
  }
  if (role.permissions.bitfield !== 0n || guild.channels.cache.some(channel =>
    channel.permissionOverwrites?.cache.get(role.id)?.allow.bitfield > 0n)) {
    throw new RichardRoleError("Choose a Richard role that grants no server or channel permissions.");
  }
  if (!guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles) || !role.editable) {
    throw new RichardRoleError("Give Spectreon Manage Roles and place its highest role above the Richard role.");
  }
}
