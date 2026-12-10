import { beforeEach, describe, expect, it, vi } from "vitest";
import { MessageFlags } from "discord.js";
vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn(() => false), isPrivilegedRole: vi.fn(() => false) }));
vi.mock("../../tools/shop_store.js", async importOriginal => {
  const original = await importOriginal();
  return { ...original, listItems: vi.fn(), listPurchases: vi.fn(), balances: vi.fn(), saveItem: vi.fn(),
    setItemEnabled: vi.fn(), setItemCategory: vi.fn(), deleteItem: vi.fn(), redeemInventoryItem: vi.fn(), reservePurchase: vi.fn(), finishPurchase: vi.fn(), beginRefund: vi.fn(), finishRefund: vi.fn() };
});
import { registerShop, parseListing, validateCosmeticRole } from "../../tools/shop.js";
import * as store from "../../tools/shop_store.js";
import { isAdminOrPrivileged, isPrivilegedRole } from "../../auth.js";
import { SHOP_PROTECTED_ROLES_BY_GUILD } from "../../configs/cosmetic_shop.js";
import { purchase, refund, selectStyle, withShopActionLock } from "../../tools/shop_actions.js";

function setup() {
  const handlers = {};
  const slash = {};
  registerShop({ expose: def => { handlers[def.name] = def.handler; }, slash: (def, handler) => { slash[def.name] = handler; }, component: vi.fn() });
  const role = { id: "123", managed: false, editable: true, permissions: { bitfield: 0n } };
  const member = { roles: { cache: new Map(), add: vi.fn(), remove: vi.fn() } };
  const message = {
    id: "message1", guildId: "g1", author: { id: "u1", username: "User" }, reply: vi.fn(),
    guild: { id: "g1", fetch: vi.fn(), features: ["ROLE_ICONS", "ENHANCED_ROLE_COLORS"], roles: { fetch: vi.fn(async () => role) },
      channels: { fetch: vi.fn(), cache: { some: () => false } },
      members: { me: { permissions: { has: () => true } }, fetchMe: vi.fn(), fetch: vi.fn(async () => member) } },
  };
  const run = async rest => {
    const [action, id] = rest.split(/\s+/);
    try {
      const content = await withShopActionLock(message.guildId, message.author.id, () => {
        if (action === "buy") return purchase(message, id);
        if (action === "refund") return refund(message, id);
        return selectStyle(message, action === "clear" ? undefined : id);
      });
      await message.reply({ content });
    } catch (err) {
      if (!(err instanceof store.ShopError)) throw err;
      await message.reply({ content: err.message });
    }
  };
  const runSlashAdmin = async (sub, options = {}) => {
    const interaction = {
      id: "interaction1", guildId: message.guildId, guild: message.guild, user: message.author,
      options: { getSubcommand: () => sub, getInteger: key => options[key], getString: key => options[key], getRole: key => options[key], getUser: key => options[key] },
      deferReply: vi.fn(async () => { interaction.deferred = true; }), editReply: vi.fn(), reply: vi.fn(),
    };
    await slash.shopadmin({ interaction });
    return interaction;
  };
  return { handlers, message, role, member, run, runSlashAdmin };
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
  it.each([
    { label: "41 emoji", name: "😀".repeat(41) },
    { label: "80 emoji", name: "😀".repeat(80) },
    { label: "80 ASCII characters", name: "a".repeat(80) },
    { label: "79 ASCII characters and an emoji", name: `${"a".repeat(79)}😀` },
    { label: "an ordinary display name", name: "Blue badge" },
    { label: "accented Pokémon and an emoji", name: "Flabébé 🌸" },
    { label: "a decomposed accent", name: "Cafe\u0301 🌸" },
  ])("preserves a listing name containing $label within the 80-character limit", ({ name }) => {
    expect(parseListing(`blue <@&123> 10 75 ${name}`)).toEqual({
      id: "blue", roleId: "123", price: 10, refundPercent: 75, name,
    });
  });
  it.each([
    { label: "81 emoji", name: "😀".repeat(81) },
    { label: "81 ASCII characters", name: "a".repeat(81) },
    { label: "80 ASCII characters and an emoji", name: `${"a".repeat(80)}😀` },
  ])("rejects a listing name containing $label beyond the 80-character limit", ({ name }) => {
    expect(() => parseListing(`blue 123 10 75 ${name}`)).toThrow("name up to 80 characters");
  });
  it("bounds a full staff listing page while preserving stored Unicode names", async () => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    const name = "😀".repeat(80);
    const rows = Array.from({ length: 8 }, (_, index) => ({
      ...item, item_id: `${"a".repeat(31)}${index}`, name, price: 1_000_000, refund_percent: 100,
    }));
    store.listItems.mockResolvedValue(rows);

    await handlers.shopadmin({ message, rest: "list", cmd: "!shopadmin" });

    const panel = message.reply.mock.lastCall[0];
    const content = panel.components[0].components.map(component => component.content || "").join("\n");
    expect(panel.flags).toBe(MessageFlags.IsComponentsV2);
    expect(content.length).toBeLessThanOrEqual(4000);
    expect(content.isWellFormed()).toBe(true);
    for (const row of rows) {
      expect(content).toContain(`\`${row.item_id}\``);
      expect(row.name).toBe(name);
    }
    expect(content).toContain(name);
    for (const write of [store.saveItem, store.setItemEnabled, store.reservePurchase,
      store.finishPurchase, store.beginRefund, store.finishRefund]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
  it("delivers the same boxed admin list through bang and slash", async () => {
    const { handlers, message, runSlashAdmin } = setup();
    isAdminOrPrivileged.mockReturnValue(true);

    await handlers.shopadmin({ message, rest: "list", cmd: "!shopadmin" });

    const panel = message.reply.mock.lastCall[0];
    expect(panel.flags).toBe(MessageFlags.IsComponentsV2);
    const interaction = await runSlashAdmin("list");
    expect(interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith(panel);
  });
  it("saves named slash fields with the same role safety and input checks as bang", async () => {
    const { role, runSlashAdmin } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    const fields = { item_id: "blue", role, price: 25, refund_percent: 100, name: "Blue Badge" };
    await runSlashAdmin("set", { ...fields, item_id: "blue 123 1" });
    expect(store.saveItem).not.toHaveBeenCalled();
    role.managed = true;
    await runSlashAdmin("set", fields);
    expect(store.saveItem).not.toHaveBeenCalled();
    role.managed = false;
    await runSlashAdmin("set", fields);
    expect(store.saveItem).toHaveBeenCalledExactlyOnceWith("g1", "u1", {
      id: "blue", roleId: "123", price: 25, refundPercent: 100, name: "Blue Badge",
    });
  });
  it("deletes the exact guild listing through both staff commands", async () => {
    const { handlers, message, runSlashAdmin } = setup();
    await runSlashAdmin("delete", { item_id: "blue" });
    await handlers.shopadmin({ message, rest: "delete blue", cmd: "!shopadmin" });
    expect(store.deleteItem).not.toHaveBeenCalled();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest: "delete blue extra", cmd: "!shopadmin" });
    expect(store.deleteItem).not.toHaveBeenCalled();
    await handlers.shopadmin({ message, rest: "delete blue", cmd: "!shopadmin" });
    expect(store.deleteItem).toHaveBeenCalledExactlyOnceWith("g1", "blue");
    await runSlashAdmin("delete", { item_id: "red" });
    expect(store.deleteItem).toHaveBeenLastCalledWith("g1", "red");
    expect(store.setItemEnabled).not.toHaveBeenCalled();
    expect(message.guild.roles.fetch).not.toHaveBeenCalled();
  });
  it("creates role-free items through both staff commands and checks their terms without a Discord role lookup", async () => {
    const { handlers, message, runSlashAdmin } = setup();
    const fields = { item_id: "raffle", price: 50, refund_percent: 90, name: "Winter Raffle Ticket" };
    await runSlashAdmin("item", fields);
    expect(store.saveItem).not.toHaveBeenCalled();
    isAdminOrPrivileged.mockReturnValue(true);
    await runSlashAdmin("item", { ...fields, price: -1 });
    await handlers.shopadmin({ message, rest: "item raffle 10 -5 Name", cmd: "!shopadmin" });
    expect(store.saveItem).not.toHaveBeenCalled();
    await runSlashAdmin("item", fields);
    const expected = { id: "raffle", roleId: null, price: 50, refundPercent: 90, name: fields.name };
    expect(store.saveItem).toHaveBeenCalledExactlyOnceWith("g1", "u1", expected);
    await handlers.shopadmin({ message, rest: "item raffle 50 90 Winter Raffle Ticket", cmd: "!shopadmin" });
    expect(store.saveItem).toHaveBeenCalledTimes(2);
    expect(store.saveItem).toHaveBeenLastCalledWith("g1", "u1", expected);
    store.listItems.mockResolvedValue([{ item_id: "raffle", role_id: null, enabled: 1, price: 50, refund_percent: 90 }]);
    const check = await runSlashAdmin("check", { item_id: "raffle" });
    expect(check.editReply.mock.lastCall[0].content).toContain("Inventory item");
    expect(check.editReply.mock.lastCall[0].content).toContain("90%");
    expect(message.guild.fetch).not.toHaveBeenCalled();
    expect(message.guild.roles.fetch).not.toHaveBeenCalled();
  });
  it("redeems only valid staff requests with the recipient, actor and original Discord request ID", async () => {
    const { handlers, message, runSlashAdmin } = setup();
    const fields = { item_id: "raffle", user: { id: "500" }, quantity: 2 };
    await runSlashAdmin("redeem", fields);
    await handlers.shopadmin({ message, rest: "redeem raffle <@500> 2", cmd: "!shopadmin" });
    expect(store.redeemInventoryItem).not.toHaveBeenCalled();
    isAdminOrPrivileged.mockReturnValue(true);
    for (const rest of ["redeem raffle <@&500> 2", "redeem raffle 500 0", "redeem raffle 500 1.5", "redeem raffle 500 4294967296"]) {
      await handlers.shopadmin({ message, rest, cmd: "!shopadmin" });
    }
    expect(store.redeemInventoryItem).not.toHaveBeenCalled();
    store.redeemInventoryItem.mockResolvedValue({ quantity: 2 });
    const slash = await runSlashAdmin("redeem", fields);
    expect(store.redeemInventoryItem).toHaveBeenCalledExactlyOnceWith("g1", "500", "raffle", 2, "u1", "interaction1");
    expect(slash.editReply.mock.lastCall[0].content).toContain("Redeemed **2**");
    await handlers.shopadmin({ message, rest: "redeem raffle <@!500> 2", cmd: "?shopadmin" });
    expect(store.redeemInventoryItem).toHaveBeenLastCalledWith("g1", "500", "raffle", 2, "u1", "message1");
    expect(message.reply.mock.lastCall[0].allowedMentions.parse).toEqual([]);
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
  it("restricts category edits to staff before any store access", async () => {
    const { handlers, message } = setup();
    await handlers.shopadmin({ message, rest: "category swift basic", cmd: "!shopadmin" });
    expect(message.reply.mock.lastCall[0].content).toContain("permission");
    expect(store.setItemCategory).not.toHaveBeenCalled();
    expect(store.listItems).not.toHaveBeenCalled();
    expect(store.saveItem).not.toHaveBeenCalled();
  });
  it.each([
    ["basic", "Basic icons"], ["premium", "Premium icons"],
    ["gradient", "Name colours"], ["other", "Other items"],
  ])("assigns the %s category without rewriting a listing or changing its role", async (category, label) => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    await handlers.shopadmin({ message, rest: `category swift ${category}`, cmd: "!shopadmin" });
    expect(store.setItemCategory).toHaveBeenCalledExactlyOnceWith("g1", "swift", category, "u1");
    expect(message.reply.mock.lastCall[0].content).toContain(label);
    expect(store.saveItem).not.toHaveBeenCalled();
    expect(store.setItemEnabled).not.toHaveBeenCalled();
    expect(message.guild.roles.fetch).not.toHaveBeenCalled();
  });
  it.each(["category swift", "category Swift basic", "category swift all", "category swift unknown", "category swift basic extra"])(
    "rejects invalid category syntax before a write: %s", async rest => {
      const { handlers, message } = setup();
      isAdminOrPrivileged.mockReturnValue(true);
      await handlers.shopadmin({ message, rest, cmd: "!shopadmin" });
      expect(message.reply.mock.lastCall[0].content).toContain("category <id> <basic|premium|gradient|other>");
      expect(store.setItemCategory).not.toHaveBeenCalled();
    },
  );
  it("reports a missing item and documents category syntax", async () => {
    const { handlers, message } = setup();
    isAdminOrPrivileged.mockReturnValue(true);
    store.setItemCategory.mockRejectedValueOnce(new store.ShopError("Item not found."));
    await handlers.shopadmin({ message, rest: "category missing basic", cmd: "!shopadmin" });
    expect(message.reply.mock.lastCall[0].content).toBe("Item not found.");
    await handlers.shopadmin({ message, rest: "help", cmd: "!shopadmin" });
    expect(message.reply.mock.lastCall[0].content).toContain("category <id> <basic|premium|gradient|other>");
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
    expect(store.reservePurchase).toHaveBeenCalledWith("g1", "u1", "blue", { roleId: "123" });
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
