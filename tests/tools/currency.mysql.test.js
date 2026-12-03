import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, initDb } from "../../db.js";
import { adjustPoints, listPointAdjustments, setPoints, transferPoints, walletBalance } from "../../tools/points_store.js";

const enabled = process.env.SHOP_TEST_MYSQL === "1";
const guild = "currency_test_guild";
const otherGuild = "currency_test_other";
const staff = { guildId: guild, actorId: "staff", userId: "u1", reason: "Test balance correction" };

describe.skipIf(!enabled)("exact currency balance controls with MySQL", () => {
  async function cleanup() {
    for (const table of ["points_wallets", "points_adjustments"]) {
      await getDb().execute(`DELETE FROM ${table} WHERE guild_id IN (?, ?)`, [guild, otherGuild]);
    }
  }
  beforeAll(async () => {
    if (!process.env.DB_NAME?.endsWith("_test")) throw new Error("Use a dedicated DB_NAME ending in _test.");
    await initDb();
  }, 30_000);
  beforeEach(cleanup);
  afterAll(async () => {
    if (process.env.DB_NAME?.endsWith("_test")) {
      await cleanup();
      await getDb().end();
    }
  });

  it("sets exact balances including zero and records signed deltas with the original reason", async () => {
    await adjustPoints({ ...staff, action: "credit", amount: 50 });
    expect(await setPoints({ ...staff, amount: 20 })).toEqual({ balance: 20, previousBalance: 50, delta: -30 });
    expect(await setPoints({ ...staff, amount: 25 })).toEqual({ balance: 25, previousBalance: 20, delta: 5 });
    expect(await setPoints({ ...staff, amount: 0 })).toEqual({ balance: 0, previousBalance: 25, delta: -25 });
    expect(await walletBalance(guild, "u1")).toBe(0);
    const history = await listPointAdjustments(guild, "u1");
    expect(history.slice(0, 3).map(row => [row.action, Number(row.amount), row.reason])).toEqual([
      ["set_debit", 25, staff.reason], ["set_credit", 5, staff.reason], ["set_debit", 30, staff.reason],
    ]);
    expect(await walletBalance(otherGuild, "u1")).toBe(0);
    expect(await listPointAdjustments(otherGuild, "u1")).toEqual([]);
  });

  it("serializes simultaneous sets against the actual current balance", async () => {
    await adjustPoints({ ...staff, action: "credit", amount: 10 });
    const results = await Promise.all([setPoints({ ...staff, amount: 20 }), setPoints({ ...staff, amount: 30 })]);
    const balance = await walletBalance(guild, "u1");
    expect([20, 30]).toContain(balance);
    expect(results.reduce((sum, result) => sum + result.delta, 10)).toBe(balance);
    expect(await listPointAdjustments(guild, "u1")).toHaveLength(3);
  });

  it("keeps an exact set and simultaneous debit from making a wallet negative", async () => {
    await adjustPoints({ ...staff, action: "credit", amount: 10 });
    const results = await Promise.allSettled([
      setPoints({ ...staff, amount: 0 }),
      adjustPoints({ ...staff, action: "debit", amount: 10 }),
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(await walletBalance(guild, "u1")).toBe(0);
    const history = await listPointAdjustments(guild, "u1");
    const deltas = history.reduce((sum, row) => sum + (["debit", "set_debit"].includes(row.action) ? -Number(row.amount) : Number(row.amount)), 0);
    expect(deltas).toBe(0);
  });

  it("allows transfer after a set and records a no-op set explicitly", async () => {
    await setPoints({ ...staff, amount: 20 });
    await setPoints({ ...staff, amount: 20 });
    expect(await transferPoints({ guildId: guild, actorId: "staff", fromUserId: "u1", toUserId: "u2", amount: "all", reason: "Hacked account recovery" })).toEqual({ amount: 20, fromBalance: 0, toBalance: 20 });
    const history = await listPointAdjustments(guild, "u1");
    expect(history.map(row => [row.action, Number(row.amount)])).toEqual([["transfer_out", 20], ["set_unchanged", 0], ["set_credit", 20]]);
  });
});
