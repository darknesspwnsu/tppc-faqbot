import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComponentType, MessageFlags, escapeMarkdown } from "discord.js";

vi.mock("../../auth.js", () => ({ isAdminOrPrivileged: vi.fn(() => false), isPrivilegedRole: vi.fn(() => false) }));
vi.mock("../../shared/logger.js", () => ({ logger: { error: vi.fn(), serializeError: err => ({ message: err.message }) } }));
vi.mock("../../tools/shop_store.js", async importOriginal => ({
  ...await importOriginal(), listItems: vi.fn(), listPurchases: vi.fn(), listInventoryItems: vi.fn(),
  buyInventoryItem: vi.fn(), refundInventoryItem: vi.fn(), balances: vi.fn(),
}));
vi.mock("../../tools/shop_actions.js", () => ({
  purchase: vi.fn(), refund: vi.fn(), selectStyle: vi.fn(), unequipStyle: vi.fn(), withShopActionLock: vi.fn(),
}));

import { registerShopInteractions } from "../../tools/shop_interactions.js";
import { isAdminOrPrivileged } from "../../auth.js";
import * as store from "../../tools/shop_store.js";
import * as actions from "../../tools/shop_actions.js";
import { COMMAND_CHANNEL_POLICY_BY_GUILD, SLASH_EXPOSURE_BY_GUILD } from "../../configs/command_exposure.js";

const GUILD = "shop_interaction_test";
const CHANNEL = "channel1";
const OWNER = "101";
const OTHER = "202";
const originalAllowedChannels = process.env.ALLOWED_CHANNEL_IDS;
const item = (id, changes = {}) => ({ item_id: id, role_id: "123", name: `${id} style`, price: 10, refund_percent: 50, enabled: 1, ...changes });
const blue = item("blue");
const red = item("red", { role_id: "456", price: 25 });
const ticket = item("raffle-ticket", { role_id: null, name: "Raffle Ticket" });
const ticketHolding = { ...ticket, state: "owned", lot_id: "318", quantity: 3, refundable_quantity: 2 };
const owned = (listing, changes = {}) => ({ ...listing, state: "owned", ...changes });
const avatarUrl = "https://cdn.discordapp.com/avatars/123/avatar.png";

function flatten(payload) {
  const result = [];
  function visit(component) {
    result.push(component);
    for (const child of component.components || []) visit(child);
    if (component.accessory) visit(component.accessory);
  }
  for (const component of payload?.components || []) visit(component);
  return result;
}

const textOf = payload => flatten(payload).filter(row => row.type === ComponentType.TextDisplay).map(row => row.content).join("\n");
const outputOf = interaction => interaction.editReply.mock.lastCall?.[0] || interaction.followUp.mock.lastCall?.[0] || interaction.reply.mock.lastCall?.[0];

function controlId(panel, action, value) {
  const suffix = `:${action}${value === undefined ? "" : `:${value}`}`;
  const component = flatten(panel.payload).find(row => row.custom_id?.endsWith(suffix));
  if (!component) throw new Error(`Missing ${suffix} control`);
  return component.custom_id;
}

function replaceControl(panel, action, value) {
  const token = flatten(panel.payload).find(row => row.custom_id)?.custom_id.split(":")[1];
  return `coshop:${token}:${action}${value === undefined ? "" : `:${value}`}`;
}

function setup({ equipped = [] } = {}) {
  const slash = {};
  let component;
  let sequence = 0;
  const guild = { members: { fetch: vi.fn(async () => ({ roles: { cache: new Map(equipped.map(id => [id, {}])) } })) } };
  registerShopInteractions({
    slash: (definition, handler, options) => { slash[definition.name] = { definition, handler, options }; },
    component: (prefix, handler) => { expect(prefix).toBe("coshop:"); component = handler; },
  });

  function interaction(changes = {}) {
    const replyId = changes.replyId || `response-${++sequence}`;
    const value = {
      guildId: GUILD, channelId: CHANNEL, guild,
      user: { id: OWNER, username: "Owner", displayAvatarURL: () => avatarUrl },
      member: { displayName: "Owner" }, client: { user: { displayAvatarURL: () => avatarUrl } },
      deferred: false, replied: false, replyId, ...changes,
    };
    value.reply = vi.fn(async () => { value.replied = true; return { id: replyId }; });
    value.deferReply = vi.fn(async () => { value.deferred = true; });
    value.deferUpdate = vi.fn(async () => { value.deferred = true; });
    value.editReply = vi.fn(async () => { value.replied = true; return { id: replyId }; });
    value.followUp = vi.fn(async () => ({ id: replyId }));
    return value;
  }

  const panelOf = value => ({ interaction: value, payload: outputOf(value), messageId: value.replyId });
  async function open(name, changes) {
    const value = interaction(changes);
    await slash[name].handler({ interaction: value });
    return panelOf(value);
  }
  function clickInteraction(panel, action, { value, values, ...changes } = {}) {
    const isOtherMember = (changes.user?.id || OWNER) !== panel.interaction.user.id;
    const isReply = isOtherMember || ["buy", "retry", "inventory", "balance", "shop", "refund"].includes(action);
    return interaction({
      customId: controlId(panel, action, value), message: { id: panel.messageId }, values,
      ...(isReply ? {} : { replyId: panel.messageId }), ...changes,
    });
  }
  async function dispatch(value) { await component({ interaction: value }); return panelOf(value); }
  async function click(panel, action, options) { return dispatch(clickInteraction(panel, action, options)); }
  return { slash, guild, interaction, open, click, clickInteraction, dispatch, panelOf };
}

