import { PermissionsBitField } from "discord.js";
import { isProtectedShopRole } from "../configs/cosmetic_shop.js";
import { logger } from "../shared/logger.js";
import * as store from "./shop_store.js";
import { SHOP_PRESETS } from "./shop_catalogue.js";

const activeUsers = new Set();

export async function withShopActionLock(guildId, userId, action) {
  const key = `${guildId}:${userId}`;
  if (activeUsers.has(key)) throw new store.ShopError("Your previous shop action is still processing.");
  activeUsers.add(key);
  try { return await action(); }
  finally { activeUsers.delete(key); }
}

export function validateCosmeticRole(role, guild) {
  if (!role || role.id === guild.id || role.managed || Object.keys(role.tags || {}).length ||
      role.permissions.bitfield !== 0n || isProtectedShopRole(guild.id, role.id)) {
    throw new store.ShopError("Choose a dedicated cosmetic role with no permissions. Everyone, managed, booster, staff, and protected special roles cannot be sold or switched by the shop.");
  }
  if (!guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles) || !role.editable) {
    throw new store.ShopError("The bot needs Manage Roles and its highest role must be above this cosmetic role.");
  }
  if (guild.channels.cache.some(channel => channel.permissionOverwrites?.cache.get(role.id)?.allow.bitfield > 0n)) {
    throw new store.ShopError("Shop roles must have no channel permission grants. Choose a role used only for cosmetics.");
  }
}

export function validateAppearance(role, guild, presetId) {
  const preset = SHOP_PRESETS.find(item => item.id === presetId);
  const hasIcon = Boolean(role.icon || role.unicodeEmoji);
  const hasGradient = role.colors?.secondaryColor != null;
  if ((hasIcon || (preset && preset.category !== "gradient")) && !guild.features.includes("ROLE_ICONS")) {
    throw new store.ShopError("This server does not currently support role icons. Ask an admin to enable them before listing this style.");
  }
  if ((hasGradient || preset?.category === "gradient") && !guild.features.includes("ENHANCED_ROLE_COLORS")) {
    throw new store.ShopError("This server does not currently support gradient role colours. Keep this listing paused until they are available.");
  }
  if (preset && (preset.category === "gradient" ? !hasGradient : !hasIcon)) {
    throw new store.ShopError("Configure this preset's icon or gradient on its dedicated Discord role first.");
  }
}

export async function refreshGuild(guild) {
  await guild.fetch();
  await guild.members.fetchMe({ force: true });
  await guild.channels.fetch();
}

function requireSettledPurchases(receipts, retryId) {
  if (receipts.some(row => row.state !== "owned" && !(row.item_id === retryId && row.state === "pending"))) {
    throw new store.ShopError("Finish or refund your pending shop action before changing styles. Open /inventory to retry or /refund to cancel.");
  }
}

// Only completed purchases belonging to this member are eligible for removal.
// Preflight all roles before any mutation; singular Discord calls preserve other roles.
async function rolesToRemove(guild, member, receipts) {
  const roles = [];
  for (const row of receipts) {
    if (row.state !== "owned" || !member.roles.cache.has(row.role_id)) continue;
    const role = await guild.roles.fetch(row.role_id, { force: true });
    if (role) {
      validateCosmeticRole(role, guild);
      roles.push(role.id);
    }
  }
  return roles;
}

async function applyStyle(member, roleId, removeIds = []) {
  if (roleId) await member.roles.add(roleId, "Points shop style selection");
  for (const id of removeIds) await member.roles.remove(id, "Points shop style selection");
}

