import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth.js", () => ({
  isAdminOrPrivileged: vi.fn(() => false),
  isPrivilegedRole: vi.fn(() => false),
}));
vi.mock("../../shared/logger.js", () => ({
  logger: { error: vi.fn(), serializeError: err => ({ message: err.message }) },
}));
vi.mock("../../tools/shop_store.js", async importOriginal => {
  const original = await importOriginal();
  return {
    ...original,
    listItems: vi.fn(), listPurchases: vi.fn(), balances: vi.fn(), saveItem: vi.fn(),
    setItemEnabled: vi.fn(), reservePurchase: vi.fn(), finishPurchase: vi.fn(),
    beginRefund: vi.fn(), finishRefund: vi.fn(),
  };
});

import { purchase, selectStyle, unequipStyle, refund, withShopActionLock } from "../../tools/shop_actions.js";
import * as store from "../../tools/shop_store.js";
import { isAdminOrPrivileged, isPrivilegedRole } from "../../auth.js";

const blue = { item_id: "blue", role_id: "123", enabled: 1, price: 10, currency: "points", refund_percent: 0, name: "Blue" };
const red = { ...blue, item_id: "red", role_id: "456", name: "Red" };
const green = { ...blue, item_id: "green", role_id: "789", name: "Green" };
const external = { ...blue, item_id: "external", role_id: "888", name: "External" };
const owned = item => ({ ...item, state: "owned" });

function setup(receipts = [], activeIds = []) {
  store.listPurchases.mockResolvedValue(receipts);
  const roles = new Map([blue, red, green, external, { role_id: "999" }].map(item => [item.role_id, {
    id: item.role_id, managed: false, editable: true, permissions: { bitfield: 0n },
  }]));
  const cache = new Map(activeIds.map(id => [id, roles.get(id)]));
  const member = { roles: {
    cache,
    add: vi.fn(async id => { cache.set(id, roles.get(id)); }),
    remove: vi.fn(async id => { cache.delete(id); }),
  } };
  const message = {
    guildId: "g1", author: { id: "u1", username: "User" }, reply: vi.fn(),
    guild: {
      id: "g1", features: ["ROLE_ICONS", "ENHANCED_ROLE_COLORS"], fetch: vi.fn(),
      roles: { fetch: vi.fn(async id => roles.get(id) || null) },
      channels: { fetch: vi.fn(), cache: { some: () => false } },
      members: { me: { permissions: { has: () => true } }, fetchMe: vi.fn(), fetch: vi.fn(async () => member) },
    },
  };
  return {
    message, member, roles, receipts,
    // Labels keep the scenarios readable; the observer calls the shared business
    // actions directly rather than recreating a removed text-command surface.
    run: async label => {
      const [action, id] = label.split(" ");
      try {
        const content = await withShopActionLock(message.guildId, message.author.id, () => {
          if (action === "buy") return purchase(message, id);
          if (action === "equip") return selectStyle(message, id);
          if (action === "unequip") return unequipStyle(message, id);
          if (action === "clear") return selectStyle(message);
          if (action === "refund") return refund(message, id);
          throw new Error(`Unknown test action: ${action}`);
        });
        return message.reply({ content });
      } catch (err) {
        if (!(err instanceof store.ShopError)) throw err;
        return message.reply({ content: err.message });
      }
    },
    content: () => message.reply.mock.lastCall[0].content,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  isPrivilegedRole.mockReturnValue(false);
  store.listItems.mockResolvedValue([blue, red, green, external]);
  store.reservePurchase.mockImplementation(async (_guild, _user, id) => [blue, red, green, external].find(item => item.item_id === id));
  store.finishPurchase.mockResolvedValue(undefined);
});

