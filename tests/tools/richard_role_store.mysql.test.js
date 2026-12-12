import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import { ensureWalletRanking } from "../../tools/points_schema.js";
import { adjustPoints, awardPoints, setPoints, transferPoints } from "../../tools/points_store.js";
import * as shop from "../../tools/shop_store.js";
import * as store from "../../tools/richard_role_store.js";

const guild = "richard_store_fixture";
const other = "richard_store_other";
const tables = ["points_wallets", "points_adjustments", "richard_role_settings", "trivia_scores",
  "shop_items", "shop_purchases", "shop_events", "shop_inventory_lots", "shop_inventory_events"];
const staff = { guildId: guild, actorId: "staff", reason: "Test award" };
const set = (userId, amount) => setPoints({ ...staff, userId, amount });
const award = (userIds, points) => awardPoints({ guildId: guild, source: "trivia", points,
  winners: userIds.map(userId => ({ userId, displayName: userId })) });
const configure = roleId => store.configureRichardRole(guild, { roleId, enabled: true });
const ranking = async () => (await store.listRichardCandidates(guild)).map(row => row.userId);

describe.skipIf(process.env.RICHARD_TEST_MYSQL !== "1")("Richard role ordering and coordination with MySQL", () => {
  let db;
  let initialized = false;
  async function clean() {
    for (const table of tables) await db.execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guild, other]);
  }
  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated test database ending in _test.");
    db = getDb();
    await initDb();
    initialized = true;
  });
  beforeEach(clean);
  afterAll(async () => {
    if (!db) return;
    try { if (initialized) await clean(); }
    finally { await db.end(); }
  });

  it("preserves legacy timestamp order through migration; indistinguishable old ties use numeric ID", async () => {
    const [otherWallets] = await db.execute("SELECT 1 FROM points_wallets WHERE guild_id <> ? LIMIT 1", [guild]);
    if (otherWallets.length) throw new Error("The migration test needs a dedicated database with no other wallets.");
    await db.execute(`INSERT INTO points_wallets (guild_id, user_id, balance, updated_at) VALUES
      (?, '99', 60, '2021-01-02'), (?, '100', 60, '2021-01-02'), (?, '888', 60, '2021-01-01')`, [guild, guild, guild]);
    await db.execute("ALTER TABLE points_wallets DROP INDEX guild_balance, DROP COLUMN reached_order");
    await ensureWalletRanking(db);
    await ensureWalletRanking(db);
    await set("1", 60);
    expect(await ranking()).toEqual(["888", "99", "100", "1"]);
  });
  it("awards first place to the earliest arrival at the current balance, even after leaving and returning or setting the same amount", async () => {
    await set("900", 60);
    await award(["2"], 60);
    await set("900", 60);
    expect(await ranking()).toEqual(["900", "2"]);
    await set("900", 65);
    await adjustPoints({ ...staff, userId: "900", amount: 5, action: "debit" });
    expect(await ranking()).toEqual(["2", "900"]);
    await award(["77", "5"], 60);
    expect(await ranking()).toEqual(["2", "900", "5", "77"]);
    await transferPoints({ ...staff, fromUserId: "5", toUserId: "11", amount: 5 });
    await set("11", 50);
    expect(await ranking()).toEqual(["2", "900", "77", "5"]);
    expect(await store.listRichardCandidates(guild, 1, 2)).toEqual([{ userId: "900", balance: 60 }, { userId:"77", balance: 60 }]);
    expect(await store.getRichardSettings(guild)).toBeNull();
  });
  it("records the handoff order for role and inventory purchases and refunds; replay and zero-point refunds keep it", async () => {
    await set("11", 90);
    await set("22", 85);
    const role = { id: "role", roleId: "800", name: "Blue", price: 5, refundPercent: 100 };
    const ticket = { id: "ticket", roleId: null, name: "Ticket", price: 5, refundPercent: 100 };
    await shop.saveItem(guild, "staff", role);
    await shop.reservePurchase(guild, "11", role.id);
    expect(await ranking()).toEqual(["22", "11"]);
    await shop.finishPurchase(guild, "11", role.id);
    await set("22", 90);
    await shop.beginRefund(guild, "11", role.id);
    await shop.finishRefund(guild, "11", role.id);
    expect(await ranking()).toEqual(["22", "11"]);
    await shop.saveItem(guild, "staff", ticket);
    const quote = { price: 5, refundPercent: 100, name: ticket.name };
    await shop.buyInventoryItem(guild, "22", ticket.id, quote, "buy");
    await set("11", 85);
    await shop.buyInventoryItem(guild, "22", ticket.id, quote, "buy");
    expect(await ranking()).toEqual(["22", "11"]);
    const [lot] = await shop.listInventoryItems(guild, "22");
    await set("11", 90);
    await shop.refundInventoryItem(guild, "22", ticket.id, {lotId: lot.lot_id, amount: 5}, "refund");
    expect(await ranking()).toEqual(["11", "22"]);
    await shop.saveItem(guild, "staff", { ...ticket, price: 1, refundPercent: 1 });
    await shop.buyInventoryItem(guild, "22", ticket.id, { name: ticket.name, price: 1, refundPercent: 1 }, "penny");
    await set("11", 89);
    const [penny] = await shop.listInventoryItems(guild, "22");
    await shop.refundInventoryItem(guild, "22", ticket.id, { lotId: penny.lot_id, amount: 0 }, "penny-refund");
    expect(await ranking()).toEqual(["22", "11"]);
  });
  it("cannot lose a newer change while completing an earlier sync and clears pending only after a successful handoff", async () => {
    const original = await configure("700");
    await set("900", 100);
    expect(await store.setRichardResult(guild, { revision: original.revision, holderId: "111" })).toBe(false);
    expect(await store.listRichardGuilds({ pendingOnly: true })).toContain(guild);
    const { revision } = await store.getRichardSettings(guild);
    await store.setRichardResult(guild, { revision, holderId: null, lastError: "Unable to manage role" });
    expect(await store.getRichardSettings(guild)).toMatchObject({ pending: true, lastError: "Unable to manage role" });
    await store.setRichardResult(guild, { revision, holderId: "900" });
    expect(await store.getRichardSettings(guild)).toMatchObject({ pending: false, holderId: "900", lastError: null });
    await set("900", 100);
    expect((await store.getRichardSettings(guild)).pending).toBe(false);
    await set("900", 101);
    expect((await store.getRichardSettings(guild)).pending).toBe(true);
  });
  it("reserves disabled, retired, and actively bound role IDs and rejects shop roles with surviving receipts", async () => {
    const item = { id: "blue", roleId: "600", name: "Blue", price: 5, refundPercent: 100 };
    await configure("600");
    await store.configureRichardRole(guild, { enabled:false });
    await expect(shop.saveItem(guild, "staff", item)).rejects.toThrow("reserved");
    await configure("700");
    await expect(shop.saveItem(guild, "staff", item)).rejects.toThrow("reserved");
    await expect(configure("800")).rejects.toThrow("Cleanup");
    const current = await store.getRichardSettings(guild);
    await store.setRichardResult(guild, {revision: current.revision, holderId: null, cleanupComplete:true});
    await shop.saveItem(guild, "staff", item);
    await expect(configure("600")).rejects.toThrow("shop");
    await set("1", 75);
    await shop.reservePurchase(guild, "1", item.id);
    await shop.deleteItem(guild, item.id);
    await expect(configure("600")).rejects.toThrow("outstanding purchase");
    await store.disableMissingRichardRole(guild, "700");
    expect(await store.getRichardSettings(guild)).toMatchObject({roleId:null, enabled:false, lastError:expect.stringMatching(/deleted/)});
  });
  it("prevents simultaneous configuration and shop listing of the same role", async () => {
    for (let i = 0; i < 8; i++) {
      await clean();
      const item = { id: "blue", roleId: "600", name: "Blue", price: 5, refundPercent: 100 };
      const both = await Promise.allSettled([shop.saveItem(guild, "staff", item), configure("600")]);
      expect(both.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(both.find(r => r.status === "rejected").reason.message).toMatch(/reserved|shop/);
    }
  });
  it("serializes independent balance commits and never breaks a truly simultaneous tie arbitrarily", async () => {
    await Promise.all(["101", "102", "103", "104"].map(id => set(id, 62)));
    const [rows] = await db.execute(`SELECT user_id, reached_order FROM points_wallets WHERE guild_id = ? ORDER BY reached_order`, [guild]);
    expect(new Set(rows.map(r => r.reached_order)).size).toBe(4);
    expect(await ranking()).toEqual(rows.map(r => r.user_id));
    const before = await configure("500");
    await expect(transferPoints({ ...staff, fromUserId:"101", toUserId:"102", amount:10000 })).rejects.toThrow();
    expect((await store.getRichardSettings(guild)).revision).toEqual(before.revision);
  });
  it("orders overlapping transactions by reaching the committed balance, even if transactions began in reverse order", async () => {
    await set("100", 59);
    await set("900", 59);
    const first = await db.getConnection();
    try {
      await first.beginTransaction();
      await first.execute("UPDATE points_wallets SET balance = 60 WHERE guild_id = ? AND user_id = '100'", [guild]);
      await set("900", 60);
      await store.recordBalanceChanges(first, guild, ["100"]);
      await first.commit();
    } finally {
      await first.rollback();
      first.release();
    }
    expect(await ranking()).toEqual(["900", "100"]);
  });
  it("serializes two bot workers for the same guild and exposes a single connection to each", async () => {
    let entered;
    const firstEntered = new Promise(resolve => { entered = resolve; });
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const calls = [];
    const first = store.withRichardGuildLock(guild, async conn => {
      calls.push("first");
      await store.configureRichardRole(guild, {enabled:true, roleId:"700"}, conn);
      entered();
      await barrier;
      calls.push("first exit");
    });
    await firstEntered;
    const second = store.withRichardGuildLock(guild, async conn => {
      calls.push("second");
      expect(await store.getRichardSettings(guild, conn)).toMatchObject({ roleId:"700" });
    });
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(["first", "first exit", "second"]);
  });
});
