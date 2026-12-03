import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn(() => false), isPrivilegedRole: vi.fn(() => false) }));
vi.mock("../../tools/shop_store.js", async importOriginal => {
  const original = await importOriginal();
  return { ...original, listItems: vi.fn(), listPurchases: vi.fn(), balances: vi.fn(), saveItem: vi.fn(),
    setItemEnabled: vi.fn(), reservePurchase: vi.fn(), finishPurchase: vi.fn(), beginRefund: vi.fn(), finishRefund: vi.fn() };
});
import { registerShop, parseListing, validateCosmeticRole } from "../../tools/shop.js";
import * as store from "../../tools/shop_store.js";
import { isAdminOrPrivileged, isPrivilegedRole } from "../../auth.js";
import { SHOP_PROTECTED_ROLES_BY_GUILD } from "../../configs/cosmetic_shop.js";

function setup() {
  const handlers = {};
  registerShop({ expose: def => { handlers[def.name] = def.handler; } });
  const role = { id: "123", managed: false, editable: true, permissions: { bitfield: 0n } };
  const member = { roles: { cache: new Map(), add: vi.fn(), remove: vi.fn() } };
  const message = {
    guildId: "g1", author: { id: "u1", username: "User" }, reply: vi.fn(),
    guild: { id: "g1", fetch: vi.fn(), features: ["ROLE_ICONS", "ENHANCED_ROLE_COLORS"], roles: { fetch: vi.fn(async () => role) },
      channels: { fetch: vi.fn(), cache: { some: () => false } },
      members: { me: { permissions: { has: () => true } }, fetchMe: vi.fn(), fetch: vi.fn(async () => member) } },
  };
  return { handlers, message, role, member, run: rest => handlers.shop({ message, rest, cmd: "?shop" }) };
}
const item = { item_id: "blue", role_id: "123", enabled: 1, price: 10, currency: "points", refund_percent: 50, name: "Blue badge" };

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  isPrivilegedRole.mockReturnValue(false);
  store.listItems.mockResolvedValue([item]);
  store.listPurchases.mockResolvedValue([]);
  store.reservePurchase.mockResolvedValue(item);
  store.balances.mockResolvedValue({ points: 15 });
});

