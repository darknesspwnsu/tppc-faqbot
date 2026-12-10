import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import * as shop from "../../tools/shop_store.js";
import { ensureOptionalShopRole } from "../../tools/shop_schema.js";

const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guild = "shop_inventory_test_guild";
const other = "shop_inventory_test_other";
const buyer = "buyer";
const item = { id: "ticket", roleId: null, price: 10, refundPercent: 90, name: "Raffle Ticket" };
const quote = { price: 10, refundPercent: 90, name: item.name };

describe.skipIf(!enabled)("stackable shop inventory with MySQL", () => {
  let db;
  async function clean() {
    for (const table of ["shop_inventory_events", "shop_inventory_lots", "shop_items", "shop_purchases", "shop_events", "points_wallets"]) {
      await db.execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guild, other]);
    }
  }
  const buy = (id, expected = quote) => shop.buyInventoryItem(guild, buyer, item.id, expected, id);
  const holdings = () => shop.listInventoryItems(guild, buyer);
  const wallet = async () => (await shop.balances(guild, buyer)).points;
  const refund = (lotId, id, amount = 9) => shop.refundInventoryItem(guild, buyer, item.id, { lotId, amount }, id);
  const redeem = (quantity, id) => shop.redeemInventoryItem(guild, buyer, item.id, quantity, "staff", id);
  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Run in a dedicated *_test database.");
    await initDb();
    db = getDb();
  }, 30_000);
  beforeEach(async () => {
    await clean();
    await shop.saveItem(guild, "staff", item);
    await db.execute("INSERT INTO points_wallets (guild_id, user_id, balance) VALUES (?, ?, 100)", [guild, buyer]);
  });
  afterAll(async () => {
    if (db) {
      try { await clean(); } finally { await db.end(); }
    }
  });

  it("migrates legacy roles and retains their unique role binding alongside multiple roleless listings", async () => {
    await shop.deleteItem(guild, item.id);
    const role = { ...item, id: "role", roleId: "123" };
    await shop.saveItem(guild, "staff", role);
    const [nonroles] = await db.execute("SELECT COUNT(*) AS total FROM shop_items WHERE role_id IS NULL");
    if (nonroles[0].total) throw new Error("The migration test needs its own isolated database.");
    await db.execute("ALTER TABLE shop_items MODIFY role_id VARCHAR(32) NOT NULL");
    try {
      await ensureOptionalShopRole(db);
      await ensureOptionalShopRole(db);
      await shop.saveItem(guild, "staff", item);
      await shop.saveItem(guild, "staff", { ...item, id: "pass" });
      await expect(shop.saveItem(guild, "staff", { ...role, id: "duplicate-role" })).rejects.toThrow("already has a shop listing");
      expect((await shop.listItems(guild)).map(row => [row.item_id, row.role_id])).toEqual([
        ["pass", null], ["role", "123"], ["ticket", null],
      ]);
    } finally { await ensureOptionalShopRole(db); }
  });

  it("charges once per Discord interaction and stacks identical purchases in a single lot", async () => {
    expect(await Promise.all([buy("same"), buy("same")])).toEqual([
      { amount: 10, currency: "points" }, { amount: 10, currency: "points" },
    ]);
    await Promise.all([buy("one"), buy("two"), buy("three")]);
    const [lots] = await db.execute("SELECT quantity FROM shop_inventory_lots WHERE guild_id = ? AND user_id = ?", [guild, buyer]);
    expect(lots).toEqual([{ quantity: 4 }]);
    expect(await wallet()).toBe(60);
    expect(await holdings()).toEqual([{
      item_id: item.id, role_id: null, state: "owned", name: item.name, price: 10,
      refund_percent: 90, lot_id: expect.stringMatching(/^\d+$/), quantity: 4, refundable_quantity: 4,
    }]);
    await expect(redeem(1, "same")).rejects.toThrow("different action");
    expect(await shop.listInventoryItems(other, buyer)).toEqual([]);
    expect(await shop.listPurchases(guild, buyer)).toEqual([]);
  });

  it("rolls back failed purchases, rejects mixed item types, and rechecks the displayed terms", async () => {
    await expect(buy("bad-price", { ...quote, price: 11 })).rejects.toThrow("listing changed");
    await expect(buy("bad-refund", { ...quote, refundPercent: 50 })).rejects.toThrow("listing changed");
    await expect(buy("bad-name", { ...quote, name: "Different ticket" })).rejects.toThrow("listing changed");
    await expect(shop.reservePurchase(guild, buyer, item.id)).rejects.toThrow("unavailable");
    await shop.saveItem(guild, "staff", { ...item, id: "role", roleId: "123" });
    await expect(shop.buyInventoryItem(guild, buyer, "role", quote, "role-buy")).rejects.toThrow("unavailable");
    await shop.setItemEnabled(guild, item.id, false, "staff");
    await expect(buy("paused")).rejects.toThrow("unavailable");
    await shop.setItemEnabled(guild, item.id, true, "staff");
    await shop.saveItem(guild, "staff", { ...item, price: 101 });
    await expect(buy("poor", { ...quote, price: 101 })).rejects.toThrow("need 101");
    expect(await wallet()).toBe(100);
    expect(await holdings()).toEqual([]);
    const [events] = await db.execute("SELECT * FROM shop_inventory_events WHERE guild_id = ?", [guild]);
    expect(events).toEqual([]);
  });

  it("refunds one available unit at its paid terms, skips nonrefundable units, and preserves receipts after deletion", async () => {
    await shop.saveItem(guild, "staff", { ...item, refundPercent: 0 });
    await buy("kept", { ...quote, refundPercent: 0 });
    await shop.saveItem(guild, "staff", item);
    await buy("old");
    await buy("old-2");
    await shop.saveItem(guild, "staff", { ...item, price: 11, refundPercent: 50 });
    await buy("new", { ...quote, price: 11, refundPercent: 50 });
    await shop.deleteItem(guild, item.id);
    await expect(buy("deleted")).rejects.toThrow("unavailable");
    const [first] = await holdings();
    expect(first).toMatchObject({ name: item.name, quantity: 4, refundable_quantity: 3, price: 10 });
    await expect(refund(first.lot_id, "bad", 20)).rejects.toThrow("refund amount");
    await expect(shop.refundInventoryItem(other, buyer, item.id, { lotId: first.lot_id, amount: 9 }, "other-server")).rejects.toThrow("no longer refundable");
    await Promise.all([refund(first.lot_id, "refund-first"), refund(first.lot_id, "refund-first")]);
    expect(await wallet()).toBe(68);
    await refund(first.lot_id, "refund-second");
    await expect(refund(first.lot_id, "stale")).rejects.toThrow("no longer refundable");
    const [next] = await holdings();
    expect(next).toMatchObject({ quantity: 2, price: 11, refund_percent: 50, refundable_quantity: 1 });
    expect(await refund(next.lot_id, "refund-third", 5)).toEqual({ amount: 5, currency: "points" });
    expect(await wallet()).toBe(82);
    expect(await holdings()).toMatchObject([{ quantity: 1, lot_id: null, refundable_quantity: 0 }]);
  });

  it("redeems multiple units, preferring nonrefundable units, and audits the staff member once", async () => {
    await buy("refundable");
    await shop.saveItem(guild, "staff", { ...item, refundPercent: 0 });
    await buy("fixed", { ...quote, refundPercent: 0 });
    await buy("fixed-2", { ...quote, refundPercent: 0 });
    await shop.deleteItem(guild, item.id);
    await expect(redeem(4, "over")).rejects.toThrow("has 3 available");
    await expect(redeem(-1, "invalid")).rejects.toThrow("positive whole");
    await Promise.all([redeem(2, "use"), redeem(2, "use")]);
    expect(await holdings()).toMatchObject([{ quantity: 1, refundable_quantity: 1 }]);
    expect(await wallet()).toBe(70);
    const [events] = await db.execute(`SELECT actor_id, user_id, quantity, amount FROM shop_inventory_events
      WHERE guild_id = ? AND action = 'redeem'`, [guild]);
    expect(events).toEqual([{ actor_id: "staff", user_id: buyer, quantity: 2, amount: 0 }]);
  });

  it("serializes concurrent redemption and refund so the last unit can only be used once", async () => {
    await buy("one");
    const [{ lot_id }] = await holdings();
    const [r, d] = await Promise.allSettled([refund(lot_id, "refund"), redeem(1, "redeem")]);
    expect([r, d].filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await holdings()).toEqual([]);
    expect(await wallet()).toBe(r.status === "fulfilled" ? 99 : 90);
    const [events] = await db.execute("SELECT action FROM shop_inventory_events WHERE guild_id = ?", [guild]);
    expect(events).toHaveLength(2);
  });

  it("keeps deleted item and role IDs bound to their original type while receipts exist", async () => {
    await buy("first");
    await shop.deleteItem(guild, item.id);
    await expect(shop.saveItem(guild, "staff", { ...item, roleId: "123" })).rejects.toThrow("different ID");
    await shop.saveItem(guild, "staff", item);
    await shop.deleteItem(guild, item.id);
    await redeem(1, "used");
    await shop.saveItem(guild, "staff", { ...item, roleId: "123" });
    await shop.reservePurchase(guild, buyer, item.id);
    await shop.deleteItem(guild, item.id);
    await expect(shop.saveItem(guild, "staff", item)).rejects.toThrow("existing purchase");
  });
});
