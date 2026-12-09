import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, escapeMarkdown,
  MessageFlags, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize,
  StringSelectMenuBuilder, TextDisplayBuilder, ThumbnailBuilder,
} from "discord.js";
import { SHOP_ITEM_CATEGORIES, shopCategoryLabel } from "./shop_categories.js";

// Discord counts nested components toward a limit of 40, and all Text Display
// content in a message toward 4,000 characters. Five concise rows leave room
// for the heading, category picker, notice, and navigation on a narrow screen.
export const SHOP_PAGE_SIZE = 5;
export const REFUND_PAGE_SIZE = 25;
const SHOP_ADMIN_PAGE_SIZE = 8;
const SHOP_ACCENT = 0x7765e8;
const INVENTORY_ACCENT = 0xf0ca67;
const REFUND_ACCENT = 0xd8756a;
const nameOrder = new Intl.Collator("en", { sensitivity: "base" });
const CATEGORIES = Object.freeze([
  { id: "all", label: "All styles", emoji: "🛍️" },
  ...SHOP_ITEM_CATEGORIES,
]);
const PRESET_CATEGORIES = Object.freeze({
  lightning: "basic", sparkle: "basic", pokeball: "basic", "team-tppc": "basic",
  "team-aqua": "basic", "team-magma": "basic", "team-plasma": "basic", "team-galactic": "basic",
  crown: "premium", "pokemon-art": "premium", sunset: "gradient", aurora: "gradient", "royal-purple": "gradient",
});
const PRESET_EMOJI = Object.freeze({
  lightning: "⚡", sparkle: "✨", pokeball: "◉", "team-tppc": "🏅", "team-aqua": "🌊",
  "team-magma": "🌋", "team-plasma": "⚡", "team-galactic": "🌌", crown: "👑",
  "pokemon-art": "🐾", sunset: "🌅", aurora: "🌌", "royal-purple": "🟣",
});

function clipped(value, limit) {
  const text = String(value ?? "");
  if (text.length <= limit) return text;
  let result = text.slice(0, limit - 1);
  if (/[\uD800-\uDBFF]$/.test(result)) result = result.slice(0, -1);
  return `${result.replace(/\\+$/, "")}…`;
}

function plain(value, limit = 100) {
  return clipped(String(value ?? "").replace(/\s+/g, " ").replace(/@/g, "@\u200b").replace(/</g, "‹").replace(/>/g, "›").trim(), limit);
}

function text(value, limit = 180) {
  return clipped(escapeMarkdown(plain(value, limit)), limit);
}

function points(value) {
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount.toLocaleString("en-US") : "0";
}

function itemId(item) { return String(item.item_id ?? item.id ?? ""); }
function itemName(item) { return item.name || item.item_name || itemId(item) || "Cosmetic style"; }
function emojiFor(item) {
  const emoji = typeof item.emoji === "string" ? item.emoji : "";
  if (/^<a?:[A-Za-z0-9_]{2,32}:\d{1,32}>$/.test(emoji) ||
      (emoji.length > 0 && emoji.length <= 12 && /^[\p{Extended_Pictographic}\p{Emoji_Component}\u200D\uFE0F\u20E3]+$/u.test(emoji))) return emoji;
  return PRESET_EMOJI[itemId(item)] || "✦";
}
function roleName(item) { return /^\d{1,32}$/.test(String(item.role_id || "")) ? `<@&${item.role_id}>` : "Cosmetic role"; }

function componentId(ids, action, value) {
  const id = typeof ids === "function" ? ids(action, value === undefined ? undefined : String(value))
    : `shopui:${action}${value === undefined ? "" : `:${value}`}`;
  if (typeof id !== "string" || !id.length || id.length > 100) throw new RangeError("Shop component IDs must contain 1–100 characters.");
  return id;
}

function button(ids, action, value, label, style = ButtonStyle.Secondary, disabled = false) {
  return new ButtonBuilder().setCustomId(componentId(ids, action, value)).setLabel(label).setStyle(style).setDisabled(disabled);
}

function divider() { return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small); }
function display(content) { return new TextDisplayBuilder().setContent(content); }

function trustedAvatar(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      /^(?:cdn\.discordapp\.com|media\.discordapp\.net|images-ext-\d+\.discordapp\.net)$/.test(url.hostname) ? url.href : null;
  } catch { return null; }
}

