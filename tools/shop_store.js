import { getDb } from "../db.js";
import { SCORE_TABLES, walletBalance, withPointsTransaction } from "./points_store.js";
import { isShopItemCategory } from "./shop_categories.js";
import { assertShopRoleAvailable, recordBalanceChanges, RichardRoleError } from "./richard_role_store.js";

// Retained as a source-table alias for integrations; these are leaderboard scores.
export const POINT_TABLES = SCORE_TABLES;

export class ShopError extends Error {}

export const MAX_INVENTORY_QUANTITY = 4_294_967_295;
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
    if (rows.length && rows[0].role_id !== item.roleId) throw new ShopError("An item's role or type cannot change. Create a new item ID.");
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
          ((item_id = ? AND NOT (role_id <=> ?)) OR (role_id = ? AND item_id <> ?)) LIMIT 1`,
        [guildId, item.id, item.roleId, item.roleId, item.id]
      );
      if (conflicts.length) throw new ShopError("An existing purchase uses this item ID or role. Relist the original item ID and role together, or choose a new ID and role.");
      if (item.roleId !== null) {
        const [lots] = await db.execute("SELECT 1 FROM shop_inventory_lots WHERE guild_id = ? AND item_id = ? LIMIT 1", [guildId, item.id]);
        if (lots.length) throw new ShopError("Members own inventory items with this ID. Choose a different ID for the role.");
      }
    }
    if (item.roleId) {
      try { await assertShopRoleAvailable(db, guildId, item.roleId); }
      catch (error) {
        if (error instanceof RichardRoleError) throw new ShopError(error.message);
        throw error;
      }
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
    if (!item || !item.enabled || item.role_id === null) throw new ShopError("This role listing is unavailable.");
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
    await recordBalanceChanges(db, guildId, [userId]);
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
    if (amount) await recordBalanceChanges(db, guildId, [userId]);
    return { amount, currency: "points" };
  });
}

export async function listInventoryItems(guildId, userId) {
  const [lots] = await getDb().execute(
    `SELECT item_id, name, price, refund_percent, quantity, CAST(id AS CHAR) AS lot_id
     FROM shop_inventory_lots WHERE guild_id = ? AND user_id = ?
     ORDER BY item_id, (refund_percent > 0) DESC, id`, [guildId, userId]
  );
  const holdings = new Map();
  for (const lot of lots) {
    if (!holdings.has(lot.item_id)) {
      holdings.set(lot.item_id, {
        item_id: lot.item_id, role_id: null, state: "owned", name: lot.name,
        price: lot.price, refund_percent: lot.refund_percent,
        lot_id: lot.refund_percent ? lot.lot_id : null, quantity: 0, refundable_quantity: 0,
      });
    }
    const holding = holdings.get(lot.item_id);
    holding.quantity += lot.quantity;
    if (lot.refund_percent) holding.refundable_quantity += lot.quantity;
  }
  return [...holdings.values()];
}

// This audit row also claims the Discord request ID. Concurrent deliveries of
// the same request wait for the winner's commit, or can retry if it rolls back.
async function previousInventoryEvent(db, { guildId, requestId, userId, actorId = userId, itemId, action, quantity = 1, amount = 0 }) {
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 64) {
    throw new ShopError("This action needs a valid Discord request ID. Run the command again.");
  }
  try {
    await db.execute(`INSERT INTO shop_inventory_events
      (guild_id, request_id, user_id, actor_id, item_id, action, quantity, amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [guildId, requestId, userId, actorId, itemId, action, quantity, amount]);
    return null;
  } catch (error) {
    if (error.code !== "ER_DUP_ENTRY") throw error;
  }
  const [events] = await db.execute(`SELECT user_id, actor_id, item_id, action, quantity, amount
    FROM shop_inventory_events WHERE guild_id = ? AND request_id = ?`, [guildId, requestId]);
  const prior = events[0];
  if (!prior || prior.action !== action || prior.user_id !== userId || prior.actor_id !== actorId ||
      prior.item_id !== itemId || prior.quantity !== quantity) {
    throw new ShopError("This Discord request was already used for a different action.");
  }
  return prior;
}

