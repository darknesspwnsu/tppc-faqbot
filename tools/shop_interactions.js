import { randomBytes } from "node:crypto";
import { ContainerBuilder, MessageFlags, TextDisplayBuilder, escapeMarkdown } from "discord.js";
import { logger } from "../shared/logger.js";
import { truncateText } from "../shared/text_utils.js";
import { assertShopMemberAccess, privateReply, RewardsAccessError } from "../shared/rewards_interactions.js";
import * as store from "./shop_store.js";
import { purchase, refund, selectStyle, unequipStyle, withShopActionLock } from "./shop_actions.js";
import {
  inventoryPage, refundablePurchases, refundAmount, REFUND_PAGE_SIZE,
  renderInventory, renderRefundConfirmation, renderRefundPicker, renderShop,
  shopCategories, shopPage,
} from "./shop_ui.js";

const SESSION_TTL = 15 * 60_000;
const MAX_SESSIONS = 1_000;
const PREFIX = "coshop:";
const ITEM_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ACTIONS = {
  shop: new Set(["shop_category", "shop_page", "buy", "inventory", "balance", "shop"]),
  inventory: new Set(["inventory_page", "equip", "unequip", "retry", "clear", "refund", "shop", "inventory"]),
  refund: new Set(["refund_select", "refund_page", "refund_confirm", "refund_cancel", "inventory"]),
};
const commandFor = kind => kind === "shop" ? "shop" : kind === "inventory" ? "inventory" : "refund";
const privateDestination = kind => kind === "refund" || kind === "balance";
const messageLike = interaction => ({
  guild: interaction.guild, guildId: interaction.guildId, channelId: interaction.channelId,
  author: interaction.user, member: interaction.member, memberPermissions: interaction.memberPermissions,
});

function errorPanel(message) {
  const escaped = escapeMarkdown(message);
  const clipped = truncateText(escaped, 1500);
  const detail = escaped.length > 1500 ? clipped.replace(/\\+…$/, "…") : clipped;
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [new ContainerBuilder().setAccentColor(0xd8756a).addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`## Couldn’t finish that action\n${detail}`)
    ).toJSON()],
    allowedMentions: { parse: [], repliedUser: false },
  };
}