function heading(container, title, subtitle, avatarUrl) {
  const content = `## ${title}${subtitle ? `\n${subtitle}` : ""}`;
  const avatar = trustedAvatar(avatarUrl);
  if (avatar) {
    container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(display(content))
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatar).setDescription("Discord profile image")));
  } else container.addTextDisplayComponents(display(content));
}

function notice(container, value) {
  const message = value ? text(String(value).replace(/\*\*/g, ""), 400) : "";
  if (message) container.addTextDisplayComponents(display(message));
}

function payload(container, ...rows) {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container.toJSON(), ...rows.filter(Boolean).map(row => row.toJSON())],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

function paginate(rows, page, pageSize) {
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const requested = Number(page);
  const current = Number.isFinite(requested) ? Math.max(0, Math.min(pages - 1, Math.trunc(requested))) : 0;
  return { items: rows.slice(current * pageSize, (current + 1) * pageSize), page: current, pages, total: rows.length };
}

export function categoryForItem(item) {
  if (CATEGORIES.some(category => category.id !== "all" && category.id === item.category)) return item.category;
  return Object.hasOwn(PRESET_CATEGORIES, itemId(item)) ? PRESET_CATEGORIES[itemId(item)] : "other";
}

function activeItems(items) { return items.filter(item => item.enabled !== 0 && item.enabled !== false); }

export function shopCategories(items = []) {
  const active = activeItems(items);
  const groups = new Map(SHOP_ITEM_CATEGORIES.map(category => [
    category.id, { category, count: 0, lowestPrice: Infinity },
  ]));
  for (const item of active) {
    const group = groups.get(categoryForItem(item));
    group.count++;
    group.lowestPrice = Math.min(group.lowestPrice, Number(item.price));
  }
  const categories = [...groups.values()]
    .filter(group => group.count > 0)
    .sort((a, b) => a.lowestPrice - b.lowestPrice)
    .map(({ category, count }) => ({ ...category, count }));
  return [{ ...CATEGORIES[0], count: active.length }, ...categories];
}

function compareRoleNames(a, b) {
  return nameOrder.compare(a.roleName || itemName(a), b.roleName || itemName(b))
    || itemId(a).localeCompare(itemId(b), "en");
}

export function shopPage(items = [], category = "all", page = 0, categories = shopCategories(items)) {
  const selected = CATEGORIES.some(row => row.id === category) ? category : "all";
  const active = activeItems(items);
  const categoryIds = selected === "all" ? categories.slice(1).map(row => row.id) : [selected];
  const ordered = categoryIds.flatMap(id => active.filter(item => categoryForItem(item) === id).sort(compareRoleNames));
  return { ...paginate(ordered, page, SHOP_PAGE_SIZE), category: selected };
}

export function inventoryPage(purchases = [], page = 0) { return paginate(purchases, page, SHOP_PAGE_SIZE); }

export function refundAmount(purchase) {
  const price = Number(purchase.price);
  const percent = purchase.state === "pending" ? 100 : Number(purchase.refund_percent);
  return Number.isSafeInteger(price) && price >= 0 && Number.isFinite(percent) && percent >= 0 && percent <= 100
    ? Math.floor(price * percent / 100) : 0;
}

export function refundablePurchases(purchases = []) {
  return purchases.filter(purchase => purchase.state === "pending" ||
    ((purchase.state === "owned" || purchase.state === "refunding") && Number(purchase.refund_percent) > 0));
}

function pagination(ids, action, page, pages, extra = []) {
  return new ActionRowBuilder().addComponents(
    button(ids, action, page - 1, "Previous", ButtonStyle.Secondary, page === 0),
    button(ids, action, page + 1, "Next", ButtonStyle.Secondary, page >= pages - 1),
    ...extra,
  );
}

