import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import { parseMentionToken } from "../shared/mentions.js";
import * as store from "./shop_store.js";
import { SHOP_PRESETS, listingFromPreset } from "./shop_catalogue.js";
import { refreshGuild, validateCosmeticRole, validateAppearance } from "./shop_actions.js";
import { registerShopInteractions } from "./shop_interactions.js";
import { isShopItemCategory, shopCategoryLabel } from "./shop_categories.js";
import { registerShopAdminSlash } from "./shop_admin_slash.js";
import { categoryForItem, renderShopAdminList } from "./shop_ui.js";

export { validateCosmeticRole } from "./shop_actions.js";
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function parseListing(raw) {
  const match = /^(\S+)\s+(?:<@&(\d+)>|(\d+))\s+(\d+)\s+(?:(loot|trivia|scramble)\s+)?(\d+)\s+(.+)$/s.exec(String(raw || "").trim());
  if (!match) throw new store.ShopError("Expected: <id> <@role|role_id> <price> <refund_percent> <name>. All items use the shared points wallet.");
  const [, id, mention, roleId, price, legacyCurrency, refundPercent, name] = match;
  const item = { id, roleId: mention || roleId, price: Number(price), refundPercent: Number(refundPercent), name };
  if (legacyCurrency) item.legacyCurrency = legacyCurrency;
  return validateListing(item);
}

function validateListing(item, inventoryItem = false) {
  const { id, roleId, price, refundPercent, name } = item;
  const validRole = inventoryItem ? roleId === null : /^\d+$/.test(roleId || "");
  if (!ID.test(id || "") || !validRole || !Number.isSafeInteger(price) ||
      price < 1 || price > 1_000_000 || !Number.isSafeInteger(refundPercent) || refundPercent < 0 ||
      refundPercent > 100 || typeof name !== "string" || !name.trim() || Array.from(name).length > 80) {
    throw new store.ShopError("Use a lowercase item ID (1–32 letters/digits/_/-), a price of 1–1,000,000, a refund percentage of 0–100, and a name up to 80 characters.");
  }
  return item;
}

function pageOf(lines, pageRaw, title) {
  const pages = Math.max(1, Math.ceil(lines.length / 8));
  const page = Number(pageRaw || 1);
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new store.ShopError(`Choose a page from 1 to ${pages}.`);
  return `**${title} (${page}/${pages})**\n${lines.slice((page - 1) * 8, page * 8).join("\n") || "No items yet."}`;
}

