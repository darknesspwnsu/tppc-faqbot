import { PermissionsBitField } from "discord.js";
import { tsImport } from "tsx/esm/api";

// Load only this TypeScript config through tsx; node bot.js still works on the
// supported Node versions without enabling a loader for the whole application.
let PRIVILEGED_ACCESS = {};

try {
  const { default: config } = await tsImport("./configs/privileged_users.ts", {
    parentURL: import.meta.url,
    tsconfig: false,
  });
  const isStringArray = (value) => Array.isArray(value) && value.every((id) => typeof id === "string");
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      !Object.values(config).every((entry) => entry &&
        isStringArray(entry.users) && isStringArray(entry.roles))) {
    throw new TypeError("Privileged access must map server IDs to user and role ID arrays.");
  }
  PRIVILEGED_ACCESS = config;
  console.log("[AUTH] Loaded privileged users and roles:", Object.keys(PRIVILEGED_ACCESS));
} catch (err) {
  console.warn("[AUTH] Could not load configs/privileged_users.ts — privileged users and roles disabled");
  PRIVILEGED_ACCESS = {};
}

function isAdmin(message, allowManageGuild) {
  const permissions = message.memberPermissions ?? message.member?.permissions;
  if (permissions == null) return false;
  try {
    // Uncached interactions can contain a raw permission bitfield string.
    const perms = typeof permissions.has === "function"
      ? permissions : new PermissionsBitField(permissions);
    return perms.has(PermissionsBitField.Flags.Administrator) ||
      (allowManageGuild && perms.has(PermissionsBitField.Flags.ManageGuild));
  } catch {
    return false;
  }
}

function isPrivileged(message) {
  const gid = message.guildId || message.guild?.id;
  const uid = message.user?.id || message.member?.user?.id || message.author?.id;
  if (!gid || !uid) return false;

  const access = PRIVILEGED_ACCESS[gid];
  if (!access) return false;
  if (access.users.includes(uid)) return true;

  const roles = message.member?.roles;
  if (Array.isArray(roles)) return access.roles.some((id) => roles.includes(id));
  if (typeof roles?.cache?.has === "function") return access.roles.some((id) => roles.cache.has(id));
  return false;
}

export function isAdminOrPrivileged(message, { administratorOnly = false, allowManageGuild = true } = {}) {
  return isAdmin(message, !administratorOnly && allowManageGuild) || (!administratorOnly && isPrivileged(message));
}

// A permissionless Discord role may still grant privileged bot access.
export function isPrivilegedRole(guildId, roleId) {
  return PRIVILEGED_ACCESS[guildId]?.roles.includes(roleId) ?? false;
}