export function renderShop({
  items = [], page = 0, category = "all", categories = shopCategories(items),
  view = shopPage(items, category, page, categories), ids, avatarUrl, notice: message,
} = {}) {
  const selected = CATEGORIES.find(row => row.id === view.category) || CATEGORIES[0];
  const container = new ContainerBuilder().setAccentColor(SHOP_ACCENT);
  heading(container, "Spectreon’s cosmetic shop 🛍️", "Collect permanent styles. Switch between your purchases for free.", avatarUrl);
  notice(container, message);
  container.addSeparatorComponents(divider());
  const menu = new StringSelectMenuBuilder().setCustomId(componentId(ids, "shop_category"))
    .setPlaceholder("Jump to a category").addOptions(categories.map(row => ({
      label: row.label, value: row.id, description: `${row.count} ${row.count === 1 ? "style" : "styles"}`,
      default: row.id === view.category,
    })));
  container.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`### ${selected.emoji} ${selected.label}`));
  for (const [index, item] of view.items.entries()) {
    if (index) container.addSeparatorComponents(divider());
    const refund = Number(item.refund_percent) > 0 ? `${item.refund_percent}% refund after purchase` : "Permanent · non-refundable after purchase";
    const description = item.description ? text(item.description, 180) : `${roleName(item)} · One active shop style at a time`;
    const content = `### ${emojiFor(item)} ${text(itemName(item), 120)}\n**Price: ${points(item.price)} points**\n> ${description}\n-# ${refund}`;
    container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(display(content))
      .setButtonAccessory(button(ids, "buy", itemId(item), `Buy · ${points(item.price)} points`, ButtonStyle.Success)));
  }
  if (!view.items.length) container.addTextDisplayComponents(display(view.category === "all"
    ? "There are no styles here yet. Staff can add the first cosmetic with `!shopadmin`, then refresh this shop."
    : "There are no styles in this category. Choose All styles from the category menu to browse the rest of the shop."));
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`-# Page ${view.page + 1} of ${view.pages} · ${view.total} ${view.total === 1 ? "style" : "styles"}\n-# Purchases and balance checks are private.`));
  return payload(container, pagination(ids, "shop_page", view.page, view.pages, [
    button(ids, "inventory", undefined, "Inventory"), button(ids, "balance", undefined, "Balance"),
    ...(!view.total && view.category === "all" ? [button(ids, "shop", undefined, "Refresh shop")] : []),
  ]));
}

export function renderShopAdminList(items = [], pageRaw = 1) {
  const page = Number(pageRaw ?? 1);
  const view = paginate(items, page - 1, SHOP_ADMIN_PAGE_SIZE);
  if (page !== view.page + 1) throw new RangeError(`Choose a page from 1 to ${view.pages}.`);

  const container = new ContainerBuilder().setAccentColor(SHOP_ACCENT);
  heading(container, "Shop listings");
  for (const item of view.items) {
    const id = plain(itemId(item), 32).replace(/`/g, "ˋ");
    const category = shopCategoryLabel(categoryForItem(item));
    container.addSeparatorComponents(divider());
    container.addTextDisplayComponents(display([
      `### ${text(itemName(item), 200)}`,
      `\`${id}\` · ${roleName(item)} · ${category}`,
      `**${points(item.price)} points** · ${points(item.refund_percent)}% refund · **${item.enabled ? "Enabled" : "Paused"}**`,
    ].join("\n")));
  }
  if (!view.total) container.addTextDisplayComponents(display("No listings yet. Use `/shopadmin set` to add the first one."));
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`-# Page ${page} of ${view.pages} · ${view.total} ${view.total === 1 ? "listing" : "listings"}`));
  return payload(container);
}

export function renderInventory({ purchases = [], balance = 0, equippedRoleIds = new Set(), page = 0, ids, avatarUrl, displayName, notice: message } = {}) {
  const view = inventoryPage(purchases, page);
  const equipped = equippedRoleIds instanceof Set ? equippedRoleIds : new Set(equippedRoleIds);
  const container = new ContainerBuilder().setAccentColor(INVENTORY_ACCENT);
  heading(container, displayName ? `${text(displayName, 50)}’s inventory 🎒` : "Your cosmetic collection 🎒",
    `Wallet balance: **${points(balance)} points**\nYour purchases stay yours when you switch or hide a style.`, avatarUrl);
  notice(container, message);
  container.addSeparatorComponents(divider());
  for (const [index, purchase] of view.items.entries()) {
    if (index) container.addSeparatorComponents(divider());
    const isEquipped = purchase.state === "owned" && equipped.has(purchase.role_id);
    const state = purchase.state === "pending" ? "Purchase pending" : purchase.state === "refunding" ? "Refund pending" : isEquipped ? "Equipped" : "Ready to equip";
    const policy = purchase.state === "pending" ? "Full cancellation available" : Number(purchase.refund_percent) > 0 ? `${purchase.refund_percent}% of your purchase price` : "Non-refundable";
    const refund = refundablePurchases([purchase]).length ? `**Refund: ${points(refundAmount(purchase))} points** · ${policy}` : policy;
    const content = `### ${emojiFor(purchase)} ${text(itemName(purchase), 120)}\n**${state}** · ${roleName(purchase)}\nPaid: **${points(purchase.price)} points**\n${refund}`;
    const action = purchase.state === "pending" ? "retry" : "equip";
    const disabled = isEquipped || purchase.state === "refunding";
    const label = purchase.state === "pending" ? "Retry purchase" : purchase.state === "refunding" ? "Refund pending" : isEquipped ? "Equipped" : "Equip";
    container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(display(content))
      .setButtonAccessory(button(ids, action, itemId(purchase), label, disabled ? ButtonStyle.Secondary : ButtonStyle.Primary, disabled)));
  }
  if (!view.items.length) container.addTextDisplayComponents(display("Your collection is empty. Open the shop and choose your first style."));
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`-# Page ${view.page + 1} of ${view.pages} · ${view.total} ${view.total === 1 ? "purchase" : "purchases"}\n-# Refund amounts use your original purchase terms.`));
  return payload(container, pagination(ids, "inventory_page", view.page, view.pages, [
    button(ids, "clear", undefined, "Hide style", ButtonStyle.Secondary, !purchases.some(row => row.state === "owned" && equipped.has(row.role_id))),
    button(ids, "refund", undefined, "Refunds", ButtonStyle.Secondary, !refundablePurchases(purchases).length),
    button(ids, "shop", undefined, "Shop"),
  ]));
}