export async function buyInventoryItem(guildId, userId, itemId, expected, requestId) {
  if (!Number.isSafeInteger(expected?.price) || expected.price < 1 || expected.price > 1_000_000 ||
      !Number.isSafeInteger(expected.refundPercent) || expected.refundPercent < 0 || expected.refundPercent > 100) {
    throw new ShopError("Open /shop again to review the listing.");
  }
  return transaction(async db => {
    const prior = await previousInventoryEvent(db, { guildId, requestId, userId, itemId, action: "buy", amount: expected.price });
    if (prior) return { amount: prior.amount, currency: "points" };
    const [rows] = await db.execute("SELECT * FROM shop_items WHERE guild_id = ? AND item_id = ? FOR UPDATE", [guildId, itemId]);
    const item = rows[0];
    if (!item || !item.enabled || item.role_id !== null) throw new ShopError("This inventory item is unavailable. Open /shop again.");
    if (item.price !== expected.price || item.refund_percent !== expected.refundPercent ||
        (expected.name !== undefined && item.name !== expected.name)) {
      throw new ShopError("This listing changed since you opened the shop. Open /shop again to review it.");
    }
    // Both purchases and refunds take the lot lock before changing the wallet.
    await db.execute(`INSERT INTO shop_inventory_lots (guild_id, user_id, item_id, name, price, refund_percent, quantity)
      VALUES (?, ?, ?, ?, ?, ?, 1) ON DUPLICATE KEY UPDATE quantity = quantity + 1, name = VALUES(name)`,
      [guildId, userId, itemId, item.name, item.price, item.refund_percent]);
    const [debit] = await db.execute(`UPDATE points_wallets SET balance = balance - ?
      WHERE guild_id = ? AND user_id = ? AND balance >= ?`, [item.price, guildId, userId, item.price]);
    if (!debit.affectedRows) throw new ShopError(`You need ${item.price} points.`);
    await recordBalanceChanges(db, guildId, [userId]);
    return { amount: item.price, currency: "points" };
  });
}

async function removeInventoryUnits(db, lot, quantity) {
  if (quantity === lot.quantity) {
    await db.execute("DELETE FROM shop_inventory_lots WHERE id = CAST(? AS UNSIGNED)", [lot.lot_id]);
  } else {
    await db.execute("UPDATE shop_inventory_lots SET quantity = quantity - ? WHERE id = CAST(? AS UNSIGNED)", [quantity, lot.lot_id]);
  }
}

export async function refundInventoryItem(guildId, userId, itemId, expected, requestId) {
  if (!/^\d{1,20}$/.test(expected?.lotId || "") || !Number.isSafeInteger(expected?.amount) || expected.amount < 0 || expected.amount > 1_000_000) {
    throw new ShopError("Open /refund again to review the item and amount.");
  }
  return transaction(async db => {
    const prior = await previousInventoryEvent(db, { guildId, requestId, userId, itemId, action: "refund", amount: expected.amount });
    if (prior) return { amount: prior.amount, currency: "points" };
    const [lots] = await db.execute(`SELECT CAST(id AS CHAR) AS lot_id, quantity, price, refund_percent
      FROM shop_inventory_lots WHERE id = CAST(? AS UNSIGNED) AND guild_id = ? AND user_id = ? AND item_id = ? FOR UPDATE`,
      [expected.lotId, guildId, userId, itemId]);
    const lot = lots[0];
    if (!lot || !lot.refund_percent) throw new ShopError("This copy is no longer refundable. Open /refund again.");
    const amount = Math.floor(lot.price * lot.refund_percent / 100);
    if (amount !== expected.amount) throw new ShopError("Open /refund again to review the current refund amount.");
    await removeInventoryUnits(db, lot, 1);
    await db.execute(`INSERT INTO points_wallets (guild_id, user_id, balance)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance)`, [guildId, userId, amount]);
    if (amount) await recordBalanceChanges(db, guildId, [userId]);
    return { amount, currency: "points" };
  });
}

export async function redeemInventoryItem(guildId, userId, itemId, quantity, actorId, requestId) {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_INVENTORY_QUANTITY) {
    throw new ShopError("Choose a positive whole quantity within the inventory limit.");
  }
  return transaction(async db => {
    const prior = await previousInventoryEvent(db, { guildId, requestId, userId, actorId, itemId, action: "redeem", quantity });
    if (prior) return { quantity: prior.quantity };
    // Consume nonrefundable copies first, then the oldest remaining terms.
    const [lots] = await db.execute(`SELECT CAST(id AS CHAR) AS lot_id, quantity FROM shop_inventory_lots
      WHERE guild_id = ? AND user_id = ? AND item_id = ? ORDER BY (refund_percent > 0), id FOR UPDATE`,
      [guildId, userId, itemId]);
    const available = lots.reduce((total, lot) => total + lot.quantity, 0);
    if (available < quantity) throw new ShopError(`This member has ${available} available. Choose a smaller quantity.`);
    let remaining = quantity;
    for (const lot of lots) {
      const used = Math.min(lot.quantity, remaining);
      await removeInventoryUnits(db, lot, used);
      remaining -= used;
      if (!remaining) break;
    }
    return { quantity };
  });
}
