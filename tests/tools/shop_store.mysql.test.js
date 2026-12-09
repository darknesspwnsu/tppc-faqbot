import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import * as shop from "../../tools/shop_store.js";
import { adjustPoints, awardPoints, initializePoints, listPointAdjustments, SCORE_TABLES, transferPoints, WALLET_MIGRATION } from "../../tools/points_store.js";

// Explicit opt-in; never point this at the bot's live database.
const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guild = "shop_test_guild";
const otherGuild = "shop_test_other";
const tables = ["shop_items", "shop_purchases", "shop_events", "points_wallets", "points_adjustments", ...Object.values(SCORE_TABLES)];
const listing = { id: "blue", roleId: "123", price: 10, refundPercent: 50, name: "Blue" };

describe.skipIf(!enabled)("shared wallet and shop transactions with MySQL", () => {
  async function cleanup() {
    for (const table of tables) await getDb().execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guild, otherGuild]);
  }
  async function scores(userId = "u1", guildId = guild) {
    const result = {};
    for (const [source, table] of Object.entries(SCORE_TABLES)) {
      const [rows] = await getDb().execute(`SELECT score FROM ${table} WHERE guild_id = ? AND user_id = ?`, [guildId, userId]);
      result[source] = Number(rows[0]?.score || 0);
    }
    return result;
  }
  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated DB_NAME ending in _test.");
    await initDb();
  }, 30_000);
  beforeEach(async () => {
    await cleanup();
    await shop.saveItem(guild, "staff", listing);
    await awardPoints({ guildId: guild, source: "loot", winners: [{ userId: "u1", displayName: "User" }], points: 30 });
  });
  afterAll(async () => {
    if (process.env.DB_NAME?.endsWith("_test")) {
      await cleanup();
      await getDb().end();
    }
  });

  it("reserves once for concurrent duplicate buys and keeps the original receipt", async () => {
    const receipts = await Promise.all([shop.reservePurchase(guild, "u1", "blue"), shop.reservePurchase(guild, "u1", "blue")]);
    expect(receipts.map(row => Number(row.price))).toEqual([10, 10]);
    expect((await shop.balances(guild, "u1")).points).toBe(20);
    expect((await scores()).loot).toBe(30);
    await shop.saveItem(guild, "staff", { ...listing, price: 99, refundPercent: 0 });
    await shop.setItemEnabled(guild, "blue", false, "staff");
    const retry = await shop.reservePurchase(guild, "u1", "blue");
    expect(retry).toMatchObject({ currency: "points", refund_percent: 50, state: "pending" });
    await shop.finishPurchase(guild, "u1", "blue");
    await expect(shop.reservePurchase(guild, "u1", "blue")).rejects.toThrow("already own");
    const [events] = await getDb().execute("SELECT * FROM shop_events WHERE guild_id = ?", [guild]);
    expect(events).toHaveLength(1);
  });

  it("credits the original refund once under concurrent refund attempts", async () => {
    await shop.reservePurchase(guild, "u1", "blue");
    await shop.finishPurchase(guild, "u1", "blue");
    await shop.saveItem(guild, "staff", { ...listing, price: 100, refundPercent: 100 });
    await shop.beginRefund(guild, "u1", "blue");
    const results = await Promise.allSettled([shop.finishRefund(guild, "u1", "blue", "User"), shop.finishRefund(guild, "u1", "blue", "User")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await shop.balances(guild, "u1")).points).toBe(25);
    expect((await scores()).loot).toBe(30);
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
  });

  it("rolls back insufficient funds without creating receipts or audit entries", async () => {
    await shop.saveItem(guild, "staff", { ...listing, price: 31 });
    await expect(shop.reservePurchase(guild, "u1", "blue")).rejects.toThrow("need 31");
    expect((await shop.balances(guild, "u1")).points).toBe(30);
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
    const [events] = await getDb().execute("SELECT * FROM shop_events WHERE guild_id = ?", [guild]);
    expect(events).toEqual([]);
  });

  it.each([
    { price: 11, refundPercent: 50 },
    { price: 10, refundPercent: 0 },
  ])("rejects a checkout if its displayed price or refund terms changed: %j", async changed => {
    await shop.saveItem(guild, "staff", { ...listing, ...changed });
    await expect(shop.reservePurchase(guild, "u1", "blue", {
      price: listing.price, refundPercent: listing.refundPercent,
    })).rejects.toThrow("listing changed");
    expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
    const [events] = await getDb().execute("SELECT * FROM shop_events WHERE guild_id = ?", [guild]);
    expect(events).toEqual([]);
  });

  it("checks the displayed price after acquiring the listing lock", async () => {
    const edit = await getDb().getConnection();
    let checkout;
    try {
      await edit.beginTransaction();
      await edit.execute("UPDATE shop_items SET price = 20 WHERE guild_id = ? AND item_id = 'blue'", [guild]);
      checkout = shop.reservePurchase(guild, "u1", "blue", { price: 10, refundPercent: 50 });
      // Checkout must wait for this edit and validate the newly committed terms.
      await new Promise(resolve => setTimeout(resolve, 25));
      await edit.commit();
      await expect(checkout).rejects.toThrow("listing changed");
    } finally {
      await edit.rollback();
      edit.release();
    }
    expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
  });

  it("retries a paid pending purchase despite stale displayed terms and a paused listing", async () => {
    await shop.reservePurchase(guild, "u1", "blue", { price: 10, refundPercent: 50 });
    await shop.saveItem(guild, "staff", { ...listing, price: 99, refundPercent: 0 });
    await shop.setItemEnabled(guild, "blue", false, "staff");
    const receipt = await shop.reservePurchase(guild, "u1", "blue", { price: 99, refundPercent: 0 });
    expect(receipt).toMatchObject({ price: 10, refund_percent: 50, state: "pending" });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 20 });
    const [events] = await getDb().execute("SELECT * FROM shop_events WHERE guild_id = ?", [guild]);
    expect(events).toHaveLength(1);
  });

  it("rejects an outdated refund amount before changing a completed receipt's state", async () => {
    await shop.reservePurchase(guild, "u1", "blue");
    // A pending-purchase preview offered a full 10-point cancellation. Delivery
    // completed before confirmation, so only its saved 50% refund now applies.
    await shop.finishPurchase(guild, "u1", "blue");
    await expect(shop.beginRefund(guild, "u1", "blue", { amount: 10 })).rejects.toThrow("purchase changed");
    expect((await shop.listPurchases(guild, "u1"))[0]).toMatchObject({ state: "owned", refund_percent: 50 });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 20 });
    await shop.beginRefund(guild, "u1", "blue", { amount: 5 });
    expect(await shop.finishRefund(guild, "u1", "blue")).toMatchObject({ amount: 5 });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 25 });
  });

  it("validates pending cancellation against the full paid amount even for non-refundable items", async () => {
    await shop.saveItem(guild, "staff", { ...listing, refundPercent: 0 });
    await shop.reservePurchase(guild, "u1", "blue");
    await expect(shop.beginRefund(guild, "u1", "blue", { amount: 0 })).rejects.toThrow("purchase changed");
    expect((await shop.listPurchases(guild, "u1"))[0]).toMatchObject({ state: "pending", refund_percent: 0 });
    const refund = await shop.beginRefund(guild, "u1", "blue", { amount: 10 });
    expect(refund.refund_percent).toBe(100);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 20 });
    expect(await shop.finishRefund(guild, "u1", "blue")).toMatchObject({ amount: 10 });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
  });

  it("does not overspend when buying two different items concurrently", async () => {
    await shop.saveItem(guild, "staff", { ...listing, price: 20 });
    await shop.saveItem(guild, "staff", { ...listing, id: "red", roleId: "456", price: 20 });
    const results = await Promise.allSettled([shop.reservePurchase(guild, "u1", "blue"), shop.reservePurchase(guild, "u1", "red")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await shop.balances(guild, "u1")).points).toBe(10);
  });

  it("allows full cancellation of a non-refundable pending purchase", async () => {
    await shop.saveItem(guild, "staff", { ...listing, refundPercent: 0 });
    await shop.reservePurchase(guild, "u1", "blue");
    await shop.beginRefund(guild, "u1", "blue");
    expect(await shop.finishRefund(guild, "u1", "blue", "User")).toEqual({ amount: 10, currency: "points" });
    expect((await shop.balances(guild, "u1")).points).toBe(30);
  });

  it("blocks refunds on a completed non-refundable purchase", async () => {
    await shop.saveItem(guild, "staff", { ...listing, refundPercent: 0 });
    await shop.reservePurchase(guild, "u1", "blue");
    await shop.finishPurchase(guild, "u1", "blue");
    await expect(shop.beginRefund(guild, "u1", "blue")).rejects.toThrow("non-refundable");
  });

  it("scopes all funds, listings and receipts to a guild and forbids role reassignment", async () => {
    expect(await shop.listItems(otherGuild)).toEqual([]);
    await expect(shop.reservePurchase(otherGuild, "u1", "blue")).rejects.toThrow("unavailable");
    await expect(shop.saveItem(guild, "staff", { ...listing, roleId: "456" })).rejects.toThrow("cannot change");
    await expect(shop.saveItem(guild, "staff", { ...listing, id: "other" })).rejects.toThrow();
    expect((await shop.balances(otherGuild, "u1")).points).toBe(0);
  });

  it.each(["pending", "owned", "refunding"])("deletes a listing while preserving its %s receipt and role binding", async state => {
    await shop.reservePurchase(guild, "u1", "blue");
    if (state !== "pending") await shop.finishPurchase(guild, "u1", "blue");
    if (state === "refunding") await shop.beginRefund(guild, "u1", "blue");
    const before = await shop.listPurchases(guild, "u1");
    await shop.saveItem(otherGuild, "staff", listing);
    await shop.deleteItem(guild, "blue");
    await expect(shop.deleteItem(guild, "blue")).rejects.toThrow("Item not found");
    expect(await shop.listItems(guild)).toEqual([]);
    expect(await shop.listItems(otherGuild)).toHaveLength(1);
    expect(await shop.listPurchases(guild, "u1")).toEqual(before);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 20 });
    await expect(shop.reservePurchase(guild, "new-user", "blue")).rejects.toThrow("unavailable");
    if (state === "pending") {
      await expect(shop.reservePurchase(guild, "u1", "blue", { roleId: "456" })).rejects.toThrow("listing changed");
      expect(await shop.reservePurchase(guild, "u1", "blue", { roleId: "123" })).toEqual(before[0]);
    }
    await expect(shop.saveItem(guild, "staff", { ...listing, id: "different" })).rejects.toThrow("existing purchase");
    await expect(shop.saveItem(guild, "staff", { ...listing, roleId: "456" })).rejects.toThrow("existing purchase");
    expect(await shop.listItems(guild)).toEqual([]);
    await shop.saveItem(guild, "staff", { ...listing, price: 45, refundPercent: 0 });
    expect(await shop.listPurchases(guild, "u1")).toEqual(before);
    await shop.deleteItem(guild, "blue");
    if (state !== "refunding") await shop.beginRefund(guild, "u1", "blue");
    const amount = state === "pending" ? 10 : 5;
    expect(await shop.finishRefund(guild, "u1", "blue")).toEqual({ amount, currency: "points" });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 20 + amount });
    await shop.saveItem(guild, "staff", { ...listing, roleId: "456" });
    expect((await shop.listItems(guild))[0].role_id).toBe("456");
  });

  it("rejects an old Buy quote after replacing a deleted listing with a different role at the same price", async () => {
    await shop.deleteItem(guild, "blue");
    await shop.saveItem(guild, "staff", { ...listing, roleId: "456" });
    const staleQuote = { roleId: "123", price: 10, refundPercent: 50 };
    await expect(shop.reservePurchase(guild, "u1", "blue", staleQuote)).rejects.toThrow("listing changed");
    expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
  });

  it("keeps a stale inventory retry from charging again after a pending purchase was cancelled", async () => {
    const expected = { pendingOnly: true, roleId: "123" };
    await shop.reservePurchase(guild, "u1", "blue");
    expect(await shop.reservePurchase(guild, "u1", "blue", expected)).toMatchObject({ state: "pending" });
    await shop.beginRefund(guild, "u1", "blue");
    await shop.finishRefund(guild, "u1", "blue");
    await expect(shop.reservePurchase(guild, "u1", "blue", expected)).rejects.toThrow("No pending purchase");
    expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
    expect(await shop.listPurchases(guild, "u1")).toEqual([]);
  });

  it("rejects a stale refund confirmation for a replacement role at the same refund amount", async () => {
    await shop.reservePurchase(guild, "u1", "blue");
    await shop.finishPurchase(guild, "u1", "blue");
    await shop.beginRefund(guild, "u1", "blue", { roleId: "123", amount: 5 });
    await shop.finishRefund(guild, "u1", "blue");
    await shop.deleteItem(guild, "blue");
    await shop.saveItem(guild, "staff", { ...listing, roleId: "456" });
    await shop.reservePurchase(guild, "u1", "blue");
    await shop.finishPurchase(guild, "u1", "blue");
    await expect(shop.beginRefund(guild, "u1", "blue", { roleId: "123", amount: 5 })).rejects.toThrow("purchase changed");
    expect(await shop.listPurchases(guild, "u1")).toMatchObject([{ role_id: "456", state: "owned" }]);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 15 });
  });

  it("serializes checkout against deletion and keeps every paid receipt", async () => {
    const [buy, deletion] = await Promise.allSettled([
      shop.reservePurchase(guild, "u1", "blue"), shop.deleteItem(guild, "blue"),
    ]);
    expect(deletion.status).toBe("fulfilled");
    expect(await shop.listItems(guild)).toEqual([]);
    if (buy.status === "fulfilled") {
      expect(await shop.balances(guild, "u1")).toEqual({ points: 20 });
      expect(await shop.listPurchases(guild, "u1")).toMatchObject([{ role_id: "123", state: "pending" }]);
    } else {
      expect(buy.reason.message).toContain("unavailable");
      expect(await shop.balances(guild, "u1")).toEqual({ points: 30 });
      expect(await shop.listPurchases(guild, "u1")).toEqual([]);
    }
  });

  it("pools mixed-source awards and keeps source scores through spending and resets", async () => {
    const winners = [{ userId: "u1", displayName: "User" }];
    await awardPoints({ guildId: guild, source: "trivia", winners, points: 10 });
    await awardPoints({ guildId: guild, source: "scramble", winners });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 41 });
    await shop.saveItem(guild, "staff", { ...listing, price: 35 });
    await shop.reservePurchase(guild, "u1", "blue");
    expect(await shop.balances(guild, "u1")).toEqual({ points: 6 });
    expect(await scores()).toEqual({ loot: 30, trivia: 10, scramble: 1 });
    await getDb().execute("DELETE FROM loot_scores WHERE guild_id = ?", [guild]);
    await initializePoints();
    expect(await shop.balances(guild, "u1")).toEqual({ points: 6 });
    await awardPoints({ guildId: guild, source: "loot", winners });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 7 });
    expect((await scores()).loot).toBe(1);
  });

  it("seeds remaining legacy scores once and preserves pending purchases and refunds", async () => {
    await cleanup();
    await shop.saveItem(guild, "staff", listing);
    for (const [source, amount] of [["loot", 5], ["trivia", 10], ["scramble", 2]]) {
      await getDb().execute(`INSERT INTO ${SCORE_TABLES[source]} (guild_id, user_id, display_name, score) VALUES (?, 'u1', 'User', ?)`, [guild, amount]);
    }
    await getDb().execute("INSERT INTO shop_purchases (guild_id,user_id,item_id,role_id,price,currency,refund_percent,state) VALUES (?, 'u1', 'blue', '123', 1, 'loot', 0, 'pending')", [guild]);
    await getDb().execute("UPDATE shop_items SET currency = 'loot' WHERE guild_id = ?", [guild]);
    await getDb().execute("DELETE FROM points_migrations WHERE migration_id = ?", [WALLET_MIGRATION]);
    expect(await initializePoints()).toBe(true);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 17 });
    expect((await shop.listItems(guild))[0].currency).toBe("points");
    expect(await shop.reservePurchase(guild, "u1", "blue")).toMatchObject({ currency: "loot", state: "pending" });
    expect(await shop.balances(guild, "u1")).toEqual({ points: 17 });
    await shop.beginRefund(guild, "u1", "blue");
    await shop.finishRefund(guild, "u1", "blue");
    expect(await shop.balances(guild, "u1")).toEqual({ points: 18 });
    expect(await scores()).toEqual({ loot: 5, trivia: 10, scramble: 2 });
    expect(await initializePoints()).toBe(false);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 18 });
  });

  it("records staff credits and debits without changing leaderboard scores", async () => {
    expect(await adjustPoints({ guildId: guild, actorId: "staff", userId: "u1", amount: 20, action: "credit", reason: "Contest prize" })).toEqual({ balance: 50 });
    expect(await adjustPoints({ guildId: guild, actorId: "staff", userId: "u1", amount: 5, action: "debit", reason: "Rule violation" })).toEqual({ balance: 45 });
    const history = await listPointAdjustments(guild, "u1");
    expect(history.map(row => [row.actor_id, row.action, Number(row.amount), row.reason])).toEqual([
      ["staff", "debit", 5, "Rule violation"], ["staff", "credit", 20, "Contest prize"],
    ]);
    expect(await scores()).toEqual({ loot: 30, trivia: 0, scramble: 0 });
    expect(await listPointAdjustments(otherGuild, "u1")).toEqual([]);
  });

  it("moves a full wallet to a replacement account once without minting points", async () => {
    await adjustPoints({ guildId: guild, actorId: "staff", userId: "u2", amount: 2, action: "credit", reason: "Existing balance" });
    const results = await Promise.allSettled([
      transferPoints({ guildId: guild, actorId: "staff", fromUserId: "u1", toUserId: "u2", amount: "all", reason: "Hacked account recovery" }),
      transferPoints({ guildId: guild, actorId: "staff", fromUserId: "u1", toUserId: "u2", amount: "all", reason: "Hacked account recovery" }),
    ]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 0 });
    expect(await shop.balances(guild, "u2")).toEqual({ points: 32 });
    const history = await listPointAdjustments(guild, "u2");
    expect(history[0]).toMatchObject({ action: "transfer_in", counterparty_id: "u1", reason: "Hacked account recovery" });
    expect(Number(history[0].amount)).toBe(30);
    expect(await scores()).toEqual({ loot: 30, trivia: 0, scramble: 0 });
  });

  it("rejects concurrent overspending between staff debits and shop purchases", async () => {
    await shop.saveItem(guild, "staff", { ...listing, price: 20 });
    const results = await Promise.allSettled([
      adjustPoints({ guildId: guild, actorId: "staff", userId: "u1", amount: 20, action: "debit", reason: "Penalty" }),
      shop.reservePurchase(guild, "u1", "blue"),
    ]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(await shop.balances(guild, "u1")).toEqual({ points: 10 });
  });
});
