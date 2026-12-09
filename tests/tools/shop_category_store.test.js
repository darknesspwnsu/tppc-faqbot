import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), execute: vi.fn() }));
vi.mock("../../db.js", () => ({ getDb: mocks.getDb }));

import { listItems, setItemCategory, ShopError } from "../../tools/shop_store.js";
import { ensureShopItemCategoryColumn, SHOP_SCHEMA } from "../../tools/shop_schema.js";

beforeEach(() => {
  mocks.getDb.mockReturnValue({ execute: mocks.execute });
});

describe("shop category persistence", () => {
  it.each(["basic", "premium", "gradient", "other"])("saves the explicit %s category only on the chosen server listing", async category => {
    mocks.execute.mockResolvedValue([{ affectedRows: 1 }]);

    await setItemCategory("guild", "swift", category, "staff");

    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith(
      "UPDATE shop_items SET category = ?, updated_by = ? WHERE guild_id = ? AND item_id = ?",
      [category, "staff", "guild", "swift"]
    );
  });

  it.each([undefined, null, "", "all", "Basic", " basic", "basic ", "icons", "basic'); DROP TABLE shop_items; --", 0, {}, ["basic"]])(
    "rejects invalid category %j before opening the database", async category => {
      await expect(setItemCategory("guild", "swift", category, "staff")).rejects.toBeInstanceOf(ShopError);
      expect(mocks.getDb).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    }
  );

  it("reports a missing listing", async () => {
    mocks.execute.mockResolvedValue([{ affectedRows: 0 }]);
    await expect(setItemCategory("guild", "missing", "basic", "staff"))
      .rejects.toEqual(new ShopError("Item not found."));
  });

  it("returns stored categories and legacy NULL categories without replacing either", async () => {
    mocks.execute.mockResolvedValue([[
      { item_id: "swift", currency: "points", category: "basic" },
      { item_id: "lightning", currency: "loot", category: null },
    ]]);
    await expect(listItems("guild")).resolves.toEqual([
      { item_id: "swift", currency: "points", category: "basic" },
      { item_id: "lightning", currency: "points", category: null },
    ]);
  });
});

describe("shop category schema migration", () => {
  it("creates new listings with a nullable category and a NULL default", () => {
    expect(SHOP_SCHEMA[0]).toContain("category VARCHAR(16) NULL DEFAULT NULL");
  });

  it("adds the missing category once and leaves existing rows alone on repeated initialization", async () => {
    let exists = false;
    const execute = vi.fn(async sql => {
      if (sql.includes("information_schema.COLUMNS")) return [[{ total: Number(exists) }]];
      exists = true;
      return [{}];
    });

    await ensureShopItemCategoryColumn({ execute });
    await ensureShopItemCategoryColumn({ execute });

    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[0][0]).toMatch(/TABLE_SCHEMA = DATABASE\(\).*TABLE_NAME = 'shop_items'.*COLUMN_NAME = 'category'/s);
    expect(execute.mock.calls.filter(([sql]) => sql.startsWith("ALTER TABLE"))).toEqual([
      ["ALTER TABLE shop_items ADD COLUMN category VARCHAR(16) NULL DEFAULT NULL AFTER refund_percent"],
    ]);
  });

  it("accepts another process adding the column concurrently", async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ total: 0 }]])
      .mockRejectedValueOnce(Object.assign(new Error("Duplicate column"), { code: "ER_DUP_FIELDNAME" }));
    await expect(ensureShopItemCategoryColumn({ execute })).resolves.toBeUndefined();
  });

  it.each(["ER_TABLEACCESS_DENIED_ERROR", "ER_NO_SUCH_TABLE", "ER_DUP_KEYNAME"])("surfaces migration failure %s", async code => {
    const failure = Object.assign(new Error("Migration failed"), { code });
    const execute = vi.fn().mockResolvedValueOnce([[{ total: 0 }]]).mockRejectedValueOnce(failure);
    await expect(ensureShopItemCategoryColumn({ execute })).rejects.toBe(failure);
  });

  it("surfaces a failed schema inspection without attempting an ALTER", async () => {
    const failure = new Error("Schema inspection failed");
    const execute = vi.fn().mockRejectedValueOnce(failure);
    await expect(ensureShopItemCategoryColumn({ execute })).rejects.toBe(failure);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
