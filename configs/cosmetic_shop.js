import { isPrivilegedRole } from "../auth.js";
import { CONTEST_ROLES_BY_GUILD, CONTEST_TOGGLE_ROLE_BY_GUILD } from "./contest_roles.js";

// Add existing staff, custom booster, and other special role IDs here so they
// cannot become shop listings, even when they grant no Discord permissions.
// Use quoted server IDs mapped to arrays of quoted role IDs; restart after edits.
// Example: "server_id": ["special_role_id"],
export const SHOP_PROTECTED_ROLES_BY_GUILD = {};

export function isProtectedShopRole(guildId, roleId) {
  return isPrivilegedRole(guildId, roleId) ||
    (SHOP_PROTECTED_ROLES_BY_GUILD[guildId] || []).includes(roleId) ||
    CONTEST_TOGGLE_ROLE_BY_GUILD[guildId] === roleId ||
    Object.values(CONTEST_ROLES_BY_GUILD[guildId] || {}).some(config => config.roleId === roleId);
}