beforeEach(() => {
  vi.clearAllMocks();
  isAdminOrPrivileged.mockReturnValue(false);
  delete process.env.ALLOWED_CHANNEL_IDS;
  store.listItems.mockResolvedValue([blue, red]);
  store.listPurchases.mockResolvedValue([]);
  store.listInventoryItems.mockResolvedValue([]);
  store.buyInventoryItem.mockResolvedValue({ amount: 10, currency: "points" });
  store.refundInventoryItem.mockResolvedValue({ amount: 5, currency: "points" });
  store.balances.mockResolvedValue({ points: 60 });
  actions.purchase.mockResolvedValue("Purchased and equipped blue.");
  actions.selectStyle.mockResolvedValue("Equipped blue.");
  actions.unequipStyle.mockResolvedValue("Unequipped blue.");
  actions.refund.mockResolvedValue("Refunded your purchase.");
  actions.withShopActionLock.mockImplementation(async (_guild, _user, run) => run());
});

afterEach(() => {
  delete SLASH_EXPOSURE_BY_GUILD[GUILD];
  delete COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD];
  if (originalAllowedChannels === undefined) delete process.env.ALLOWED_CHANNEL_IDS;
  else process.env.ALLOWED_CHANNEL_IDS = originalAllowedChannels;
  vi.restoreAllMocks();
});

