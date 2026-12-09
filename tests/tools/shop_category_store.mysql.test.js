import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, initDb } from "../../db.js";
import { ensureShopItemCategoryColumn } from "../../tools/shop_schema.js";
import * as shop from "../../tools/shop_store.js";
import { categoryForItem } from "../../tools/shop_ui.js";

// Explicit opt-in. Run this suite alone in its own *_test database because it
// temporarily restores the legacy shop_items schema to exercise startup repair.
const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guildId = "shop_category_test_guild";
const otherGuildId = "shop_category_test_other";
const tables = ["shop_items", "shop_purchases", "shop_events", "points_wallets"];
const listing = { id: "swift", roleId: "123", name: "Swift", price: 73, refundPercent: 35 };

describe.skipIf(!enabled)("shop category migration and persistence with MySQL", () => {
  let db;
  let initialized = false;

  async function cleanup() {
    for (const table of tables) {
      await db.execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guildId, otherGuildId]);
    }
  }

  async function financialState() {
    const result = {};
    for (const table of ["shop_purchases", "shop_events", "points_wallets"]) {
      const [rows] = await db.execute(`SELECT * FROM ${table} WHERE guild_id IN (?, ?) ORDER BY guild_id, user_id`, [guildId, otherGuildId]);
      result[table] = rows;
    }
    return result;
  }

  async function listingState() {
    const [rows] = await db.execute(`SELECT guild_id, item_id, role_id, name, price, currency, refund_percent, enabled
      FROM shop_items WHERE guild_id IN (?, ?) ORDER BY guild_id, item_id`, [guildId, otherGuildId]);
    return rows;
  }

  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated DB_NAME ending in _test.");
    db = getDb();
    await initDb();
    initialized = true;
  }, 30_000);

  beforeEach(async () => {
    await ensureShopItemCategoryColumn(db);
    await cleanup();
    await shop.saveItem(guildId, "original_staff", listing);
    await shop.saveItem(guildId, "original_staff", { ...listing, id: "lightning", roleId: "456", name: "Lightning" });
    await shop.saveItem(otherGuildId, "other_staff", listing);
    await db.execute(`INSERT INTO points_wallets (guild_id, user_id, balance) VALUES (?, 'buyer', 3157), (?, 'buyer', 987)`,
      [guildId, otherGuildId]);
    // The receipt deliberately differs from today's listing and retains its
    // historical currency, so a category update must preserve those paid terms.
    await db.execute(`INSERT INTO shop_purchases
      (guild_id, user_id, item_id, role_id, price, currency, refund_percent, state)
      VALUES (?, 'buyer', 'swift', '123', 19, 'loot', 25, 'owned')`, [guildId]);
    await db.execute(`INSERT INTO shop_events (guild_id, user_id, item_id, action, currency, amount)
      VALUES (?, 'buyer', 'swift', 'reserve', 'loot', 19)`, [guildId]);
  });

  afterAll(async () => {
    if (!db) return;
    try {
      if (initialized) {
        await ensureShopItemCategoryColumn(db);
        await cleanup();
      }
    } finally {
      await db.end();
    }
  });

  it("creates a nullable VARCHAR(16) category with a NULL default", async () => {
    const [columns] = await db.execute(`SELECT DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'shop_items' AND COLUMN_NAME = 'category'`);
    expect(columns).toHaveLength(1);
    expect(columns[0]).toMatchObject({
      DATA_TYPE: "varchar", CHARACTER_MAXIMUM_LENGTH: 16, IS_NULLABLE: "YES", COLUMN_DEFAULT: null,
    });
  });

  it("upgrades a legacy table repeatedly through startup without changing listings, receipts, or wallets", async () => {
    const [unrelated] = await db.execute("SELECT COUNT(*) AS total FROM shop_items WHERE guild_id NOT IN (?, ?)", [guildId, otherGuildId]);
    if (Number(unrelated[0].total)) throw new Error("Legacy migration test requires shop_items to contain only its dedicated test guilds.");
    await db.execute("ALTER TABLE shop_items DROP COLUMN category");
    const [legacyRows] = await db.execute("SELECT * FROM shop_items WHERE guild_id IN (?, ?) ORDER BY guild_id, item_id", [guildId, otherGuildId]);
    const financialBefore = await financialState();

    await initDb();
    await ensureShopItemCategoryColumn(db);
    await ensureShopItemCategoryColumn(db);
    await initDb();

    const [migratedRows] = await db.execute("SELECT * FROM shop_items WHERE guild_id IN (?, ?) ORDER BY guild_id, item_id", [guildId, otherGuildId]);
    expect(migratedRows.map(({ category, ...row }) => row)).toEqual(legacyRows);
    expect(migratedRows.every(row => row.category === null)).toBe(true);
    expect(await financialState()).toEqual(financialBefore);
    const items = await shop.listItems(guildId);
    expect(items.map(item => [item.item_id, item.category, categoryForItem(item)])).toEqual([
      ["lightning", null, "basic"], ["swift", null, "other"],
    ]);
  }, 30_000);

  it.each(["basic", "premium", "gradient", "other"])("persists %s on one server without changing financial data or role bindings", async category => {
    const financialBefore = await financialState();
    const listingsBefore = await listingState();

    await shop.setItemCategory(guildId, "swift", category, "category_staff");

    expect((await shop.listItems(guildId)).find(item => item.item_id === "swift"))
      .toMatchObject({ category, updated_by: "category_staff", role_id: "123" });
    expect((await shop.listItems(otherGuildId))[0]).toMatchObject({ category: null, updated_by: "other_staff" });
    expect(await listingState()).toEqual(listingsBefore);
    expect(await financialState()).toEqual(financialBefore);
  });

  it("preserves an assigned category across startup and normal name, price, and refund edits", async () => {
    await shop.setItemCategory(guildId, "swift", "basic", "category_staff");
    const financialBefore = await financialState();

    await initDb();
    await shop.saveItem(guildId, "listing_staff", { ...listing, name: "Swift icon", price: 111, refundPercent: 0 });

    expect((await shop.listItems(guildId)).find(item => item.item_id === "swift"))
      .toMatchObject({ category: "basic", name: "Swift icon", price: 111, refund_percent: 0, role_id: "123", updated_by: "listing_staff" });
    expect(await financialState()).toEqual(financialBefore);
  });

  it("rejects invalid categories before sending SQL", async () => {
    const financialBefore = await financialState();
    const listingsBefore = await listingState();
    const execute = vi.spyOn(db, "execute");
    try {
      for (const category of [undefined, null, "", "all", "Basic", "basic ", "unknown", {}, ["basic"]]) {
        await expect(shop.setItemCategory(guildId, "swift", category, "staff")).rejects.toBeInstanceOf(shop.ShopError);
      }
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
    }
    expect(await listingState()).toEqual(listingsBefore);
    expect(await financialState()).toEqual(financialBefore);
  });

  it("reports nonexistent and foreign-server listings without changing any data", async () => {
    const financialBefore = await financialState();
    const listingsBefore = await listingState();
    await expect(shop.setItemCategory(guildId, "missing", "basic", "staff"))
      .rejects.toEqual(new shop.ShopError("Item not found."));
    await expect(shop.setItemCategory("shop_category_test_missing", "swift", "basic", "staff"))
      .rejects.toEqual(new shop.ShopError("Item not found."));
    expect(await listingState()).toEqual(listingsBefore);
    expect(await financialState()).toEqual(financialBefore);
  });
});