describe("permanent cosmetic style selection", () => {
  it("equips a purchased style even when its listing is paused without charging points", async () => {
    const fixture = setup([owned({ ...blue, enabled: 0 }), owned(red)], ["456"]);
    await fixture.run("equip blue");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456"]);
    expect(fixture.member.roles.add).toHaveBeenCalledWith("123", expect.any(String));
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.listItems).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("Equipped **blue**");
  });

  it.each([0, 0xff0000])("equips an icon role with colour %i alongside an iconless gradient", async color => {
    const fixture = setup([owned(blue), owned(red)]);
    Object.assign(fixture.roles.get("123"), { icon: "team-icon", colors: { primaryColor: color } });
    Object.assign(fixture.roles.get("456"), { colors: { primaryColor: 0x123456, secondaryColor: 0xabcdef } });
    await fixture.run("equip blue");
    await fixture.run("equip red");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("unequips only the selected purchased role without changing ownership, points, or other roles", async () => {
    const receipts = [owned(blue), owned(red)];
    const fixture = setup(receipts, ["123", "456", "888", "999"]);
    fixture.roles.get("456").editable = false;
    await fixture.run("unequip blue");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["456", "888", "999"]);
    expect(fixture.member.roles.remove).toHaveBeenCalledExactlyOnceWith("123", expect.any(String));
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(receipts).toEqual([owned(blue), owned(red)]);
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(store.finishPurchase).not.toHaveBeenCalled();
    expect(store.beginRefund).not.toHaveBeenCalled();
    expect(store.finishRefund).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("Unequipped **blue**");
  });

  it("allows unequipping when icon or gradient display support is no longer available", async () => {
    const fixture = setup([owned({ ...blue, item_id: "lightning" })], ["123"]);
    fixture.message.guild.features = [];
    await fixture.run("unequip lightning");
    expect([...fixture.member.roles.cache.keys()]).toEqual([]);
    expect(fixture.content()).toContain("Unequipped **lightning**");
  });

  it("does not unequip a role that has been repurposed as privileged", async () => {
    const fixture = setup([owned(blue)], ["123"]);
    isPrivilegedRole.mockReturnValue(true);
    await fixture.run("unequip blue");
    expect(fixture.content()).toContain("protected special roles");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["123"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
  });

  it("retries an unsuccessful unequip without removing any other style", async () => {
    const fixture = setup([owned(blue), owned(red)], ["123", "456"]);
    fixture.member.roles.remove.mockRejectedValueOnce(new Error("Discord unavailable"));
    await fixture.run("unequip blue");
    expect(fixture.content()).toContain("Open /inventory and retry the style change");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["123", "456"]);
    await fixture.run("unequip blue");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["456"]);
    expect(fixture.member.roles.remove.mock.calls.map(([id]) => id)).toEqual(["123", "123"]);
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(store.finishPurchase).not.toHaveBeenCalled();
  });

  it("does not treat a missing Unequip selection as Hide all styles", async () => {
    const fixture = setup([owned(blue)], ["123"]);
    await expect(unequipStyle(fixture.message)).rejects.toThrow(/must own this style/);
    expect(fixture.message.guild.fetch).not.toHaveBeenCalled();
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
  });

  it("clears purchased roles while preserving collection receipts, points, and unrelated roles", async () => {
    const receipts = [owned(blue), owned(red)];
    const fixture = setup(receipts, ["123", "456", "888", "999"]);
    await fixture.run("clear");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["888", "999"]);
    expect(receipts).toEqual([owned(blue), owned(red)]);
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(store.beginRefund).not.toHaveBeenCalled();
    expect(store.finishRefund).not.toHaveBeenCalled();
    expect(store.finishPurchase).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("All purchases remain owned");
  });

  it.each(["equip", "unequip"])("rejects %s of an unowned listing before any Discord mutation", async action => {
    const fixture = setup([owned(blue)], ["123"]);
    await fixture.run(`${action} red`);
    expect(fixture.content()).toContain("must own this style");
    expect(fixture.message.guild.fetch).not.toHaveBeenCalled();
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("adds only the selected role and preserves other purchased, external catalogue, and staff roles", async () => {
    const fixture = setup([owned(blue), owned(red)], ["456", "888", "999"]);
    await fixture.run("equip blue");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456", "888", "999"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(fixture.message.guild.roles.fetch.mock.calls.map(([id]) => id)).toEqual(["123"]);
  });

  it("automatically equips a new purchase without removing an older equipped style", async () => {
    const receipts = [owned(blue)];
    const fixture = setup(receipts, ["123", "999"]);
    await fixture.run("buy red");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456", "999"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).toHaveBeenCalledWith("g1", "u1", "red", { roleId: "456" });
    expect(store.reservePurchase.mock.invocationCallOrder[0]).toBeLessThan(fixture.member.roles.add.mock.invocationCallOrder[0]);
    expect(store.finishPurchase).toHaveBeenCalledWith("g1", "u1", "red");
    expect(receipts).toEqual([owned(blue)]);
    expect(store.beginRefund).not.toHaveBeenCalled();
    expect(fixture.content()).toContain("Your other equipped styles stay equipped");
  });

  it.each(["equip blue", "buy green"])("does not touch another uneditable purchased role during %s", async command => {
    const fixture = setup([owned(blue), owned(red)], ["123", "456"]);
    fixture.roles.get("456").editable = false;
    await fixture.run(command);
    expect(fixture.content()).toContain(command === "equip blue" ? "Equipped **blue**" : "Purchased and equipped **green**");
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(command === "equip blue" ? ["123", "456"] : ["123", "456", "789"]);
    expect(fixture.message.guild.roles.fetch.mock.calls.map(([id]) => id)).toEqual([command === "equip blue" ? "123" : "789"]);
  });

  it("preflights every purchased role before hiding all styles", async () => {
    const fixture = setup([owned(blue), owned(red)], ["123", "456"]);
    fixture.roles.get("456").editable = false;
    await fixture.run("clear");
    expect(fixture.content()).toContain("highest role must be above");
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect([...fixture.member.roles.cache.keys()]).toEqual(["123", "456"]);
  });

  it("retries a partially completed purchase using its pending receipt rather than a fresh listing", async () => {
    const fixture = setup([owned(blue), owned(green)], ["123", "789"]);
    store.finishPurchase.mockRejectedValueOnce(new Error("Database unavailable"));
    await fixture.run("buy red");
    expect(fixture.content()).toContain("payment is saved");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456", "789"]);
    store.listPurchases.mockResolvedValue([owned(blue), owned(green), { ...red, state: "pending" }]);
    store.listItems.mockResolvedValue([]);
    await fixture.run("buy red");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456", "789"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.listItems).toHaveBeenCalledOnce();
    expect(store.reservePurchase).toHaveBeenCalledTimes(2);
    expect(store.reservePurchase).toHaveBeenLastCalledWith("g1", "u1", "red", { roleId: "456", pendingOnly: true });
    expect(store.finishPurchase).toHaveBeenCalledTimes(2);
    expect(store.finishPurchase).toHaveBeenLastCalledWith("g1", "u1", "red");
    expect(fixture.content()).toContain("Purchased and equipped **red**");
  });

  it("rejects a stale Buy quote before preflighting a replacement role with the same price", async () => {
    const fixture = setup();
    store.listItems.mockResolvedValue([{ ...blue, role_id: "456" }]);
    await expect(purchase(fixture.message, "blue", { roleId: "123", price: 10, refundPercent: 0 })).rejects.toThrow(/changed/);
    expect(fixture.message.guild.fetch).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("requires the displayed pending receipt for inventory retries, even for a live listing", async () => {
    const fixture = setup();
    await expect(purchase(fixture.message, "blue", { roleId: "123", pendingOnly: true })).rejects.toThrow(/no longer pending/);
    expect(store.listItems).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
    store.listPurchases.mockResolvedValue([{ ...blue, role_id: "456", state: "pending" }]);
    await expect(purchase(fixture.message, "blue", { roleId: "123", pendingOnly: true })).rejects.toThrow(/changed/);
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it.each([["Equip", selectStyle], ["Unequip", unequipStyle]])("rejects an old %s button after its item ID is purchased for another role", async (_label, action) => {
    const fixture = setup([owned({ ...blue, role_id: "456" })]);
    await expect(action(fixture.message, "blue", "123")).rejects.toThrow(/changed/);
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
  });

  it("can retry equipping after Discord fails without changing existing styles", async () => {
    const fixture = setup([owned(blue), owned(red)], ["456"]);
    fixture.member.roles.add.mockRejectedValueOnce(new Error("Discord unavailable"));
    await fixture.run("equip blue");
    expect(fixture.content()).toContain("Open /inventory and retry the style change");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["456"]);
    await fixture.run("equip blue");
    expect([...fixture.member.roles.cache.keys()].sort()).toEqual(["123", "456"]);
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(store.finishPurchase).not.toHaveBeenCalled();
  });

  it.each(["pending", "refunding"])("blocks selection and other purchases while a receipt is %s", async state => {
    const fixture = setup([owned(blue), { ...red, state }], ["123"]);
    for (const command of ["equip blue", "unequip blue", "clear", "buy green"]) {
      await fixture.run(command);
      expect(fixture.content()).toContain("Finish or refund your pending shop action");
    }
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("serializes selection together with purchases and refunds for one member", async () => {
    const fixture = setup([owned(blue)], []);
    let release;
    fixture.member.roles.add.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const equipping = fixture.run("equip blue");
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      await fixture.run("buy red");
      expect(fixture.content()).toContain("still processing");
      await fixture.run("refund blue");
      expect(fixture.content()).toContain("still processing");
      await fixture.run("unequip blue");
      expect(fixture.content()).toContain("still processing");
      expect(store.reservePurchase).not.toHaveBeenCalled();
      expect(store.beginRefund).not.toHaveBeenCalled();
    } finally {
      release?.();
      await equipping;
    }
  });

  it("retains ownership and existing styles when the selected role has been deleted", async () => {
    const fixture = setup([owned(blue), owned(red)], ["456"]);
    fixture.roles.delete("123");
    await fixture.run("equip blue");
    expect(fixture.content()).toContain("cosmetic role with no permissions");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["456"]);
    expect(fixture.member.roles.add).not.toHaveBeenCalled();
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("ignores a deleted previous role when equipping another purchased style", async () => {
    const fixture = setup([owned(blue), owned(red)], ["456"]);
    fixture.roles.delete("456");
    await fixture.run("equip blue");
    expect(fixture.content()).toContain("Equipped **blue**");
    expect(fixture.member.roles.add).toHaveBeenCalledWith("123", expect.any(String));
    expect(fixture.member.roles.remove).not.toHaveBeenCalled();
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });

  it("refunds one equipped role while retaining the member's other equipped roles", async () => {
    const fixture = setup([owned(blue), owned(red)], ["123", "456", "999"]);
    store.beginRefund.mockResolvedValue({ ...blue, refund_percent: 100 });
    store.finishRefund.mockResolvedValue({ amount: 10, currency: "points" });
    await fixture.run("refund blue");
    expect([...fixture.member.roles.cache.keys()]).toEqual(["456", "999"]);
    expect(fixture.member.roles.remove).toHaveBeenCalledExactlyOnceWith("123", expect.any(String));
    expect(store.finishRefund).toHaveBeenCalledExactlyOnceWith("g1", "u1", "blue");
    expect(fixture.content()).toContain("Refunded **blue** for **10 points**");
  });
});
