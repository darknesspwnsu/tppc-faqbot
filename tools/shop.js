import { isAdminOrPrivileged } from "../auth.js";
import { logger } from "../shared/logger.js";
import * as store from "./shop_store.js";
import { SHOP_PRESETS, listingFromPreset } from "./shop_catalogue.js";
import { refreshGuild, validateCosmeticRole, validateAppearance } from "./shop_actions.js";
import { registerShopInteractions } from "./shop_interactions.js";
import { isShopItemCategory, shopCategoryLabel } from "./shop_categories.js";
import { categoryForItem } from "./shop_ui.js";

export { validateCosmeticRole } from "./shop_actions.js";
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function parseListing(raw) {
  const match = /^(\S+)\s+(?:<@&(\d+)>|(\d+))\s+(\d+)\s+(?:(loot|trivia|scramble)\s+)?(\d+)\s+(.+)$/s.exec(String(raw || "").trim());
  if (!match) throw new store.ShopError("Expected: <id> <@role|role_id> <price> <refund_percent> <name>. All items use the shared points wallet.");
  const [, id, mention, roleId, price, legacyCurrency, refundPercent, name] = match;
  if (!ID.test(id) || !Number.isSafeInteger(Number(price)) || Number(price) < 1 || Number(price) > 1_000_000 || Number(refundPercent) > 100 || Array.from(name).length > 80) {
    throw new store.ShopError("Use a lowercase item ID (1–32 letters/digits/_/-), a price of 1–1,000,000, a refund percentage of 0–100, and a name up to 80 characters.");
  }
  const item = { id, roleId: mention || roleId, price: Number(price), refundPercent: Number(refundPercent), name };
  if (legacyCurrency) item.legacyCurrency = legacyCurrency;
  return item;
}

function pageOf(lines, pageRaw, title) {
  const pages = Math.max(1, Math.ceil(lines.length / 8));
  const page = Number(pageRaw || 1);
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new store.ShopError(`Choose a page from 1 to ${pages}.`);
  return `**${title} (${page}/${pages})**\n${lines.slice((page - 1) * 8, page * 8).join("\n") || "No items yet."}`;
}

export function registerShop(register) {
  registerShopInteractions(register);
  const reply = (message, content) => message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  const guarded = handler => async ctx => {
    if (!ctx.message.guildId) return reply(ctx.message, "Use the shop in a server.");
    try { return await handler(ctx); }
    catch (err) {
      if (!(err instanceof store.ShopError)) logger.error("shop.command.failed", { guildId: ctx.message.guildId, error: logger.serializeError(err) });
      return reply(ctx.message, err instanceof store.ShopError ? err.message : "The shop is unavailable right now. Please try again later; pending purchases and refunds are saved.");
    }
  };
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
      if (sub === "category") {
        const [id, rawCategory] = args;
        const category = String(rawCategory || "").toLowerCase();
        if (args.length !== 2 || !ID.test(id || "") || !isShopItemCategory(category)) {
          throw new store.ShopError(`Usage: ${cmd} category <id> <basic|premium|gradient|other>.`);
        }
        await store.setItemCategory(message.guildId, id, category, message.author.id);
        return reply(message, `Moved **${id}** to **${shopCategoryLabel(category)}**. Open /shop again to refresh the categories.`);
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
          `Shop category: **${shopCategoryLabel(categoryForItem(item))}**.`,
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
        `\`${cmd} category <id> <basic|premium|gradient|other>\``,
        `\`${cmd} pause <id>\` / \`${cmd} resume <id>\` / \`${cmd} list [page]\` / \`${cmd} check <id>\``,
        "Create dedicated cosmetic roles with no permissions in Discord first. Keep staff, booster, and other special roles outside the catalogue. Set role icons or gradients there if the server supports them. Keep the bot's role above the shop roles. Starter presets use permanent purchases and 0% refunds; custom listings may set refunds from 0 to 100%.",
      ].join("\n"));
    }),
  });
}
