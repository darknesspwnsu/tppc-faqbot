import { PermissionsBitField } from "discord.js";
import { isAdminOrPrivileged } from "../auth.js";
import { isProtectedShopRole } from "../configs/cosmetic_shop.js";
import { logger } from "../shared/logger.js";
import * as store from "./shop_store.js";
import { SHOP_PRESETS, listingFromPreset } from "./shop_catalogue.js";

const activeUsers = new Set();
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function parseListing(raw) {
  const match = /^(\S+)\s+(?:<@&(\d+)>|(\d+))\s+(\d+)\s+(?:(loot|trivia|scramble)\s+)?(\d+)\s+(.+)$/s.exec(String(raw || "").trim());
  if (!match) throw new store.ShopError("Expected: <id> <@role|role_id> <price> <refund_percent> <name>. All items use the shared points wallet.");
  const [, id, mention, roleId, price, legacyCurrency, refundPercent, name] = match;
  if (!ID.test(id) || !Number.isSafeInteger(Number(price)) || Number(price) < 1 || Number(price) > 1_000_000 || Number(refundPercent) > 100 || name.length > 80) {
    throw new store.ShopError("Use a lowercase item ID (1–32 letters/digits/_/-), a price of 1–1,000,000, a refund percentage of 0–100, and a name up to 80 characters.");
  }
  const item = { id, roleId: mention || roleId, price: Number(price), refundPercent: Number(refundPercent), name };
  if (legacyCurrency) item.legacyCurrency = legacyCurrency;
  return item;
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

function validateAppearance(role, guild, presetId) {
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

async function refreshGuild(guild) {
  await guild.fetch();
  await guild.members.fetchMe({ force: true });
  await guild.channels.fetch();
}

function requireSettledPurchases(receipts, retryId) {
  if (receipts.some(row => row.state !== "owned" && !(row.item_id === retryId && row.state === "pending"))) {
    throw new store.ShopError("Finish or refund your pending shop action before changing styles. See shop owned.");
  }
}

// Only completed purchases belonging to this member are eligible for removal.
// Preflight all roles before any mutation; singular Discord calls preserve other roles.
async function rolesToRemove(guild, member, receipts, keepRoleId) {
  const roles = [];
  for (const row of receipts) {
    if (row.state !== "owned" || row.role_id === keepRoleId || !member.roles.cache.has(row.role_id)) continue;
    const role = await guild.roles.fetch(row.role_id, { force: true });
    if (role) {
      validateCosmeticRole(role, guild);
      roles.push(role.id);
    }
  }
  return roles;
}

async function applyStyle(member, roleId, removeIds) {
  if (roleId) await member.roles.add(roleId, "Points shop style selection");
  for (const id of removeIds) await member.roles.remove(id, "Points shop style selection");
}

function help(cmd) {
  return [
    `\`${cmd} [page]\` — browse current listings`,
    `\`${cmd} balance\` — your shared spendable points balance`,
    `\`${cmd} owned [page]\` — purchases, refund amounts, and pending actions`,
    `\`${cmd} buy <id>\` — buy a role (retry to finish a pending purchase)`,
    `\`${cmd} equip <id>\` — switch to a purchased style for free`,
    `\`${cmd} clear\` — hide shop styles and keep your purchases`,
    `\`${cmd} refund <id>\` — remove a purchased role and return the listed refund`,
    "Purchases are permanent. One shop style is active at a time; switching keeps your collection. Higher server roles may control the visible colour or icon.",
    "Loot, trivia, and scramble all earn points in the same wallet. Shopping does not reduce activity leaderboard scores.",
    "Prices and refund percentages are saved at purchase. Pending purchases can be cancelled for a full refund.",
  ].join("\n");
}

function pageOf(lines, pageRaw, title) {
  const pages = Math.max(1, Math.ceil(lines.length / 8));
  const page = Number(pageRaw || 1);
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new store.ShopError(`Choose a page from 1 to ${pages}.`);
  return `**${title} (${page}/${pages})**\n${lines.slice((page - 1) * 8, page * 8).join("\n") || "No items yet."}`;
}

function purchaseLine(row, member) {
  const worn = row.state === "owned" ? (member.roles.cache.has(row.role_id) ? "; equipped" : "; unequipped") : "";
  const refundPercent = row.state === "pending" ? 100 : row.refund_percent;
  return `\`${row.item_id}\` — <@&${row.role_id}> — ${row.state}${worn}; refund **${Math.floor(row.price * refundPercent / 100)} points**`;
}

async function purchase(message, itemId, cmd) {
  const guildId = message.guildId;
  const userId = message.author.id;
  const receipts = await store.listPurchases(guildId, userId);
  requireSettledPurchases(receipts, itemId);
  const receipt = receipts.find(row => row.item_id === itemId);
  const item = receipt || (await store.listItems(guildId)).find(row => row.item_id === itemId && row.enabled);
  if (!item) throw new store.ShopError("This item is unavailable.");
  await refreshGuild(message.guild);
  const role = await message.guild.roles.fetch(item.role_id, { force: true });
  validateCosmeticRole(role, message.guild);
  validateAppearance(role, message.guild, item.item_id);
  const member = await message.guild.members.fetch({ user: userId, force: true });
  if (!receipt && member.roles.cache.has(role.id)) throw new store.ShopError("You already have this role outside the shop; you cannot buy or refund it here.");
  const removeIds = await rolesToRemove(message.guild, member, receipts, role.id);
  const row = await store.reservePurchase(guildId, userId, itemId);
  try {
    await applyStyle(member, row.role_id, removeIds);
    await store.finishPurchase(guildId, userId, itemId);
  } catch (err) {
    logger.error("shop.purchase.pending", { guildId, userId, itemId, error: logger.serializeError(err) });
    throw new store.ShopError(`Your payment is saved, but the role update is pending. Retry \`${cmd} buy ${itemId}\` without paying again, or use \`${cmd} refund ${itemId}\` to cancel for a full refund.`);
  }
  return `Purchased and equipped **${itemId}** permanently for **${row.price} points**. Your other styles remain owned. Refund: **${Math.floor(row.price * row.refund_percent / 100)} points**.`;
}

async function selectStyle(message, itemId, cmd) {
  const receipts = await store.listPurchases(message.guildId, message.author.id);
  requireSettledPurchases(receipts);
  const receipt = itemId && receipts.find(row => row.item_id === itemId && row.state === "owned");
  if (itemId && !receipt) throw new store.ShopError("You must own this style before equipping it. See shop owned.");
  await refreshGuild(message.guild);
  const member = await message.guild.members.fetch({ user: message.author.id, force: true });
  if (receipt) {
    const role = await message.guild.roles.fetch(receipt.role_id, { force: true });
    validateCosmeticRole(role, message.guild);
    validateAppearance(role, message.guild, receipt.item_id);
  }
  const removeIds = await rolesToRemove(message.guild, member, receipts, receipt?.role_id);
  try {
    await applyStyle(member, receipt?.role_id, removeIds);
  } catch (err) {
    logger.error("shop.selection.failed", { guildId: message.guildId, userId: message.author.id, itemId, error: logger.serializeError(err) });
    throw new store.ShopError(`The style update did not finish. Your purchases are safe and no points were spent. Retry \`${cmd} ${itemId ? `equip ${itemId}` : "clear"}\` to finish switching.`);
  }
  return itemId ? `Equipped **${itemId}**. Your other styles remain owned; no points were spent.` : "Shop styles hidden. All purchases remain owned; equip one again for free.";
}

async function refund(message, itemId, cmd) {
  const guildId = message.guildId;
  const userId = message.author.id;
  const row = await store.beginRefund(guildId, userId, itemId);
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
    throw new store.ShopError(`Your refund is pending. Ask staff to check the bot's role permissions, then retry \`${cmd} refund ${itemId}\`. Points are credited only once the role is removed.`);
  }
}

export function registerShop(register) {
  const reply = (message, content) => message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  const guarded = handler => async ctx => {
    if (!ctx.message.guildId) return reply(ctx.message, "Use the shop in a server.");
    try {
      return await handler(ctx);
    } catch (err) {
      if (!(err instanceof store.ShopError)) logger.error("shop.command.failed", { guildId: ctx.message.guildId, error: logger.serializeError(err) });
      return reply(ctx.message, err instanceof store.ShopError ? err.message : "The shop is unavailable right now. Please try again later; pending purchases and refunds are saved.");
    }
  };
  register.expose({
    logicalId: "shop.main", name: "shop",
    help: "!shop — buy permanent cosmetics, switch styles, or check points",
    opts: { helpTier: "normal" },
    handler: guarded(async ({ message, rest, cmd }) => {
      const [sub = "", arg, ...extra] = String(rest || "").trim().split(/\s+/);
      if (sub === "help") return reply(message, help(cmd));
      if (sub === "balance") {
        const { points } = await store.balances(message.guildId, message.author.id);
        return reply(message, `**Balance: ${points} points**\nLoot, trivia, and scramble all add to this wallet.`);
      }
      if (sub === "owned") {
        const rows = await store.listPurchases(message.guildId, message.author.id);
        const member = await message.guild.members.fetch({ user: message.author.id, force: true });
        return reply(message, pageOf(rows.map(row => purchaseLine(row, member)), arg, "Your permanent shop purchases"));
      }
      if (["buy", "refund", "equip", "clear"].includes(sub)) {
        if (sub === "clear" ? arg || extra.length : !ID.test(arg || "") || extra.length) return reply(message, `Usage: \`${cmd} ${sub}${sub === "clear" ? "" : " <id>"}\``);
        const key = `${message.guildId}:${message.author.id}`;
        if (activeUsers.has(key)) return reply(message, "Your previous shop action is still processing.");
        activeUsers.add(key);
        try {
          const result = sub === "buy" ? await purchase(message, arg, cmd)
            : sub === "refund" ? await refund(message, arg, cmd)
            : await selectStyle(message, sub === "clear" ? undefined : arg, cmd);
          return await reply(message, result);
        } finally {
          activeUsers.delete(key);
        }
      }
      if (sub && !/^\d+$/.test(sub)) return reply(message, help(cmd));
      const rows = (await store.listItems(message.guildId)).filter(row => row.enabled);
      const lines = rows.map(row => `\`${row.item_id}\` — ${row.name} <@&${row.role_id}> — **${row.price} points**; refund **${row.refund_percent}%**`);
      return reply(message, `${pageOf(lines, sub, "Cosmetic shop")}\nPermanent purchases. Use \`${cmd} buy <id>\`, \`${cmd} equip <id>\`, \`${cmd} owned\`, or \`${cmd} help\`. Listings update live.`);
    }),
  });
  register.expose({
    logicalId: "shop.admin", name: "shopadmin",
    help: "!shopadmin — configure live cosmetic shop listings",
    opts: { admin: true },
    handler: guarded(async ({ message, rest, cmd }) => {
      if (!isAdminOrPrivileged(message)) return reply(message, "You do not have permission to manage the shop.");
      const [sub, ...args] = String(rest || "").trim().split(/\s+/);
      if (sub === "presets") {
        return reply(message, `${pageOf(SHOP_PRESETS.map(item => `\`${item.id}\` — ${item.name} — **${item.price} points**, permanent, 0% refund`), args[0], "Approved starter catalogue")}\nBind an admin-created role with \`${cmd} preset <id> <@role|role_id>\`. All items use the shared wallet.`);
      }
      if (sub === "set" || sub === "preset") {
        if (sub === "preset" && args.length !== 2) throw new store.ShopError(`Usage: ${cmd} preset <id> <@role|role_id>. Currency selection is no longer needed; all items use the shared wallet.`);
        const item = sub === "set" ? parseListing(args.join(" ")) : listingFromPreset(...args);
        await refreshGuild(message.guild);
        const role = await message.guild.roles.fetch(item.roleId, { force: true });
        validateCosmeticRole(role, message.guild);
        validateAppearance(role, message.guild, item.id);
        await store.saveItem(message.guildId, message.author.id, item);
        return reply(message, `Saved **${item.id}** for **${item.price} points** from the shared wallet. Changes are live for new purchases; existing receipts keep their original price and refund policy.${item.legacyCurrency ? " The legacy currency argument was ignored." : ""}`);
      }
      if (sub === "check") {
        if (!ID.test(args[0] || "") || args.length !== 1) throw new store.ShopError(`Usage: ${cmd} check <id>`);
        const item = (await store.listItems(message.guildId)).find(row => row.item_id === args[0]);
        if (!item) throw new store.ShopError("Item not found.");
        await refreshGuild(message.guild);
        const role = await message.guild.roles.fetch(item.role_id, { force: true });
        validateCosmeticRole(role, message.guild);
        validateAppearance(role, message.guild, item.item_id);
        return reply(message, [
          `**${item.item_id}**: role safety and bot hierarchy checks passed. Listing: **${item.enabled ? "enabled" : "paused"}**.`,
          `Role icon: **${role.icon || role.unicodeEmoji ? "configured" : "none"}**. Gradient: **${role.colors?.secondaryColor != null ? "configured" : "none"}**.`,
          `Server role icons: **${message.guild.features.includes("ROLE_ICONS") ? "supported" : "unavailable"}**. Server gradients: **${message.guild.features.includes("ENHANCED_ROLE_COLORS") ? "supported" : "unavailable"}**.`,
          "Test the display with existing server roles before launch.",
        ].join("\n"));
      }
      if (sub === "pause" || sub === "resume") {
        if (!ID.test(args[0] || "") || args.length !== 1) throw new store.ShopError(`Usage: ${cmd} ${sub} <id>`);
        await store.setItemEnabled(message.guildId, args[0], sub === "resume", message.author.id);
        return reply(message, `${args[0]} ${sub === "resume" ? "resumed" : "paused"}. Existing purchases remain refundable.`);
      }
      if (sub === "list") {
        const rows = await store.listItems(message.guildId);
        return reply(message, pageOf(rows.map(row => `\`${row.item_id}\` — ${row.name} — ${row.price} points, ${row.refund_percent}% refund — ${row.enabled ? "enabled" : "paused"}`), args[0], "Shop configuration"));
      }
      return reply(message, [
        `\`${cmd} presets [page]\` / \`${cmd} preset <id> <@role|role_id>\``,
        `\`${cmd} set <id> <@role|role_id> <price> <refund_percent> <name>\``,
        `\`${cmd} pause <id>\` / \`${cmd} resume <id>\` / \`${cmd} list [page]\` / \`${cmd} check <id>\``,
        "Create dedicated cosmetic roles with no permissions in Discord first. Keep staff, booster, and other special roles outside the catalogue. Set role icons or gradients there if the server supports them. Keep the bot's role above the shop roles. Starter presets use permanent purchases and 0% refunds; custom listings may set refunds from 0 to 100%.",
      ].join("\n"));
    }),
  });
}