async function runAdmin({ guildId, guild, author, sub, args, cmd, listing, requestId }) {
  if (sub === "presets") {
    const bind = cmd === "/shopadmin" ? "/shopadmin preset" : `${cmd} preset <id> <@role|role_id>`;
    return `${pageOf(SHOP_PRESETS.map(item => `\`${item.id}\` — ${item.name} — **${item.price} points**, permanent, 0% refund`), args[0], "Approved starter catalogue")}\nBind an admin-created role with \`${bind}\`. All items use the shared wallet.`;
  }
  if (sub === "set" || sub === "preset") {
    if (sub === "preset" && args.length !== 2) throw new store.ShopError(`Usage: ${cmd} preset <id> <@role|role_id>. All items use the shared wallet.`);
    const item = listing ?? (sub === "preset" ? listingFromPreset(...args) : parseListing(args.join(" ")));
    if (listing) validateListing(item);
    await refreshGuild(guild);
    const role = await guild.roles.fetch(item.roleId, { force: true });
    validateCosmeticRole(role, guild);
    validateAppearance(role, guild, item.id);
    await store.saveItem(guildId, author.id, item);
    return `Saved **${item.id}** for **${item.price} points** from the shared wallet. Changes are live for new purchases; existing receipts keep their original price and refund policy.${item.legacyCurrency ? " The legacy currency argument was ignored." : ""}`;
  }
  if (sub === "item") {
    let item = listing;
    if (!item) {
      const [id, price, refund, ...name] = args;
      if (!/^\d+$/.test(price || "") || !/^\d+$/.test(refund || "") || !name.length) {
        throw new store.ShopError(`Usage: ${cmd} item <id> <price> <refund_percent> <name>`);
      }
      item = { id, roleId: null, price: Number(price), refundPercent: Number(refund), name: name.join(" ") };
    }
    await store.saveItem(guildId, author.id, validateListing(item, true));
    return `Saved inventory item **${item.id}** for **${item.price} points** per copy with a **${item.refundPercent}%** refund. Members can buy multiple copies.`;
  }
  if (sub === "redeem") {
    const [id, target, rawQuantity] = args;
    const userId = parseMentionToken(target) || target;
    const quantity = Number(rawQuantity);
    if (args.length !== 3 || !ID.test(id || "") || !/^\d{1,32}$/.test(userId || "") ||
        !/^\d+$/.test(rawQuantity) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > store.MAX_INVENTORY_QUANTITY) {
      throw new store.ShopError(`Usage: ${cmd} redeem <id> <@member|user_id> <quantity>. Choose a positive whole quantity up to ${store.MAX_INVENTORY_QUANTITY.toLocaleString("en-US")}.`);
    }
    const result = await store.redeemInventoryItem(guildId, userId, id, quantity, author.id, requestId);
    return `Redeemed **${result.quantity}** × **${id}** from <@${userId}>’s inventory.`;
  }
  if (sub === "category") {
    const [id, rawCategory] = args;
    const category = String(rawCategory || "").toLowerCase();
    if (args.length !== 2 || !ID.test(id || "") || !isShopItemCategory(category)) {
      throw new store.ShopError(`Usage: ${cmd} category <id> <basic|premium|gradient|other>.`);
    }
    await store.setItemCategory(guildId, id, category, author.id);
    return `Moved **${id}** to **${shopCategoryLabel(category)}**. Open /shop again to refresh the categories.`;
  }
  if (sub === "check") {
    if (!ID.test(args[0] || "") || args.length !== 1) throw new store.ShopError(`Usage: ${cmd} check <id>`);
    const item = (await store.listItems(guildId)).find(row => row.item_id === args[0]);
    if (!item) throw new store.ShopError("Item not found.");
    if (item.role_id === null) {
      return [
        `**${item.item_id}** · Inventory item · **${item.enabled ? "Enabled" : "Paused"}**`,
        `**${item.price} points** per copy · **${item.refund_percent}%** refund · ${shopCategoryLabel(categoryForItem(item))}`,
        "Each purchase adds one copy to the member’s inventory.",
      ].join("\n");
    }
    await refreshGuild(guild);
    const role = await guild.roles.fetch(item.role_id, { force: true });
    validateCosmeticRole(role, guild);
    validateAppearance(role, guild, item.item_id);
    return [
      `**${item.item_id}**: role safety and bot hierarchy checks passed. Listing: **${item.enabled ? "enabled" : "paused"}**.`,
      `Role icon: **${role.icon || role.unicodeEmoji ? "configured" : "none"}**. Gradient: **${role.colors?.secondaryColor != null ? "configured" : "none"}**.`,
      `Shop category: **${shopCategoryLabel(categoryForItem(item))}**.`,
      `Server role icons: **${guild.features.includes("ROLE_ICONS") ? "supported" : "unavailable"}**. Server gradients: **${guild.features.includes("ENHANCED_ROLE_COLORS") ? "supported" : "unavailable"}**.`,
      "Test the display with existing server roles before launch.",
    ].join("\n");
  }
  if (sub === "pause" || sub === "resume") {
    if (!ID.test(args[0] || "") || args.length !== 1) throw new store.ShopError(`Usage: ${cmd} ${sub} <id>`);
    await store.setItemEnabled(guildId, args[0], sub === "resume", author.id);
    return `${args[0]} ${sub === "resume" ? "resumed" : "paused"}. Existing purchases remain refundable.`;
  }
  if (sub === "list") {
    const rows = await store.listItems(guildId);
    try {
      return renderShopAdminList(rows, args[0]);
    } catch (error) {
      if (error instanceof RangeError) throw new store.ShopError(error.message);
      throw error;
    }
  }
  if (sub === "delete") {
    if (!ID.test(args[0] || "") || args.length !== 1) throw new store.ShopError(`Usage: ${cmd} delete <id>`);
    await store.deleteItem(guildId, args[0]);
    return `Deleted listing **${args[0]}** from the shop. Members keep their purchases and original refund terms.`;
  }
  if (cmd === "/shopadmin") {
    return [
      "**Shop administration**",
      "Use `/shopadmin set` to list a role, `/shopadmin preset` to bind a starter style, or `/shopadmin item` to sell inventory items by the copy.",
      "Use `/shopadmin redeem` to use a quantity of an item from a member’s inventory.",
      "Browse with `/shopadmin list` or `/shopadmin presets`. Use `/shopadmin check` to inspect a listing.",
      "Use `/shopadmin category` to move a listing, `/shopadmin pause` to hide it, `/shopadmin resume` to reopen it, or `/shopadmin delete` to remove it permanently.",
    ].join("\n");
  }
  return [
    `\`${cmd} presets [page]\` / \`${cmd} preset <id> <@role|role_id>\``,
    `\`${cmd} set <id> <@role|role_id> <price> <refund_percent> <name>\``,
    `\`${cmd} item <id> <price> <refund_percent> <name>\` / \`${cmd} redeem <id> <@member|user_id> <quantity>\``,
    `\`${cmd} category <id> <basic|premium|gradient|other>\``,
    `\`${cmd} pause <id>\` / \`${cmd} resume <id>\` / \`${cmd} list [page]\` / \`${cmd} check <id>\``,
    `\`${cmd} delete <id>\``,
    "Create dedicated cosmetic roles with no permissions in Discord first. Keep staff, booster, and other special roles outside the catalogue. Set role icons or gradients there if the server supports them. Keep the bot's role above the shop roles. Starter presets use permanent purchases and 0% refunds; custom listings may set refunds from 0 to 100%.",
  ].join("\n");
}

export function registerShop(register) {
  registerShopInteractions(register);
  registerShopAdminSlash(register, runAdmin);
  register.expose({
    logicalId: "shop.admin", name: "shopadmin",
    help: "!shopadmin — manage shop listings and redeem inventory items",
    opts: { admin: true },
    handler: async ({ message, rest, cmd }) => {
      const reply = result => message.reply(typeof result === "string"
        ? { content: result, allowedMentions: { parse: [], repliedUser: false } }
        : result);
      if (!message.guildId) return reply("Use the shop in a server.");
      if (!isAdminOrPrivileged(message)) return reply("You do not have permission to manage the shop.");
      const [sub, ...args] = String(rest || "").trim().split(/\s+/);
      try {
        const { guildId, guild, author } = message;
        return await reply(await runAdmin({ guildId, guild, author, sub, args, cmd, requestId: message.id }));
      } catch (err) {
        if (err instanceof store.ShopError) return reply(err.message);
        logger.error("shop.command.failed", { guildId: message.guildId, error: logger.serializeError(err) });
        return reply("The shop is unavailable right now. Please try again later; pending purchases and refunds are saved.");
      }
    },
  });
}