describe("shop configuration and permissions", () => {
  it("parses a staff listing and rejects unsafe prices and refund rates", () => {
    expect(parseListing("blue <@&123> 10 75 Blue badge")).toEqual({ id: "blue", roleId: "123", price: 10, refundPercent: 75, name: "Blue badge" });
    expect(parseListing("blue <@&123> 10 trivia 75 Blue badge")).toEqual({ id: "blue", roleId: "123", price: 10, legacyCurrency: "trivia", refundPercent: 75, name: "Blue badge" });
    for (const raw of ["blue 123 0 100 Blue", "blue 123 5 101 Blue", "blue 123 999999999999999999 10 Blue", "blue 123 5 unknown 50 Blue"]) expect(() => parseListing(raw)).toThrow();
  });
  it("rejects privileged, managed, everyone, inaccessible, and channel-granting roles", () => {
    const { role, message } = setup();
    expect(() => validateCosmeticRole(role, message.guild)).not.toThrow();
    for (const changed of [{ permissions: { bitfield: 8n } }, { managed: true }, { tags: { premiumSubscriberRole: true } }, { tags: { subscriptionListingId: "456" } }, { id: "g1" }, { editable: false }]) {
      expect(() => validateCosmeticRole({ ...role, ...changed }, message.guild)).toThrow();
    }
    message.guild.channels.cache.some = () => true;
    expect(() => validateCosmeticRole(role, message.guild)).toThrow();
  });
  it("rejects permissionless bot-privileged and configured special roles", () => {
    const { role, message } = setup();
    isPrivilegedRole.mockReturnValueOnce(true);
    expect(() => validateCosmeticRole(role, message.guild)).toThrow("protected");
    SHOP_PROTECTED_ROLES_BY_GUILD.g1 = [role.id];
    try {
      expect(() => validateCosmeticRole(role, message.guild)).toThrow("protected");
    } finally {
      delete SHOP_PROTECTED_ROLES_BY_GUILD.g1;
    }
  });
  it("gates staff writes and applies listing edits immediately", async () => {
    const { handlers, message } = setup();
    const ctx = { message, rest: "set blue 123 10 100 Blue", cmd: "!shopadmin" };
    await handlers.shopadmin(ctx);
    expect(store.saveItem).not.toHaveBeenCalled();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin(ctx);
    expect(store.saveItem).toHaveBeenCalledWith("g1", "u1", expect.objectContaining({ id: "blue" }));
  });
  it("renders fresh prices and avoids role pings", async () => {
    const { message, run } = setup();
    await run("");
    expect(message.reply.mock.lastCall[0]).toEqual(expect.objectContaining({ content: expect.stringContaining("10 points"), allowedMentions: { parse: [], repliedUser: false } }));
    store.listItems.mockResolvedValue([{ ...item, price: 20 }]);
    await run("");
    expect(message.reply.mock.lastCall[0].content).toContain("20 points");
  });
  it("shows one shared wallet balance", async () => {
    const { message, run } = setup();
    await run("balance");
    expect(store.balances).toHaveBeenCalledWith("g1", "u1");
    expect(message.reply.mock.lastCall[0].content).toContain("Balance: 15 points");
  });
  it("accepts old listing syntax while explaining that the currency is ignored", async () => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest: "set blue 123 10 loot 100 Blue", cmd: "!shopadmin" });
    expect(store.saveItem).toHaveBeenCalledWith("g1", "u1", expect.objectContaining({ price: 10, legacyCurrency: "loot" }));
    expect(message.reply.mock.lastCall[0].content).toContain("legacy currency argument was ignored");
  });
  it("binds approved permanent presets with no currency selection", async () => {
    const { handlers, message, role } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    role.unicodeEmoji = "⚡";
    const runAdmin = rest => handlers.shopadmin({ message, rest, cmd: "?shopadmin" });
    await runAdmin("preset lightning <@&123>");
    expect(store.saveItem).toHaveBeenLastCalledWith("g1", "u1", { id: "lightning", roleId: "123", price: 10, refundPercent: 0, name: "Lightning icon" });
    role.colors = { primaryColor: 0xff0000, secondaryColor: 0x9900ff };
    await runAdmin("preset sunset 123");
    expect(store.saveItem).toHaveBeenLastCalledWith("g1", "u1", expect.objectContaining({ id: "sunset", price: 50, refundPercent: 0 }));
  });
  it.each([
    ["preset lightning 123", [], { unicodeEmoji: "⚡" }, "does not currently support role icons"],
    ["preset sunset 123", ["ROLE_ICONS"], { colors: { primaryColor: 1, secondaryColor: 2 } }, "does not currently support gradient"],
    ["preset crown 123", ["ROLE_ICONS"], {}, "Configure this preset"],
    ["preset aurora 123", ["ENHANCED_ROLE_COLORS"], { colors: { primaryColor: 1, secondaryColor: null } }, "Configure this preset"],
    ["set lightning 123 10 0 Lightning icon", ["ROLE_ICONS"], {}, "Configure this preset"],
  ])("does not list a preset with unavailable or unconfigured visuals: %s", async (rest, features, appearance, error) => {
    const { handlers, message, role } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    message.guild.features = features;
    Object.assign(role, appearance);
    await handlers.shopadmin({ message, rest, cmd: "!shopadmin" });
    expect(store.saveItem).not.toHaveBeenCalled();
    expect(message.reply.mock.lastCall[0].content).toContain(error);
  });
  it("shows the preset catalogue without creating live listings", async () => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest: "presets 2", cmd: "!shopadmin" });
    expect(message.reply.mock.lastCall[0].content).toContain("crown");
    expect(message.reply.mock.lastCall[0].content).toContain("25 points");
    expect(message.reply.mock.lastCall[0].content).toContain("royal-purple");
    expect(message.reply.mock.lastCall[0].content).toContain("50 points");
    expect(store.saveItem).not.toHaveBeenCalled();
  });
  it("checks live role safety and reports feature and appearance availability", async () => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest: "check blue", cmd: "!shopadmin" });
    const content = message.reply.mock.lastCall[0].content;
    expect(content).toContain("role safety and bot hierarchy checks passed");
    expect(content).toContain("Role icon: **none**");
    expect(content).toContain("Server gradients: **supported**");
    expect(message.guild.fetch).toHaveBeenCalledOnce();
    expect(store.saveItem).not.toHaveBeenCalled();
  });
  it.each(["buy", "equip", "check"])("blocks %s when a preset's artwork is removed after setup", async command => {
    const { handlers, message, run, member } = setup();
    const preset = { ...item, item_id: "lightning" };
    store.listItems.mockResolvedValue([preset]);
    if (command === "equip") store.listPurchases.mockResolvedValue([{ ...preset, state: "owned" }]);
    if (command === "check") {
      isAdminOrPrivileged.mockReturnValue(true);
      await handlers.shopadmin({ message, rest: "check lightning", cmd: "!shopadmin" });
    } else {
      await run(`${command} lightning`);
    }
    expect(message.reply.mock.lastCall[0].content).toContain("Configure this preset");
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
  });
  it.each(["preset", "preset lightning 123 loot", "preset lightning 123 loot extra", "check blue extra", "check", "preset unknown 123", "preset lightning 123 invalid"])("rejects malformed admin commands: %s", async rest => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest, cmd: "!shopadmin" });
    expect(store.saveItem).not.toHaveBeenCalled();
    expect(message.reply).toHaveBeenCalledOnce();
  });
});

