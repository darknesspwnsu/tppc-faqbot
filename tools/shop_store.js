import { getDb } from "../db.js";
import { SCORE_TABLES, walletBalance, withPointsTransaction } from "./points_store.js";
import { isShopItemCategory } from "./shop_categories.js";

// Retained as a source-table alias for integrations; these are leaderboard scores.
export const POINT_TABLES = SCORE_TABLES;

export class ShopError extends Error {}


const transaction = withPointsTransaction;

export async function listItems(guildId) {
  const [rows] = await getDb().execute("SELECT * FROM shop_items WHERE guild_id = ? ORDER BY item_id", [guildId]);
  return rows.map(row => ({ ...row, currency: "points" }));
}

export async function listPurchases(guildId, userId) {
  const [rows] = await getDb().execute("SELECT * FROM shop_purchases WHERE guild_id = ? AND user_id = ? ORDER BY item_id", [guildId, userId]);
  return rows;
}

export async function balances(guildId, userId) {
  return { points: await walletBalance(guildId, userId) };
}

export async function saveItem(guildId, userId, item) {
  // Changing a listing's role could otherwise sell the same role under an old receipt.
  return transaction(async db => {
    const [rows] = await db.execute("SELECT role_id FROM shop_items WHERE guild_id = ? AND item_id = ? FOR UPDATE", [guildId, item.id]);
    if (rows.length && rows[0].role_id !== item.roleId) throw new ShopError("An item's role cannot change. Pause it and create a new item ID.");
    if (rows.length) {
      await db.execute(`UPDATE shop_items SET name = ?, price = ?, currency = ?, refund_percent = ?, updated_by = ?
        WHERE guild_id = ? AND item_id = ?`, [item.name, item.price, "points", item.refundPercent, userId, guildId, item.id]);
    } else {
      try {
        await db.execute(`INSERT INTO shop_items
          (guild_id, item_id, role_id, name, price, currency, refund_percent, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [guildId, item.id, item.roleId, item.name, item.price, "points", item.refundPercent, userId]);
      } catch (err) {
        if (err.code === "ER_DUP_ENTRY") throw new ShopError("That role already has a shop listing. Edit the existing item instead.");
        throw err;
      }
      // The insert locks both unique listing keys. A checkout for an older
      // binding must have committed before that old listing could be deleted.
      const [conflicts] = await db.execute(
        `SELECT 1 FROM shop_purchases WHERE guild_id = ? AND
          ((item_id = ? AND role_id <> ?) OR (role_id = ? AND item_id <> ?)) LIMIT 1`,
        [guildId, item.id, item.roleId, item.roleId, item.id]
      );
      if (conflicts.length) throw new ShopError("An existing purchase uses this item ID or role. Relist the original item ID and role together, or choose a new ID and role.");
    }
  });
}

export async function deleteItem(guildId, itemId) {
  const [result] = await getDb().execute("DELETE FROM shop_items WHERE guild_id = ? AND item_id = ?", [guildId, itemId]);
  if (!result.affectedRows) throw new ShopError("Item not found.");
}

export async function setItemEnabled(guildId, itemId, enabled, userId) {
  const [result] = await getDb().execute("UPDATE shop_items SET enabled = ?, updated_by = ? WHERE guild_id = ? AND item_id = ?", [enabled ? 1 : 0, userId, guildId, itemId]);
  if (!result.affectedRows) throw new ShopError("Item not found.");
}

export async function setItemCategory(guildId, itemId, category, userId) {
  if (!isShopItemCategory(category)) throw new ShopError("Choose basic, premium, gradient, or other.");
  const [result] = await getDb().execute("UPDATE shop_items SET category = ?, updated_by = ? WHERE guild_id = ? AND item_id = ?", [category, userId, guildId, itemId]);
  if (!result.affectedRows) throw new ShopError("Item not found.");
}

async function event(db, row, action, amount) {
  await db.execute("INSERT INTO shop_events (guild_id, user_id, item_id, action, currency, amount) VALUES (?, ?, ?, ?, ?, ?)",
    [row.guild_id, row.user_id, row.item_id, action, "points", amount]);
}

export async function reservePurchase(guildId, userId, itemId, expected = {}) {
  return transaction(async db => {
    // Listing first, then receipt, then wallet: consistent lock order for shop writes.
    const [items] = await db.execute("SELECT * FROM shop_items WHERE guild_id = ? AND item_id = ? FOR UPDATE", [guildId, itemId]);
    const [receipts] = await db.execute("SELECT * FROM shop_purchases WHERE guild_id = ? AND user_id = ? AND item_id = ? FOR UPDATE", [guildId, userId, itemId]);
    if (receipts.length) {
      const receipt = receipts[0];
      if (receipt.state !== "pending") throw new ShopError("You already own this item or have a refund in progress. Open /inventory to view your purchases.");
      if (expected.roleId !== undefined && receipt.role_id !== expected.roleId) {
        throw new ShopError("This listing changed since you opened the shop. Open /inventory to retry your pending purchase.");
      }
      return receipt;
    }
    if (expected.pendingOnly) throw new ShopError("No pending purchase to retry. Open /inventory to view your current purchases.");
    const item = items[0];
    if (!item || !item.enabled) throw new ShopError("This item is unavailable.");
    if ((expected.roleId !== undefined && item.role_id !== expected.roleId) ||
        (expected.price !== undefined && Number(item.price) !== expected.price) ||
        (expected.refundPercent !== undefined && Number(item.refund_percent) !== expected.refundPercent)) {
      throw new ShopError("This listing changed since you opened the shop. Open /shop again to review its role, price and refund terms.");
    }
    const [result] = await db.execute("UPDATE points_wallets SET balance = balance - ? WHERE guild_id = ? AND user_id = ? AND balance >= ?", [item.price, guildId, userId, item.price]);
    if (!result.affectedRows) throw new ShopError(`You need ${item.price} points.`);
    const row = { ...item, currency: "points", user_id: userId, state: "pending" };
    await db.execute(`INSERT INTO shop_purchases (guild_id, user_id, item_id, role_id, price, currency, refund_percent, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`, [guildId, userId, itemId, item.role_id, item.price, "points", item.refund_percent]);
    await event(db, row, "reserve", item.price);
    return row;
  });
}

export async function finishPurchase(guildId, userId, itemId) {
  await getDb().execute("UPDATE shop_purchases SET state = 'owned' WHERE guild_id = ? AND user_id = ? AND item_id = ? AND state = 'pending'", [guildId, userId, itemId]);
}

export async function beginRefund(guildId, userId, itemId, expected = {}) {
  return transaction(async db => {
    const [rows] = await db.execute("SELECT * FROM shop_purchases WHERE guild_id = ? AND user_id = ? AND item_id = ? FOR UPDATE", [guildId, userId, itemId]);
    const row = rows[0];
    if (!row) throw new ShopError("You have no purchase to refund.");
    if (expected.roleId !== undefined && row.role_id !== expected.roleId) {
      throw new ShopError("This purchase changed since you reviewed the refund. Open /refund again to review the current role.");
    }
    if (row.state === "pending") row.refund_percent = 100;
    if (!row.refund_percent) throw new ShopError("This purchase is non-refundable.");
    if (expected.amount !== undefined && Math.floor(Number(row.price) * Number(row.refund_percent) / 100) !== expected.amount) {
      throw new ShopError("This purchase changed since you reviewed the refund. Open /refund again to review the current refund amount.");
    }
    await db.execute("UPDATE shop_purchases SET state = 'refunding', refund_percent = ? WHERE guild_id = ? AND user_id = ? AND item_id = ?", [row.refund_percent, guildId, userId, itemId]);
    return row;
  });
}

export async function finishRefund(guildId, userId, itemId) {
  return transaction(async db => {
    const [rows] = await db.execute("SELECT * FROM shop_purchases WHERE guild_id = ? AND user_id = ? AND item_id = ? FOR UPDATE", [guildId, userId, itemId]);
    const row = rows[0];
    if (!row || row.state !== "refunding") throw new ShopError("No refund is in progress.");
    const amount = Math.floor(Number(row.price) * Number(row.refund_percent) / 100);
    await db.execute(`INSERT INTO points_wallets (guild_id, user_id, balance)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance)`, [guildId, userId, amount]);
    await event(db, row, "refund", amount);
    await db.execute("DELETE FROM shop_purchases WHERE guild_id = ? AND user_id = ? AND item_id = ?", [guildId, userId, itemId]);
    return { amount, currency: "points" };
  });
}