describe("shop slash panels", () => {
  it("buys a copy for the member clicking Buy and privately shows their quantity without role access", async () => {
    store.listItems.mockResolvedValue([ticket]);
    const fixture = setup();
    const shop = await fixture.open("shop");
    store.listInventoryItems.mockResolvedValue([ticketHolding]);
    const bought = await fixture.click(shop, "buy", { value: ticket.item_id, id: "7891", user: { id: OTHER } });
    expect(store.buyInventoryItem).toHaveBeenCalledExactlyOnceWith(GUILD, OTHER, ticket.item_id, {
      roleId: null, name: "Raffle Ticket", price: 10, refundPercent: 50,
    }, "7891");
    expect(bought.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(textOf(bought.payload)).toContain("Purchased one copy of Raffle Ticket for 10 points.");
    expect(textOf(bought.payload)).toContain("Quantity: **3**");
    expect(fixture.guild.members.fetch).not.toHaveBeenCalled();
    expect(actions.purchase).not.toHaveBeenCalled();
    for (const action of ["equip", "unequip", "retry"]) {
      const forged = fixture.interaction({ user: { id: OTHER }, customId: replaceControl(bought, action, ticket.item_id), message: { id: bought.messageId } });
      await fixture.dispatch(forged);
    }
    expect(actions.selectStyle).not.toHaveBeenCalled();
    expect(actions.unequipStyle).not.toHaveBeenCalled();
    expect(actions.purchase).not.toHaveBeenCalled();
    expect(store.buyInventoryItem).toHaveBeenCalledTimes(1);
  });

  it("confirms the saved terms of one copy, rechecks changed lots, and consumes each approval once", async () => {
    store.listInventoryItems.mockResolvedValue([ticketHolding]);
    const fixture = setup();
    const picker = await fixture.open("refund");
    expect(picker.interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    store.listInventoryItems.mockResolvedValue([{ ...ticketHolding, lot_id: "322" }]);
    const stale = await fixture.click(picker, "refund_select", { values: [ticket.item_id] });
    expect(flatten(stale.payload).some(row => row.custom_id?.includes(":refund_confirm:"))).toBe(false);
    const confirm = await fixture.click(stale, "refund_select", { values: [ticket.item_id] });
    expect(textOf(confirm.payload)).toContain("Refund one copy?");
    await fixture.click(confirm, "refund_confirm", { value: ticket.item_id, id: "7892" });
    await fixture.click(confirm, "refund_confirm", { value: ticket.item_id, id: "7893" });
    expect(store.refundInventoryItem).toHaveBeenCalledExactlyOnceWith(GUILD, OWNER, ticket.item_id, { lotId: "322", amount: 5 }, "7892");
    expect(fixture.guild.members.fetch).not.toHaveBeenCalled();
    expect(actions.refund).not.toHaveBeenCalled();
  });

  it("exposes public /shop and refreshes categories and five-row pages from live listings", async () => {
    const items = [blue, item("crown"), item("green"), item("orange"), item("pink"), red, item("sunset")];
    store.listItems.mockResolvedValue(items);
    const fixture = setup();
    const shop = await fixture.open("shop");
    expect(fixture.slash.shop.definition).toMatchObject({ name: "shop", dm_permission: false });
    expect(shop.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(shop.payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(flatten(shop.payload).filter(row => row.custom_id?.includes(":buy:"))).toHaveLength(5);
    expect(textOf(shop.payload)).not.toContain("Wallet balance");
    store.listItems.mockResolvedValue(items.map(row => row.item_id === "pink" ? { ...row, price: 99, name: "Updated pink" } : row));
    const second = await fixture.click(shop, "shop_page", { value: "1" });
    expect(second.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(textOf(second.payload)).toContain("Page 2 of 2");
    expect(textOf(second.payload)).toContain("Updated pink");
    expect(textOf(second.payload)).toContain("99 points");
    const premium = await fixture.click(second, "shop_category", { values: ["premium"] });
    expect(textOf(premium.payload)).toContain("Premium icons");
    expect(flatten(premium.payload).filter(row => row.custom_id?.includes(":buy:"))).toHaveLength(1);
    expect(textOf(premium.payload)).toContain("Page 1 of 1");
  });

  it("sorts by the Discord role's current name and accepts the Buy buttons on that sorted page", async () => {
    const listings = [
      item("a", { role_id: "701", name: "Ant" }),
      item("b", { role_id: "702", name: "Echo" }),
      item("c", { role_id: "703", name: "Cat" }),
      item("d", { role_id: "704", name: "Dog" }),
      item("e", { role_id: "705", name: "Emu" }),
      item("f", { role_id: "706", name: "Fox", price: 20 }),
    ];
    store.listItems.mockResolvedValue(listings);
    const fixture = setup();
    fixture.guild.roles = { cache: new Map([
      ["701", { name: "Zulu" }], ["703", { name: "Bravo" }], ["704", { name: "Delta" }],
      ["705", { name: "Charlie" }], ["706", { name: "Álpha" }],
    ]) };
    const shop = await fixture.open("shop");
    const buyItems = panel => flatten(panel.payload).filter(row => row.custom_id?.includes(":buy:"))
      .map(row => row.custom_id.split(":").at(-1));
    expect(buyItems(shop)).toEqual(["f", "c", "e", "d", "b"]);
    const second = await fixture.click(shop, "shop_page", { value: "1" });
    expect(buyItems(second)).toEqual(["a"]);
    await fixture.click(shop, "buy", { value: "f" });
    expect(actions.purchase).toHaveBeenCalledExactlyOnceWith(expect.anything(), "f", { roleId: "706", price: 20, refundPercent: 50 });
  });

  it("opens /inventory publicly with the caller's wallet, receipts, and equipped state", async () => {
    store.listPurchases.mockResolvedValue([owned(blue), owned(red)]);
    const fixture = setup({ equipped: ["123"] });
    const inventory = await fixture.open("inventory");
    expect(inventory.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(store.listPurchases).toHaveBeenCalledWith(GUILD, OWNER);
    expect(store.balances).toHaveBeenCalledWith(GUILD, OWNER);
    expect(textOf(inventory.payload)).toContain("Wallet balance: **60 points**");
    expect(textOf(inventory.payload)).toContain("**Equipped**");
    expect(textOf(inventory.payload)).toContain("Ready to equip");
    expect(actions.selectStyle).not.toHaveBeenCalled();
  });

  it("uses the receipt’s role name and role ID when an owned listing was removed", async () => {
    const fixture = setup();
    fixture.guild.roles = { cache: new Map([["123", { name: "Blue Comet" }]]) };
    store.listItems.mockResolvedValue([]);
    store.listPurchases.mockResolvedValue([{ ...owned(blue), name: undefined }]);
    const inventory = await fixture.open("inventory");
    expect(textOf(inventory.payload)).toContain("Blue Comet");
    await fixture.click(inventory, "equip", { value: "blue" });
    expect(actions.selectStyle).toHaveBeenCalledWith(expect.anything(), "blue", "123");
    const picker = await fixture.open("refund");
    const options = flatten(picker.payload).find(row => row.custom_id?.endsWith(":refund_select")).options;
    expect(options[0].label).toBe("Blue Comet");
  });

  it("unequips the owner's selected role and refreshes all equipped states", async () => {
    store.listPurchases.mockResolvedValue([owned(blue), owned(red)]);
    const fixture = setup({ equipped: ["123", "456"] });
    const inventory = await fixture.open("inventory");
    fixture.guild.members.fetch.mockResolvedValue({ roles: { cache: new Map([["456", {}]]) } });

    const result = await fixture.click(inventory, "unequip", { value: "blue" });

    expect(result.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(actions.withShopActionLock).toHaveBeenCalledWith(GUILD, OWNER, expect.any(Function));
    expect(actions.unequipStyle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ author: expect.objectContaining({ id: OWNER }) }), "blue", "123"
    );
    expect(actions.selectStyle).not.toHaveBeenCalled();
    expect(textOf(result.payload)).toContain("Unequipped blue.");
    expect(controlId(result, "equip", "blue")).toBeDefined();
    expect(controlId(result, "unequip", "red")).toBeDefined();
  });

  it.each(["not-shown", "raffle-ticket", "pending", "refunding"])("rejects an Unequip request for %s without an owned cosmetic receipt", async itemId => {
    store.listPurchases.mockResolvedValue([
      owned(blue), owned(item("pending"), { state: "pending" }), owned(item("refunding"), { state: "refunding" }),
    ]);
    store.listInventoryItems.mockResolvedValue([ticketHolding]);
    const fixture = setup();
    const inventory = await fixture.open("inventory");
    const forged = fixture.interaction({
      customId: replaceControl(inventory, "unequip", itemId), message: { id: inventory.messageId },
    });

    const result = await fixture.dispatch(forged);

    expect(textOf(result.payload)).toContain("Choose an owned style");
    expect(actions.unequipStyle).not.toHaveBeenCalled();
    expect(forged.deferUpdate).not.toHaveBeenCalled();
  });

  it("keeps an Unequip request bound to its displayed role when the current receipt changes", async () => {
    store.listPurchases.mockResolvedValue([owned(blue)]);
    const fixture = setup({ equipped: ["123", "999"] });
    const inventory = await fixture.open("inventory");
    store.listPurchases.mockResolvedValue([owned(blue, { role_id: "999" })]);
    actions.unequipStyle.mockRejectedValueOnce(new store.ShopError("This style changed. Open /inventory again."));

    const result = await fixture.click(inventory, "unequip", { value: "blue" });

    expect(actions.unequipStyle).toHaveBeenCalledExactlyOnceWith(expect.anything(), "blue", "123");
    expect(actions.selectStyle).not.toHaveBeenCalled();
    expect(textOf(result.payload)).toContain("This style changed");
    expect(controlId(result, "unequip", "blue")).toBeDefined();
  });

  it("opens /refund privately with only eligible receipts and waits for explicit confirmation", async () => {
    store.listPurchases.mockResolvedValue([owned(blue, { refund_percent: 0 }), owned(red), owned(item("pending"), { state: "pending", refund_percent: 0 })]);
    const fixture = setup();
    const refunds = await fixture.open("refund");
    expect(refunds.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    const menu = flatten(refunds.payload).find(row => row.type === ComponentType.StringSelect);
    expect(menu.options.map(row => row.value)).toEqual(["red", "pending"]);
    expect(actions.refund).not.toHaveBeenCalled();
    const confirmation = await fixture.click(refunds, "refund_select", { values: ["red"] });
    expect(confirmation.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(textOf(confirmation.payload)).toContain("You receive **12 points**");
    expect(actions.refund).not.toHaveBeenCalled();
    const done = await fixture.click(confirmation, "refund_confirm", { value: "red" });
    expect(actions.refund).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ guildId: GUILD, author: expect.objectContaining({ id: OWNER }) }), "red", { roleId: "456", amount: 12 });
    expect(textOf(done.payload)).toContain("Refunded your purchase");
  });

  it("rejects direct messages privately before fetching balances or opening sessions", async () => {
    const fixture = setup();
    const result = await fixture.open("inventory", { guildId: null });
    expect(result.interaction.deferReply).not.toHaveBeenCalled();
    expect(result.interaction.reply.mock.lastCall[0].flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(textOf(result.payload)).toContain("in a server");
    expect(store.listPurchases).not.toHaveBeenCalled();
  });

  it("escapes and safely clips an emoji at the shop error panel boundary", async () => {
    const prefix = "**@everyone** ";
    const message = prefix + "a".repeat(1499 - escapeMarkdown(prefix).length) + "😀tail";
    store.listItems.mockRejectedValueOnce(new store.ShopError(message));
    const fixture = setup();

    const result = await fixture.open("shop");

    const renderedError = textOf(result.payload).split("\n").slice(1).join("\n");
    expect(renderedError.isWellFormed()).toBe(true);
    expect(renderedError.length).toBeLessThanOrEqual(1500);
    expect(renderedError.startsWith("\\*\\*@everyone\\*\\* ")).toBe(true);
    expect(renderedError.endsWith("…")).toBe(true);
    expect(result.payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("preserves a literal trailing backslash and ellipsis when a shop error fits", async () => {
    const message = "Try again \\…";
    store.listItems.mockRejectedValueOnce(new store.ShopError(message));
    const fixture = setup();

    const result = await fixture.open("shop");

    expect(textOf(result.payload)).toBe(`## Couldn’t finish that action\n${escapeMarkdown(message)}`);
    expect(result.payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });
});

describe("public browsing and private checkout destinations", () => {
  it("keeps pending-purchase retries private even when the inventory is public", async () => {
    store.listPurchases.mockResolvedValue([owned(blue, { state: "pending" })]);
    const fixture = setup();
    const inventory = await fixture.open("inventory");
    expect(inventory.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    const retried = await fixture.click(inventory, "retry", { value: "blue" });
    expect(retried.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(retried.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(actions.purchase).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ author: expect.objectContaining({ id: OWNER }) }), "blue", { roleId: "123", pendingOnly: true });
    expect(inventory.interaction.editReply).toHaveBeenCalledOnce();
    expect(retried.messageId).not.toBe(inventory.messageId);
  });
  it("allows another member to buy using the displayed quote with an entirely private response", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    const buyer = await fixture.click(shop, "buy", { value: "blue", user: { id: OTHER, username: "Buyer", displayAvatarURL: () => avatarUrl } });
    expect(buyer.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    expect(buyer.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(actions.purchase).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ guildId: GUILD, author: expect.objectContaining({ id: OTHER }) }), "blue", { roleId: "123", price: 10, refundPercent: 50 });
    expect(store.listPurchases).toHaveBeenCalledWith(GUILD, OTHER);
    expect(shop.interaction.editReply).toHaveBeenCalledOnce();
    expect(buyer.messageId).not.toBe(shop.messageId);
    expect(textOf(buyer.payload)).toContain("Purchased and equipped blue");
  });

  it.each([
    ["inventory", {}], ["balance", { flags: MessageFlags.Ephemeral }],
  ])("opens another member's %s shortcut with its own visibility without changing the public shop", async (action, acknowledgement) => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    const result = await fixture.click(shop, action, { user: { id: OTHER, username: "Visitor" } });
    expect(result.interaction.deferReply).toHaveBeenCalledExactlyOnceWith(acknowledgement);
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(store.balances).toHaveBeenCalledWith(GUILD, OTHER);
    if (action === "inventory") {
      expect(store.listPurchases).toHaveBeenCalledWith(GUILD, OTHER);
      expect(textOf(result.payload)).toContain("Wallet balance: **60 points**");
    }
    expect(shop.interaction.editReply).toHaveBeenCalledOnce();
    expect(result.messageId).not.toBe(shop.messageId);
  });

  it.each(["inventory", "checkout"])("opens a public shop from %s and lets other members purchase", async source => {
    const fixture = setup();
    const inventory = source === "inventory" ? await fixture.open("inventory")
      : await fixture.click(await fixture.open("shop"), "buy", { value: "blue" });
    const shop = await fixture.click(inventory, "shop");
    expect(shop.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(shop.interaction.deferUpdate).not.toHaveBeenCalled();
    await fixture.click(shop, "buy", { value: "red", user: { id: OTHER } });
    expect(actions.purchase).toHaveBeenLastCalledWith(expect.objectContaining({ author: expect.objectContaining({ id: OTHER }) }), "red", { roleId: "456", price: 25, refundPercent: 50 });
  });

  it("opens refunds privately from public inventory and returns to a public inventory", async () => {
    store.listPurchases.mockResolvedValue([owned(blue)]);
    const fixture = setup();
    const inventory = await fixture.open("inventory");
    const refunds = await fixture.click(inventory, "refund");
    expect(refunds.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({ flags: MessageFlags.Ephemeral });
    const returned = await fixture.click(refunds, "inventory");
    expect(returned.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(textOf(returned.payload)).toContain("Wallet balance: **60 points**");
  });

  it("captures a Buy quote before awaiting ACK even if the public page changes meanwhile", async () => {
    store.listItems.mockResolvedValue([blue, red, item("green"), item("pink"), item("orange"), item("sixth")]);
    const fixture = setup();
    const shop = await fixture.open("shop");
    const buyer = fixture.clickInteraction(shop, "buy", { value: "blue" });
    let release;
    buyer.deferReply.mockImplementationOnce(async () => { buyer.deferred = true; await new Promise(resolve => { release = resolve; }); });
    const buying = fixture.dispatch(buyer);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await fixture.click(shop, "shop_page", { value: "1" });
    release();
    await buying;
    expect(actions.purchase).toHaveBeenCalledWith(expect.anything(), "blue", { roleId: "123", price: 10, refundPercent: 50 });
  });

  it("does not replace an old visible Buy button's price while a refreshed panel is still being sent", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    store.listItems.mockResolvedValue([{ ...blue, price: 30, role_id: "999" }, red]);
    const navigation = fixture.clickInteraction(shop, "shop_category", { values: ["other"] });
    let release;
    navigation.editReply.mockImplementationOnce(async () => {
      navigation.replied = true;
      await new Promise(resolve => { release = resolve; });
      return { id: navigation.replyId };
    });
    const refreshing = fixture.dispatch(navigation);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    try {
      const buyer = await fixture.click(shop, "buy", { value: "blue" });
      if (actions.purchase.mock.calls.length) {
        expect(actions.purchase.mock.lastCall[2]).toEqual({ roleId: "123", price: 10, refundPercent: 50 });
      } else {
        expect(textOf(buyer.payload)).toMatch(/expired|refresh|again|changed|page/i);
      }
    } finally {
      release();
      await refreshing;
    }
  });
});

describe("session ownership, context, and current policy", () => {
  it.each([
    ["shop_page", { value: "1" }],
    ["shop_category", { values: ["premium"] }],
  ])("opens a fresh public shop for another member clicking %s without changing the owner's view", async (action, options) => {
    store.listItems.mockResolvedValue([blue, red, item("green"), item("pink"), item("orange"), item("sixth")]);
    const fixture = setup();
    const shop = await fixture.open("shop");
    const visitor = { id: OTHER, username: "Visitor" };
    const result = await fixture.click(shop, action, { ...options, user: visitor });

    expect(result.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(result.messageId).not.toBe(shop.messageId);
    expect(textOf(result.payload)).toContain("All items");
    expect(textOf(result.payload)).toContain("Page 1 of 2");
    expect(shop.interaction.editReply).toHaveBeenCalledOnce();
    expect(actions.withShopActionLock).not.toHaveBeenCalled();

    const visitorPage = await fixture.click(result, "shop_page", { value: "1", user: visitor });
    expect(visitorPage.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(textOf(visitorPage.payload)).toContain("Page 2 of 2");
    expect(shop.interaction.editReply).toHaveBeenCalledOnce();

    const ownerPage = await fixture.click(shop, "shop_page", { value: "1" });
    expect(ownerPage.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(textOf(ownerPage.payload)).toContain("Page 2 of 2");
  });

  it.each([
    ["equip", { value: "blue" }],
    ["unequip", { value: "blue" }],
    ["clear", {}],
    ["retry", { value: "blue" }],
    ["inventory_page", { value: "1" }],
  ])("opens another member's own public inventory for %s without performing the owner's action", async (action, options) => {
    const purchases = [owned(blue, { state: action === "retry" ? "pending" : "owned" }),
      ...Array.from({ length: 5 }, (_, index) => owned(item(`owner-${index}`)))];
    store.listPurchases.mockImplementation(async (_guildId, userId) => userId === OWNER ? purchases : [owned(red)]);
    store.balances.mockImplementation(async (_guildId, userId) => ({ points: userId === OWNER ? 1000 : 7 }));
    const fixture = setup({ equipped: ["clear", "unequip"].includes(action) ? ["123"] : [] });
    const inventory = await fixture.open("inventory");
    const visitor = { id: OTHER, username: "Visitor" };
    const result = await fixture.click(inventory, action, { ...options, user: visitor, member: { displayName: "Visitor" } });

    expect(result.interaction.deferReply).toHaveBeenCalledExactlyOnceWith({});
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(result.messageId).not.toBe(inventory.messageId);
    expect(inventory.interaction.editReply).toHaveBeenCalledOnce();
    expect(store.listPurchases).toHaveBeenLastCalledWith(GUILD, OTHER);
    expect(store.listInventoryItems).toHaveBeenLastCalledWith(GUILD, OTHER);
    expect(store.balances).toHaveBeenLastCalledWith(GUILD, OTHER);
    expect(textOf(result.payload)).toContain("Visitor’s inventory");
    expect(textOf(result.payload)).toContain("Wallet balance: **7 points**");
    expect(textOf(result.payload)).toContain("red style");
    expect(textOf(result.payload)).not.toContain("blue style");
    expect(textOf(result.payload)).toContain("Page 1 of 1");
    expect(actions.withShopActionLock).not.toHaveBeenCalled();
    expect(actions.purchase).not.toHaveBeenCalled();
    expect(actions.selectStyle).not.toHaveBeenCalled();
    expect(actions.unequipStyle).not.toHaveBeenCalled();
    expect(actions.refund).not.toHaveBeenCalled();
    expect(store.buyInventoryItem).not.toHaveBeenCalled();
    expect(store.refundInventoryItem).not.toHaveBeenCalled();

    await fixture.click(result, "equip", { value: "red", user: visitor });
    expect(actions.selectStyle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ author: visitor }), "red", "456"
    );
    expect(inventory.interaction.editReply).toHaveBeenCalledOnce();
  });

  it.each([
    ["shop", {}],
    ["refund", { flags: MessageFlags.Ephemeral }],
  ])("opens another member's %s from public inventory using command-default visibility", async (action, acknowledgement) => {
    store.listPurchases.mockImplementation(async (_guildId, userId) => [owned(userId === OWNER ? blue : red)]);
    const fixture = setup();
    const inventory = await fixture.open("inventory");
    const result = await fixture.click(inventory, action, { user: { id: OTHER } });

    expect(result.interaction.deferReply).toHaveBeenCalledExactlyOnceWith(acknowledgement);
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(result.messageId).not.toBe(inventory.messageId);
    expect(inventory.interaction.editReply).toHaveBeenCalledOnce();
    expect(actions.withShopActionLock).not.toHaveBeenCalled();
    if (action === "refund") {
      expect(store.listPurchases).toHaveBeenLastCalledWith(GUILD, OTHER);
      const menu = flatten(result.payload).find(row => row.type === ComponentType.StringSelect);
      expect(menu.options.map(row => row.value)).toEqual(["red"]);
      expect(flatten(result.payload).some(row => row.custom_id?.includes(":refund_confirm:"))).toBe(false);
    } else {
      expect(textOf(result.payload)).toContain("Spectreon’s shop");
      const ownCategory = await fixture.click(result, "shop_category", { values: ["other"], user: { id: OTHER } });
      expect(ownCategory.interaction.deferUpdate).toHaveBeenCalledOnce();
    }
  });

  it("keeps a private checkout owner-only", async () => {
    const fixture = setup();
    const checkout = await fixture.click(await fixture.open("shop"), "buy", { value: "blue" });
    const result = await fixture.click(checkout, "shop", { user: { id: OTHER } });

    expect(result.interaction.reply.mock.lastCall[0].flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(result.interaction.deferReply).not.toHaveBeenCalled();
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(checkout.interaction.editReply).toHaveBeenCalledOnce();
    expect(actions.purchase).toHaveBeenCalledOnce();
  });

  it("rejects another member's private refund approval without consuming the owner's confirmation", async () => {
    store.listPurchases.mockResolvedValue([owned(red)]);
    const fixture = setup();
    const picker = await fixture.open("refund");
    const confirmation = await fixture.click(picker, "refund_select", { values: ["red"] });
    const blocked = await fixture.click(confirmation, "refund_confirm", { value: "red", user: { id: OTHER } });

    expect(blocked.interaction.reply.mock.lastCall[0].flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(blocked.interaction.deferReply).not.toHaveBeenCalled();
    expect(blocked.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(actions.refund).not.toHaveBeenCalled();

    await fixture.click(confirmation, "refund_confirm", { value: "red" });
    expect(actions.refund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ author: expect.objectContaining({ id: OWNER }) }), "red", { roleId: "456", amount: 12 }
    );
  });

  it.each(["shop", "refund"])("checks /%s exposure before redirecting another member from inventory", async destination => {
    store.listPurchases.mockResolvedValue([owned(blue)]);
    const fixture = setup();
    const inventory = await fixture.open("inventory");
    SLASH_EXPOSURE_BY_GUILD[GUILD] = { [destination]: "off" };
    store.listPurchases.mockClear();
    store.listItems.mockClear();

    const result = await fixture.click(inventory, destination, { user: { id: OTHER } });

    expect(textOf(result.payload)).toContain("not available in this server");
    expect(result.interaction.deferReply).not.toHaveBeenCalled();
    expect(store.listPurchases).not.toHaveBeenCalled();
    expect(store.listItems).not.toHaveBeenCalled();
  });

  it.each([
    { guildId: "another_server" }, { channelId: "another_channel" }, { message: { id: "another_message" } },
  ])("rejects a control reused in another panel context: %j", async changes => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    const result = await fixture.click(shop, "buy", { value: "blue", ...changes });
    expect(textOf(result.payload)).toContain("another panel");
    expect(result.interaction.reply.mock.lastCall[0].flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(actions.purchase).not.toHaveBeenCalled();
  });

  it("rejects a forged Buy ID for an item not shown on the page", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    const forged = fixture.interaction({ customId: replaceControl(shop, "buy", "not-shown"), message: { id: shop.messageId } });
    const result = await fixture.dispatch(forged);
    expect(textOf(result.payload)).toContain("not on this page");
    expect(actions.purchase).not.toHaveBeenCalled();
    expect(forged.deferReply).not.toHaveBeenCalled();
  });

  it("rechecks slash exposure when clicking an already displayed shop", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    SLASH_EXPOSURE_BY_GUILD[GUILD] = { shop: "off" };
    const result = await fixture.click(shop, "buy", { value: "blue" });
    expect(textOf(result.payload)).toContain("not available in this server");
    expect(actions.purchase).not.toHaveBeenCalled();
  });

  it("checks the destination command exposure as well as the originating shop", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    SLASH_EXPOSURE_BY_GUILD[GUILD] = { balance: "off" };
    const result = await fixture.click(shop, "balance");
    expect(textOf(result.payload)).toContain("not available in this server");
    expect(store.balances).not.toHaveBeenCalled();
  });

  it("rechecks current channel policy before a purchase", async () => {
    const fixture = setup();
    const shop = await fixture.open("shop");
    COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD] = { "shop.main": { deny: [CHANNEL] } };
    const result = await fixture.click(shop, "buy", { value: "blue" });
    expect(textOf(result.payload)).toContain("not available in this channel");
    expect(actions.purchase).not.toHaveBeenCalled();
  });

  it.each(["exposure", "channel"])("rechecks current %s policy before unequipping a role", async policy => {
    store.listPurchases.mockResolvedValue([owned(blue)]);
    const fixture = setup({ equipped: ["123"] });
    const inventory = await fixture.open("inventory");
    if (policy === "exposure") SLASH_EXPOSURE_BY_GUILD[GUILD] = { inventory: "off" };
    else COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD] = { "shop.main": { deny: [CHANNEL] } };

    const result = await fixture.click(inventory, "unequip", { value: "blue" });

    expect(textOf(result.payload)).toContain("not available");
    expect(result.interaction.deferUpdate).not.toHaveBeenCalled();
    expect(actions.unequipStyle).not.toHaveBeenCalled();
  });

  it.each(["shop", "inventory", "refund"])("blocks ordinary /%s outside the shop channel before loading data", async name => {
    COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD] = { "shop.main": { allow: ["shop-only"], allowAdminBypass: true } };
    const fixture = setup();
    const result = await fixture.open(name);
    expect(textOf(result.payload)).toContain("not available in this channel");
    expect(result.interaction.reply.mock.lastCall[0].flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(result.interaction.deferReply).not.toHaveBeenCalled();
    expect(store.listItems).not.toHaveBeenCalled();
    expect(store.listPurchases).not.toHaveBeenCalled();
  });

  it.each(["shop", "inventory", "refund"])("lets staff use /%s outside the shop and global channel lists", async name => {
    COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD] = { "shop.main": { allow: ["shop-only"], allowAdminBypass: true } };
    process.env.ALLOWED_CHANNEL_IDS = "shop-only";
    isAdminOrPrivileged.mockReturnValue(true);
    const fixture = setup();
    const result = await fixture.open(name);
    expect(result.interaction.deferReply).toHaveBeenCalledOnce();
    expect(textOf(result.payload)).not.toContain("not available");
    expect(store.listItems).toHaveBeenCalled();
  });

  it.each(["buy", "shop_category", "inventory"])("checks the clicking member's privilege for %s on a staff-only shop", async action => {
    COMMAND_CHANNEL_POLICY_BY_GUILD[GUILD] = { "shop.main": { allow: ["shop-only"], allowAdminBypass: true } };
    isAdminOrPrivileged.mockImplementation(interaction => interaction.user.id === OWNER);
    const fixture = setup();
    const shop = await fixture.open("shop");
    const blocked = await fixture.click(shop, action, {
      ...(action === "buy" ? { value: "blue" } : action === "shop_category" ? { values: ["other"] } : {}),
      user: { id: OTHER },
    });
    expect(textOf(blocked.payload)).toContain("not available in this channel");
    expect(blocked.interaction.deferReply).not.toHaveBeenCalled();
    expect(actions.purchase).not.toHaveBeenCalled();
    await fixture.click(shop, "buy", { value: "blue" });
    expect(actions.purchase).toHaveBeenCalledOnce();
  });

  it("expires sessions after 15 minutes with slash-command recovery guidance", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const fixture = setup();
    const shop = await fixture.open("shop");
    now.mockReturnValue(1_000 + 15 * 60_000);
    const result = await fixture.click(shop, "buy", { value: "blue" });
    expect(textOf(result.payload)).toContain("panel has expired");
    expect(textOf(result.payload)).toContain("/shop, /inventory, or /refund");
    expect(actions.purchase).not.toHaveBeenCalled();
  });

  it("treats controls from a previous process as expired rather than acting on them", async () => {
    const previous = setup();
    const shop = await previous.open("shop");
    const restarted = setup();
    const value = restarted.interaction({ customId: controlId(shop, "buy", "blue"), message: { id: shop.messageId } });
    const result = await restarted.dispatch(value);
    expect(textOf(result.payload)).toContain("panel has expired");
    expect(actions.purchase).not.toHaveBeenCalled();
  });

  it("sends unexpected post-deferUpdate errors through a private V2 follow-up", async () => {
    store.listItems.mockResolvedValue([blue, red, item("green"), item("pink"), item("orange"), item("sixth")]);
    const fixture = setup();
    const shop = await fixture.open("shop");
    store.listItems.mockRejectedValueOnce(new Error("private database details"));
    const result = await fixture.click(shop, "shop_page", { value: "1" });
    expect(result.interaction.deferUpdate).toHaveBeenCalledOnce();
    expect(result.interaction.editReply).not.toHaveBeenCalled();
    expect(result.interaction.followUp).toHaveBeenCalledOnce();
    expect(result.interaction.followUp.mock.lastCall[0].flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    expect(textOf(result.payload)).toContain("saved purchases are safe");
    expect(textOf(result.payload)).not.toContain("private database details");
  });
});

describe("refund confirmation races", () => {
  it("requires a fresh refund selection when the role changes at the same refund amount", async () => {
    store.listPurchases.mockResolvedValue([owned(red)]);
    const fixture = setup();
    const picker = await fixture.open("refund");
    store.listPurchases.mockResolvedValue([owned(red, { role_id: "999" })]);
    const refreshed = await fixture.click(picker, "refund_select", { values: ["red"] });
    expect(flatten(refreshed.payload).some(row => row.custom_id?.includes(":refund_confirm:"))).toBe(false);
    const confirmation = await fixture.click(refreshed, "refund_select", { values: ["red"] });
    await fixture.click(confirmation, "refund_confirm", { value: "red" });
    expect(actions.refund).toHaveBeenCalledExactlyOnceWith(expect.anything(), "red", { roleId: "999", amount: 12 });
  });

  it("consumes an approval before awaiting ACK so duplicate clicks cannot refund twice", async () => {
    store.listPurchases.mockResolvedValue([owned(red)]);
    const fixture = setup();
    const picker = await fixture.open("refund");
    const confirmation = await fixture.click(picker, "refund_select", { values: ["red"] });
    const first = fixture.clickInteraction(confirmation, "refund_confirm", { value: "red" });
    let release;
    first.deferUpdate.mockImplementationOnce(async () => { first.deferred = true; await new Promise(resolve => { release = resolve; }); });
    const firstCall = fixture.dispatch(first);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const duplicate = await fixture.click(confirmation, "refund_confirm", { value: "red" });
    expect(textOf(duplicate.payload)).toContain("Review the refund amount before confirming");
    expect(actions.refund).not.toHaveBeenCalled();
    release();
    await firstCall;
    expect(actions.refund).toHaveBeenCalledOnce();
  });

  it("gives a new quote a new token so an older approval cannot pick up the unseen amount", async () => {
    store.listPurchases.mockResolvedValue([owned(red, { refund_percent: 40 })]);
    const fixture = setup();
    const originalPicker = await fixture.open("refund");
    const oldConfirmation = await fixture.click(originalPicker, "refund_select", { values: ["red"] });
    expect(textOf(oldConfirmation.payload)).toContain("You receive **10 points**");
    store.listPurchases.mockResolvedValue([owned(red, { refund_percent: 80 })]);
    const refreshedPicker = await fixture.click(oldConfirmation, "refund_cancel");
    const newConfirmation = await fixture.click(refreshedPicker, "refund_select", { values: ["red"] });
    expect(textOf(newConfirmation.payload)).toContain("You receive **20 points**");
    const oldId = controlId(oldConfirmation, "refund_confirm", "red");
    const newId = controlId(newConfirmation, "refund_confirm", "red");
    expect(oldId.split(":")[1]).not.toBe(newId.split(":")[1]);
    const stale = fixture.interaction({ customId: oldId, message: { id: oldConfirmation.messageId }, replyId: oldConfirmation.messageId });
    const result = await fixture.dispatch(stale);
    expect(textOf(result.payload)).toContain("Review the refund amount before confirming");
    expect(actions.refund).not.toHaveBeenCalled();
    await fixture.click(newConfirmation, "refund_confirm", { value: "red" });
    expect(actions.refund).toHaveBeenCalledExactlyOnceWith(expect.anything(), "red", { roleId: "456", amount: 20 });
  });

  it("keeps an in-flight old refund approval bound to its reviewed amount while a newer quote opens", async () => {
    store.listPurchases.mockResolvedValue([owned(red, { refund_percent: 40 })]);
    const fixture = setup();
    const originalPicker = await fixture.open("refund");
    const oldConfirmation = await fixture.click(originalPicker, "refund_select", { values: ["red"] });
    const oldApproval = fixture.clickInteraction(oldConfirmation, "refund_confirm", { value: "red" });
    let release;
    oldApproval.deferUpdate.mockImplementationOnce(async () => {
      oldApproval.deferred = true;
      await new Promise(resolve => { release = resolve; });
    });
    const approving = fixture.dispatch(oldApproval);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    store.listPurchases.mockResolvedValue([owned(red, { refund_percent: 80 })]);
    try {
      const refreshedPicker = await fixture.click(originalPicker, "refund_select", { values: ["red"] });
      const newConfirmation = await fixture.click(refreshedPicker, "refund_select", { values: ["red"] });
      expect(textOf(newConfirmation.payload)).toContain("You receive **20 points**");
      expect(controlId(oldConfirmation, "refund_confirm", "red").split(":")[1])
        .not.toBe(controlId(newConfirmation, "refund_confirm", "red").split(":")[1]);
    } finally {
      release();
      await approving;
    }
    expect(actions.refund).toHaveBeenCalledExactlyOnceWith(expect.anything(), "red", { roleId: "456", amount: 10 });
  });
});