export async function purchase(message, itemId, expected = {}) {
  const guildId = message.guildId;
  const userId = message.author.id;
  const receipts = await store.listPurchases(guildId, userId);
  requireSettledPurchases(receipts, itemId);
  const receipt = receipts.find(row => row.item_id === itemId);
  if (expected.pendingOnly && receipt?.state !== "pending") {
    throw new store.ShopError("That purchase is no longer pending. Open /inventory to see your collection.");
  }
  const item = receipt || (await store.listItems(guildId)).find(row => row.item_id === itemId && row.enabled);
  if (!item) throw new store.ShopError("This item is unavailable.");
  if (expected.roleId !== undefined && item.role_id !== expected.roleId) {
    throw new store.ShopError("This style changed since you opened the panel. Open /shop or /inventory again.");
  }
  if (item.role_id === null) throw new store.ShopError("Open /shop to buy this inventory item.");
  await refreshGuild(message.guild);
  const role = await message.guild.roles.fetch(item.role_id, { force: true });
  validateCosmeticRole(role, message.guild);
  validateAppearance(role, message.guild, item.item_id);
  const member = await message.guild.members.fetch({ user: userId, force: true });
  if (!receipt && member.roles.cache.has(role.id)) throw new store.ShopError("You already have this role outside the shop; you cannot buy or refund it here.");
  const quote = { ...expected, roleId: role.id };
  if (receipt) quote.pendingOnly = true;
  const row = await store.reservePurchase(guildId, userId, itemId, quote);
  try {
    await applyStyle(member, row.role_id);
    await store.finishPurchase(guildId, userId, itemId);
  } catch (err) {
    logger.error("shop.purchase.pending", { guildId, userId, itemId, error: logger.serializeError(err) });
    throw new store.ShopError("Your payment is saved, but the role update is pending. Open /inventory and choose Retry purchase without paying again, or open /refund to cancel for a full refund.");
  }
  return `Purchased and equipped **${itemId}** permanently for **${row.price} points**. Your other equipped styles stay equipped. Refund: **${Math.floor(row.price * row.refund_percent / 100)} points**.`;
}

async function changeStyle(message, itemId, expectedRoleId, { unequip = false } = {}) {
  const receipts = await store.listPurchases(message.guildId, message.author.id);
  requireSettledPurchases(receipts);
  const receipt = itemId && receipts.find(row => row.item_id === itemId && row.state === "owned" && row.role_id !== null);
  if ((itemId || unequip) && !receipt) throw new store.ShopError("You must own this style before changing it. Open /inventory to see your collection.");
  if (receipt && expectedRoleId !== undefined && receipt.role_id !== expectedRoleId) {
    throw new store.ShopError("This style changed since you opened your inventory. Open /inventory again.");
  }
  await refreshGuild(message.guild);
  const member = await message.guild.members.fetch({ user: message.author.id, force: true });
  if (receipt) {
    const role = await message.guild.roles.fetch(receipt.role_id, { force: true });
    validateCosmeticRole(role, message.guild);
    if (!unequip) validateAppearance(role, message.guild, receipt.item_id);
  }
  const removeIds = receipt
    ? (unequip ? [receipt.role_id] : [])
    : await rolesToRemove(message.guild, member, receipts);
  try {
    await applyStyle(member, unequip ? undefined : receipt?.role_id, removeIds);
  } catch (err) {
    logger.error("shop.selection.failed", { guildId: message.guildId, userId: message.author.id, itemId, error: logger.serializeError(err) });
    throw new store.ShopError("The style update did not finish. Your purchases are safe and no points were spent. Open /inventory and retry the style change.");
  }
  if (!itemId) return "All shop styles hidden. All purchases remain owned; equip them again for free.";
  return `${unequip ? "Unequipped" : "Equipped"} **${itemId}**. Your other equipped styles stay equipped; no points were spent.`;
}

export async function selectStyle(message, itemId, expectedRoleId) {
  return changeStyle(message, itemId, expectedRoleId);
}

export async function unequipStyle(message, itemId, expectedRoleId) {
  return changeStyle(message, itemId, expectedRoleId, { unequip: true });
}

export async function refund(message, itemId, expected = {}) {
  const guildId = message.guildId;
  const userId = message.author.id;
  const row = await store.beginRefund(guildId, userId, itemId, expected);
  try {
    const role = await message.guild.roles.fetch(row.role_id, { force: true });
    if (role) {
      await refreshGuild(message.guild);
      validateCosmeticRole(role, message.guild);
      const member = await message.guild.members.fetch({ user: userId, force: true });
      await member.roles.remove(row.role_id, "Points shop refund");
    }
    const result = await store.finishRefund(guildId, userId, itemId);
    return `Refunded **${itemId}** for **${result.amount} points**. The cosmetic role has been removed.`;
  } catch (err) {
    logger.error("shop.refund.pending", { guildId, userId, itemId, error: logger.serializeError(err) });
    throw new store.ShopError("Your refund is pending. Ask staff to check the bot's role permissions, then open /refund and select this item again. Points are credited only once the role is removed.");
  }
}