describe("shop role delivery and recovery", () => {
  it("shows which permanent purchases are equipped", async () => {
    const { run, message, member } = setup();
    member.roles.cache.set("123", {});
    store.listPurchases.mockResolvedValue([
      { ...item, state: "owned" },
      { ...item, item_id: "red", role_id: "456", state: "owned" },
    ]);
    await run("owned");
    expect(message.reply.mock.lastCall[0].content).toContain("owned; equipped");
    expect(message.reply.mock.lastCall[0].content).toContain("owned; unequipped");
  });
  it("rejects an unsupported gradient before taking payment", async () => {
    const { run, message, role } = setup();
    role.colors = { primaryColor: 1, secondaryColor: 2 };
    message.guild.features = [];
    await run("buy blue");
    expect(store.reservePurchase).not.toHaveBeenCalled();
    expect(message.reply.mock.lastCall[0].content).toContain("does not currently support gradient");
  });
  it("reserves points before delivery and records a completed purchase", async () => {
    const { run, member } = setup();
    await run("buy blue");
    expect(store.reservePurchase).toHaveBeenCalledWith("g1", "u1", "blue");
    expect(member.roles.add).toHaveBeenCalledWith("123", expect.any(String));
    expect(store.finishPurchase).toHaveBeenCalledWith("g1", "u1", "blue");
  });
  it("does not sell externally assigned roles", async () => {
    const { run, member } = setup();
    member.roles.cache.set("123", {});
    await run("buy blue");
    expect(store.reservePurchase).not.toHaveBeenCalled();
  });
  it("keeps a durable pending payment on API failure and permits retry", async () => {
    const { run, member, message } = setup();
    member.roles.add.mockRejectedValueOnce(new Error("Discord unavailable"));
    await run("buy blue");
    expect(store.finishPurchase).not.toHaveBeenCalled();
    expect(message.reply.mock.lastCall[0].content).toContain("payment is saved");
    store.listPurchases.mockResolvedValue([{ ...item, state: "pending" }]);
    member.roles.cache.set("123", {});
    await run("buy blue");
    expect(store.finishPurchase).toHaveBeenCalledOnce();
  });
  it("does not credit points until Discord role removal succeeds", async () => {
    const { run, member } = setup();
    store.beginRefund.mockResolvedValue(item);
    member.roles.remove.mockRejectedValueOnce(new Error("Discord unavailable"));
    await run("refund blue");
    expect(store.finishRefund).not.toHaveBeenCalled();
    store.finishRefund.mockResolvedValue({ amount: 5, currency: "loot" });
    await run("refund blue");
    expect(store.finishRefund).toHaveBeenCalledWith("g1", "u1", "blue");
  });
  it("refunds receipts for deleted roles", async () => {
    const { run, message } = setup();
    store.beginRefund.mockResolvedValue(item);
    store.finishRefund.mockResolvedValue({ amount: 5, currency: "loot" });
    message.guild.roles.fetch.mockResolvedValue(null);
    await run("refund blue");
    expect(store.finishRefund).toHaveBeenCalledOnce();
  });
  it("does not remove a refunded role that staff have repurposed as privileged", async () => {
    const { run, member } = setup();
    store.beginRefund.mockResolvedValue(item);
    isPrivilegedRole.mockReturnValue(true);
    await run("refund blue");
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(store.finishRefund).not.toHaveBeenCalled();
  });
  it("serializes simultaneous buy/refund requests for one member", async () => {
    const { run, member, message } = setup();
    let finish;
    member.roles.add.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const buying = run("buy blue");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await run("refund blue");
    expect(store.beginRefund).not.toHaveBeenCalled();
    expect(message.reply.mock.lastCall[0].content).toContain("still processing");
    finish();
    await buying;
  });
});