export function renderRefundPicker({ purchases = [], page = 0, ids, avatarUrl, notice: message } = {}) {
  const view = paginate(refundablePurchases(purchases), page, REFUND_PAGE_SIZE);
  const container = new ContainerBuilder().setAccentColor(REFUND_ACCENT);
  heading(container, "Refund a cosmetic", "Choose a purchase to review its refund. Only you can see this panel.", avatarUrl);
  notice(container, message);
  container.addSeparatorComponents(divider());
  if (view.items.length) {
    const menu = new StringSelectMenuBuilder().setCustomId(componentId(ids, "refund_select"))
      .setPlaceholder("Select an item to refund").addOptions(view.items.map(purchase => ({
        label: plain(itemName(purchase), 100), value: itemId(purchase),
        description: clipped(`${points(refundAmount(purchase))} points back · ${purchase.state === "pending" ? "Full pending-purchase cancellation" : `${purchase.refund_percent}% of your purchase price`}`, 100),
      })));
    container.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
    container.addTextDisplayComponents(display("Refunding removes the purchase from your collection and removes its cosmetic role. You will confirm the amount before anything changes."));
  } else container.addTextDisplayComponents(display("You have no refundable purchases. Completed non-refundable styles stay in your collection; pending purchases can always be cancelled for a full refund."));
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`-# Page ${view.page + 1} of ${view.pages} · ${view.total} ${view.total === 1 ? "eligible purchase" : "eligible purchases"}`));
  return payload(container, pagination(ids, "refund_page", view.page, view.pages, [button(ids, "inventory", undefined, "Inventory")]));
}

export function renderRefundConfirmation({ purchase, ids, avatarUrl, notice: message } = {}) {
  if (!purchase) throw new TypeError("A purchase is required for refund confirmation.");
  const pending = purchase.state === "pending";
  const amount = refundAmount(purchase);
  const eligible = refundablePurchases([purchase]).length > 0;
  const container = new ContainerBuilder().setAccentColor(REFUND_ACCENT);
  heading(container, pending ? "Cancel your pending purchase?" : "Refund this cosmetic?", "Only you can see this confirmation.", avatarUrl);
  notice(container, message);
  container.addSeparatorComponents(divider());
  container.addTextDisplayComponents(display(`### ${emojiFor(purchase)} ${text(itemName(purchase), 120)}\nYou receive **${points(amount)} points** in your wallet.\nPaid: **${points(purchase.price)} points**\n${pending ? "Pending purchases cancel for a **100% refund**." : `Your saved refund policy: **${points(purchase.refund_percent)}%**.`}`));
  container.addTextDisplayComponents(display(`This removes ${roleName(purchase)} and this purchase from your collection. Your other purchases and leaderboard scores stay unchanged.`));
  if (!eligible) container.addTextDisplayComponents(display("This purchase is not refundable."));
  return payload(container, new ActionRowBuilder().addComponents(
    button(ids, "refund_cancel", undefined, "Cancel"),
    button(ids, "refund_confirm", itemId(purchase), `Refund ${points(amount)} points`, ButtonStyle.Danger, !eligible),
  ));
}