export function registerShopInteractions(register) {
  const sessions = new Map();

  function createSession(interaction, kind, isPrivate) {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const session = {
      id: randomBytes(8).toString("hex"), ownerId: interaction.user.id,
      guildId: interaction.guildId, channelId: interaction.channelId,
      kind, private: isPrivate, page: 0, category: "all", expiresAt: now + SESSION_TTL,
      shown: new Map(), pages: 1, confirmation: null,
    };
    sessions.set(session.id, session);
    return session;
  }

  function ids(session) {
    return (action, value) => `${PREFIX}${session.id}:${action}${value === undefined ? "" : `:${value}`}`;
  }

  async function inventoryData(interaction, kind) {
    const [receipts, items, balance, holdings] = await Promise.all([
      store.listPurchases(interaction.guildId, interaction.user.id), store.listItems(interaction.guildId),
      store.balances(interaction.guildId, interaction.user.id),
      store.listInventoryItems(interaction.guildId, interaction.user.id),
    ]);
    const member = kind === "inventory" && receipts.length
      ? await interaction.guild.members.fetch({ user: interaction.user.id, force: true }) : null;
    const listings = new Map(items.map(item => [item.item_id, item]));
    return {
      purchases: receipts.map(receipt => {
        const listing = listings.get(receipt.item_id);
        if (listing?.role_id === receipt.role_id) return { ...listing, ...receipt };
        const name = interaction.guild.roles?.cache.get(receipt.role_id)?.name;
        return { ...receipt, name: name || receipt.name || receipt.item_id };
      }).concat(holdings),
      balance: balance.points, equippedRoleIds: new Set(member?.roles.cache.keys()),
    };
  }

  async function render(session, interaction, notice) {
    const common = { ids: ids(session), notice };
    if (session.kind === "shop") {
      const listings = await store.listItems(session.guildId);
      const items = listings.map(item => item.role_id === null ? item : {
        ...item, roleName: interaction.guild.roles?.cache.get(item.role_id)?.name,
      });
      const categories = shopCategories(items);
      const view = shopPage(items, session.category, session.page, categories);
      session.page = view.page;
      session.pages = view.pages;
      session.category = view.category;
      session.categories = new Set(categories.map(category => category.id));
      session.shown = new Map(view.items.map(item => [item.item_id, {
        roleId: item.role_id, price: Number(item.price), refundPercent: Number(item.refund_percent),
        ...(item.role_id === null && { name: item.name }),
      }]));
      return renderShop({ ...common, categories, view,
        avatarUrl: interaction.client?.user?.displayAvatarURL?.({ size: 128, extension: "png" }) });
    }
    const data = await inventoryData(interaction, session.kind);
    const avatarUrl = interaction.user.displayAvatarURL?.({ size: 128, extension: "png" });
    if (session.kind === "inventory") {
      const view = inventoryPage(data.purchases, session.page);
      session.page = view.page;
      session.pages = view.pages;
      session.shown = new Map(view.items.map(row => [row.item_id, row]));
      return renderInventory({ ...common, ...data, page: session.page, avatarUrl,
        displayName: interaction.member?.displayName || interaction.user.globalName || interaction.user.username });
    }
    const eligible = refundablePurchases(data.purchases);
    if (session.confirmation) {
      const row = eligible.find(purchase => purchase.item_id === session.confirmation.itemId);
      if (row && row.role_id === session.confirmation.roleId && row.lot_id === session.confirmation.lotId
          && refundAmount(row) === session.confirmation.amount) {
        session.shown = new Map([[row.item_id, row]]);
        return renderRefundConfirmation({ ...common, purchase: row, avatarUrl });
      }
      session.confirmation = null;
    }
    session.pages = Math.max(1, Math.ceil(eligible.length / REFUND_PAGE_SIZE));
    session.page = Math.max(0, Math.min(session.page, session.pages - 1));
    session.shown = new Map(eligible.slice(session.page * REFUND_PAGE_SIZE, (session.page + 1) * REFUND_PAGE_SIZE).map(row => [row.item_id, row]));
    return renderRefundPicker({ ...common, purchases: data.purchases, page: session.page, avatarUrl });
  }

  async function show(session, interaction, notice) {
    // Every rendered view gets its own immutable quote token. The previous
    // visible buttons keep their original prices while Discord sends the edit.
    const view = createSession(interaction, session.kind, session.private);
    Object.assign(view, {
      ownerId: session.ownerId, page: session.page, category: session.category,
      confirmation: session.confirmation ? { ...session.confirmation } : null,
    });
    const payload = await render(view, interaction, notice);
    const message = await interaction.editReply(payload);
    if (message?.id) view.messageId = message.id;
  }

  async function open(interaction, kind, { isPrivate = true, notice } = {}) {
    const session = { kind, private: isPrivate, ownerId: interaction.user.id, page: 0, category: "all", confirmation: null };
    await show(session, interaction, notice);
  }

  async function handleError(interaction, err, mode) {
    const known = err instanceof store.ShopError || err instanceof RewardsAccessError;
    if (!known) logger.error("shop.interaction.failed", { guildId: interaction.guildId, userId: interaction.user?.id, error: logger.serializeError(err) });
    const payload = errorPanel(known ? err.message : "The shop is unavailable right now. Your saved purchases are safe. Open /inventory or /refund again to continue.");
    if (mode === "update" || interaction.replied) {
      return interaction.followUp({ ...payload, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    }
    if (interaction.deferred) return interaction.editReply(payload);
    return privateReply(interaction, payload);
  }

  for (const [name, description] of [
    ["shop", "Browse items and cosmetic roles and buy them with points"],
    ["inventory", "View owned items and quantities, and equip or unequip your cosmetic roles"],
    ["refund", "Privately choose a purchase and confirm its saved refund amount"],
  ]) {
    register.slash({ name, description, dm_permission: false }, async ({ interaction }) => {
      try {
        assertShopMemberAccess(interaction, name);
        const isPrivate = privateDestination(name);
        await interaction.deferReply(isPrivate ? { flags: MessageFlags.Ephemeral } : {});
        await open(interaction, name, { isPrivate });
      } catch (err) { await handleError(interaction, err, "reply"); }
    }, { category: "Tools", helpTier: "normal" });
  }

  register.component(PREFIX, async ({ interaction }) => {
    let mode;
    try {
      const match = /^coshop:([a-f0-9]{16}):([a-z_]+)(?::([^:]{1,32}))?$/.exec(interaction.customId || "");
      let session = match && sessions.get(match[1]);
      if (!session || session.expiresAt <= Date.now()) {
        if (session) sessions.delete(session.id);
        throw new store.ShopError("This panel has expired. Open /shop, /inventory, or /refund again to get fresh controls.");
      }
      const [, , action, rawValue] = match;
      if (interaction.guildId !== session.guildId || interaction.channelId !== session.channelId ||
          (session.messageId && session.messageId !== interaction.message?.id)) {
        throw new store.ShopError("These controls belong to another panel. Open the slash command again.");
      }
      if (!ACTIONS[session.kind].has(action)) throw new store.ShopError("This control is unavailable. Open the slash command again.");
      const isOtherMember = interaction.user.id !== session.ownerId;
      if (isOtherMember && session.private) {
        throw new store.ShopError("Open /shop to browse your own panel, or use a Buy button to purchase privately.");
      }
      assertShopMemberAccess(interaction, commandFor(session.kind));
      let destination = ["balance", "inventory", "refund", "shop"].includes(action) ? action : null;
      // Other members get fresh controls instead of changing the source panel
      // or acting on its owner's selections. Public Buy keeps its own checkout.
      if (isOtherMember && action !== "buy") destination ||= session.kind;
      if (destination) assertShopMemberAccess(interaction, destination);

      if (destination) {
        mode = "reply";
        const isPrivate = privateDestination(destination);
        await interaction.deferReply(isPrivate ? { flags: MessageFlags.Ephemeral } : {});
        if (destination === "balance") {
          const { points } = await store.balances(session.guildId, interaction.user.id);
          const payload = {
            flags: MessageFlags.IsComponentsV2,
            components: [new ContainerBuilder().setAccentColor(0xf0ca67).addTextDisplayComponents(
              new TextDisplayBuilder().setContent(`## Your points wallet\nYou have **${Number(points).toLocaleString("en-US")} points**.\nLoot, trivia, and scramble all earn the same points.`)
            ).toJSON()],
            allowedMentions: { parse: [], repliedUser: false },
          };
          return await interaction.editReply(payload);
        }
        return await open(interaction, destination, { isPrivate });
      }

      if (action === "buy" || action === "retry") {
        if (!ITEM_ID.test(rawValue || "") || !session.shown.has(rawValue)) throw new store.ShopError("That item is not on this page. Open /shop again.");
        const displayed = session.shown.get(rawValue);
        if (action === "retry" && (displayed.role_id === null || displayed.state !== "pending")) throw new store.ShopError("Choose a pending purchase from /inventory.");
        const quote = action === "buy" ? displayed : { roleId: displayed.role_id, pendingOnly: true };
        mode = "reply";
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        let notice;
        try {
          notice = await withShopActionLock(session.guildId, interaction.user.id, async () => {
            if (quote.roleId !== null) return purchase(messageLike(interaction), rawValue, quote);
            const { amount } = await store.buyInventoryItem(session.guildId, interaction.user.id, rawValue, quote, interaction.id);
            return `Purchased one copy of ${quote.name} for ${amount} points.`;
          });
        } catch (err) {
          if (!(err instanceof store.ShopError)) throw err;
          notice = err.message;
        }
        return await open(interaction, "inventory", { notice });
      }

      if (action === "shop_category") {
        const category = interaction.values?.[0];
        if (!session.categories.has(category)) throw new store.ShopError("Choose a category from this shop menu.");
        session.category = category;
        session.page = 0;
      } else if (action.endsWith("_page")) {
        if (!/^\d+$/.test(rawValue || "") || Number(rawValue) >= session.pages) throw new store.ShopError("Choose an available page.");
        session.page = Number(rawValue);
        session.confirmation = null;
      } else if (action === "refund_select") {
        const itemId = interaction.values?.[0];
        const row = session.shown.get(itemId);
        if (!row) throw new store.ShopError("Choose a purchase from this refund menu.");
        // A new token binds each confirmation to the amount reviewed. An older
        // button cannot pick up a newer quote while an interaction is awaiting ACK.
        session = { ...session, confirmation: { itemId, roleId: row.role_id, lotId: row.lot_id, amount: refundAmount(row) } };
      } else if (action === "refund_cancel") {
        session.confirmation = null;
      }

      let approvedRefund;
      let equipRoleId;
      if (action === "equip" || action === "unequip") {
        const row = session.shown.get(rawValue);
        if (!ITEM_ID.test(rawValue || "") || row?.state !== "owned" || row.role_id === null) throw new store.ShopError("Choose an owned style from /inventory.");
        equipRoleId = row.role_id;
      }
      if (action === "refund_confirm") {
        if (!ITEM_ID.test(rawValue || "") || !session.shown.has(rawValue) || session.confirmation?.itemId !== rawValue) {
          throw new store.ShopError("Review the refund amount before confirming. Open /refund again.");
        }
        approvedRefund = { ...session.confirmation };
        session.confirmation = null;
      }
      mode = "update";
      await interaction.deferUpdate();
      let notice;
      if (["equip", "unequip", "clear", "refund_confirm"].includes(action)) {
        session.confirmation = null;
        try {
          notice = await withShopActionLock(session.guildId, interaction.user.id, async () => {
            if (action === "unequip") return unequipStyle(messageLike(interaction), rawValue, equipRoleId);
            if (action !== "refund_confirm") return selectStyle(messageLike(interaction), action === "clear" ? undefined : rawValue, equipRoleId);
            if (approvedRefund.roleId !== null) return refund(messageLike(interaction), rawValue, {
              amount: approvedRefund.amount, roleId: approvedRefund.roleId,
            });
            const { amount } = await store.refundInventoryItem(session.guildId, interaction.user.id, rawValue, {
              lotId: approvedRefund.lotId, amount: approvedRefund.amount,
            }, interaction.id);
            return `Refunded one copy for ${amount} points.`;
          });
        } catch (err) {
          if (!(err instanceof store.ShopError)) throw err;
          notice = err.message;
        }
      }
      await show(session, interaction, notice);
    } catch (err) { await handleError(interaction, err, mode); }
  });
}
