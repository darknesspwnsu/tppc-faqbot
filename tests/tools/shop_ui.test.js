import { describe, expect, it } from "vitest";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import {
  categoryForItem, inventoryPage, refundablePurchases, refundAmount,
  renderInventory, renderRefundConfirmation, renderRefundPicker, renderShop, renderShopAdminList,
  shopCategories, shopPage,
} from "../../tools/shop_ui.js";

const ids = (action, value) => `test:${action}${value === undefined ? "" : `:${value}`}`;
const item = (id = "lightning", changes = {}) => ({
  item_id: id, role_id: "123", name: "Lightning icon", price: 10, refund_percent: 0, enabled: 1, ...changes,
});
const purchase = (id = "lightning", changes = {}) => ({ ...item(id), state: "owned", ...changes });
const avatarUrl = "https://cdn.discordapp.com/avatars/123/avatar.png";

function flatten(payload) {
  const result = [];
  function visit(component) {
    result.push(component);
    for (const child of component.components || []) visit(child);
    if (component.accessory) visit(component.accessory);
  }
  payload.components.forEach(visit);
  return result;
}

const componentsOf = (payload, type) => flatten(payload).filter(component => component.type === type);
const textOf = payload => componentsOf(payload, ComponentType.TextDisplay).map(component => component.content).join("\n");

function expectDiscordLimits(payload) {
  const all = flatten(payload);
  expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
  expect(payload).not.toHaveProperty("content");
  expect(payload).not.toHaveProperty("embeds");
  expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(all.length).toBeLessThanOrEqual(40);
  expect(textOf(payload).length).toBeLessThanOrEqual(4000);
  const customIds = all.filter(component => component.custom_id).map(component => component.custom_id);
  expect(new Set(customIds).size).toBe(customIds.length);
  for (const id of customIds) expect(id.length).toBeLessThanOrEqual(100);
  for (const menu of all.filter(component => component.type === ComponentType.StringSelect)) {
    expect(menu.options.length).toBeLessThanOrEqual(25);
    for (const option of menu.options) {
      expect(option.label.length).toBeLessThanOrEqual(100);
      expect(option.description?.length || 0).toBeLessThanOrEqual(100);
    }
  }
}

describe("cosmetic catalogue categories and pagination", () => {
  it("groups known presets and staff-defined cosmetics without coupling to storage", () => {
    const items = [item(), item("crown"), item("sunset"), item("test-blue"), item("hidden", { enabled: 0 })];
    expect(categoryForItem(items[0])).toBe("basic");
    expect(categoryForItem(items[1])).toBe("premium");
    expect(categoryForItem(items[2])).toBe("gradient");
    expect(categoryForItem(items[3])).toBe("other");
    expect(categoryForItem(item("custom", { category: "gradient" }))).toBe("gradient");
    expect(shopCategories(items).map(row => [row.id, row.count])).toEqual([
      ["all", 4], ["basic", 1], ["premium", 1], ["gradient", 1], ["other", 1],
    ]);
    expect(shopCategories([]).map(row => row.id)).toEqual(["all"]);
  });

  it.each([null, undefined, "invalid", "all", ""])("falls back to preset or Other categories for an unset or invalid stored category (%s)", category => {
    expect(categoryForItem(item("pokeball", { category }))).toBe("basic");
    expect(categoryForItem(item("crown", { category }))).toBe("premium");
    expect(categoryForItem(item("sunset", { category }))).toBe("gradient");
    expect(categoryForItem(item("custom", { category }))).toBe("other");
  });

  it("lets a stored category override a known preset without changing the item", () => {
    const teamRole = Object.freeze(item("team-tppc", { category: "premium", role_id: "456", price: 25 }));
    expect(categoryForItem(teamRole)).toBe("premium");
    expect(shopCategories([teamRole]).map(row => [row.id, row.count])).toEqual([["all", 1], ["premium", 1]]);
    expect(shopPage([teamRole], "basic").items).toEqual([]);
    expect(shopPage([teamRole], "premium").items[0]).toBe(teamRole);
    const payload = renderShop({ items: [teamRole], category: "premium", ids });
    expect(textOf(payload)).toContain("Premium icons");
    expect(textOf(payload)).toContain("<@&456>");
    expect(componentsOf(payload, ComponentType.Button).find(button => button.custom_id === "test:buy:team-tppc").label).toBe("Buy · 25 points");
  });

  it("clamps pages and filters categories", () => {
    const items = Array.from({ length: 13 }, (_, index) => item(`test-${index}`));
    expect(shopPage(items, "all", 0).items).toHaveLength(5);
    expect(shopPage(items, "all", 900)).toMatchObject({ page: 2, pages: 3, total: 13 });
    expect(shopPage(items, "invalid", -1)).toMatchObject({ page: 0, category: "all" });
    expect(shopPage([item(), item("crown")], "premium", 0).items.map(row => row.item_id)).toEqual(["crown"]);
    expect(inventoryPage([], 10)).toEqual({ items: [], page: 0, pages: 1, total: 0 });
  });

  it("orders categories by their cheapest active style and uses menu order for ties", () => {
    const items = Object.freeze([
      item("team-tppc", { category: "premium", price: 25 }),
      item("custom", { price: 2 }),
      item("sunset", { name: "Sunset", price: 5 }),
      item("royal-purple", { name: "Royal Purple", price: 50 }),
      item("aurora", { name: "Aurora", price: 60 }),
      item("swift", { name: "Swift", category: "basic", price: 25 }),
      item("pokeball", { name: "Poké Ball", price: 30 }),
      item("hidden", { category: "premium", enabled: 0, price: 1 }),
    ]);
    expect(shopCategories(items).map(category => category.id)).toEqual([
      "all", "other", "gradient", "basic", "premium",
    ]);
    expect(shopPage(items, "all", 0).items.map(row => row.item_id)).toEqual([
      "custom", "aurora", "royal-purple", "sunset", "pokeball",
    ]);
    expect(shopPage(items, "all", 1).items.map(row => row.item_id)).toEqual(["swift", "team-tppc"]);
  });

  it("alphabetizes filtered styles by listing name when role names are unavailable and breaks name ties by item ID", () => {
    const items = [
      item("swift-b", { category: "basic", name: "swift" }),
      item("poke", { category: "basic", name: "Poké Ball" }),
      item("swift-a", { category: "basic", name: "Swíft" }),
      item("zap", { category: "basic", name: "Zing Zap" }),
      item("blink", { category: "basic", name: "Blink" }),
      item("thunder", { category: "basic", name: "Thunder" }),
      item("crown", { name: "A Crown" }),
    ];
    expect(shopPage(items, "basic", 0).items.map(row => row.item_id)).toEqual([
      "blink", "poke", "swift-a", "swift-b", "thunder",
    ]);
    expect(shopPage(items, "basic", 1).items.map(row => row.item_id)).toEqual(["zap"]);
  });

  it("filters stored categories before pagination and keeps the rendered menu consistent", () => {
    const basic = Array.from({ length: 7 }, (_, index) => Object.freeze(item(`custom-${index}`, {
      category: "basic", role_id: String(1000 + index), price: 10 + index,
    })));
    const items = Object.freeze([
      ...basic,
      Object.freeze(item("team-tppc", { category: "premium" })),
      Object.freeze(item("uncategorized", { category: null })),
      Object.freeze(item("hidden", { category: "basic", enabled: 0 })),
    ]);
    expect(shopPage(items, "basic", 0).items).toEqual(basic.slice(0, 5));
    expect(shopPage(items, "basic", 900)).toEqual({ items: basic.slice(5), page: 1, pages: 2, total: 7, category: "basic" });
    const payload = renderShop({ items, category: "basic", page: 1, ids });
    expectDiscordLimits(payload);
    expect(componentsOf(payload, ComponentType.StringSelect)[0].options.map(option => [option.value, option.description, option.default])).toEqual([
      ["all", "9 items", false], ["basic", "7 items", true], ["premium", "1 item", false], ["other", "1 item", false],
    ]);
    expect(textOf(payload)).toContain("Page 2 of 2 · 7 items");
    expect(textOf(payload)).toContain("<@&1005>");
    expect(textOf(payload)).toContain("<@&1006>");
    expect(componentsOf(payload, ComponentType.Button).filter(button => button.custom_id.startsWith("test:buy:")).map(button => [button.custom_id, button.label])).toEqual([
      ["test:buy:custom-5", "Buy · 15 points"], ["test:buy:custom-6", "Buy · 16 points"],
    ]);
  });
});

describe("native public shop panel", () => {
  it("shows all three staff-defined basic roles in Basic icons with no Other category", () => {
    const items = [
      item("pokeball-role", { name: "Pokeball Role", role_id: "101", category: "basic" }),
      item("swift-role", { name: "Swift Role", role_id: "102", category: "basic" }),
      item("zing-zap", { name: "Zing Zap", role_id: "103", category: "basic" }),
    ].map(Object.freeze);
    expect(shopCategories(items).map(row => [row.id, row.count])).toEqual([["all", 3], ["basic", 3]]);
    expect(shopPage(items, "basic")).toMatchObject({ items, total: 3, pages: 1 });
    expect(shopPage(items, "other").items).toEqual([]);
    const payload = renderShop({ items, category: "basic", ids });
    expectDiscordLimits(payload);
    expect(componentsOf(payload, ComponentType.StringSelect)[0].options.map(option => [option.value, option.description, option.default])).toEqual([
      ["all", "3 items", false], ["basic", "3 items", true],
    ]);
    for (const row of items) {
      expect(textOf(payload)).toContain(row.name);
      expect(textOf(payload)).toContain(`<@&${row.role_id}>`);
    }
    expect(componentsOf(payload, ComponentType.Button).filter(button => button.custom_id.startsWith("test:buy:")).map(button => [button.custom_id, button.label])).toEqual([
      ["test:buy:pokeball-role", "Buy · 10 points"], ["test:buy:swift-role", "Buy · 10 points"], ["test:buy:zing-zap", "Buy · 10 points"],
    ]);
  });

  it("pairs each item and exact points price with its own green Buy button", () => {
    const payload = renderShop({ items: [item(), item("crown", { name: "Crown icon", price: 25 })], ids, avatarUrl });
    expectDiscordLimits(payload);
    expect(payload.components[0].accent_color).toBe(0x7765e8);
    expect(textOf(payload)).toContain("Spectreon’s shop");
    expect(textOf(payload)).toContain("**Price: 10 points**");
    expect(textOf(payload)).toContain("**Price: 25 points**");
    expect(textOf(payload)).toContain("Wear alongside your other shop styles");
    expect(textOf(payload)).toContain("Discord role order determines your displayed colour and icon");
    expect(textOf(payload)).not.toContain("One active shop style at a time");
    expect(textOf(payload)).not.toContain("Wallet balance");
    expect(componentsOf(payload, ComponentType.Thumbnail)[0].media.url).toBe(avatarUrl);
    const buyButtons = componentsOf(payload, ComponentType.Button).filter(button => button.custom_id.startsWith("test:buy:"));
    expect(buyButtons.map(button => [button.custom_id, button.style])).toEqual([
      ["test:buy:lightning", ButtonStyle.Success], ["test:buy:crown", ButtonStyle.Success],
    ]);
    expect(buyButtons.map(button => button.label)).toEqual(["Buy · 10 points", "Buy · 25 points"]);
    expect(componentsOf(payload, ComponentType.StringSelect)[0].options.map(option => option.value)).toEqual(["all", "basic", "premium"]);
  });

  it("has usable empty states, unique disabled navigation IDs, and no unknown image URLs", () => {
    const payload = renderShop({ items: [], ids, avatarUrl: "https://example.com/not-a-discord-avatar.png" });
    expectDiscordLimits(payload);
    expect(textOf(payload)).toContain("no items here yet");
    expect(componentsOf(payload, ComponentType.Thumbnail)).toEqual([]);
    expect(componentsOf(payload, ComponentType.Button).slice(0, 2).every(button => button.disabled)).toBe(true);
  });

  it("uses supplied cosmetic emoji while refusing mention or formatting strings as icons", () => {
    const payload = renderShop({ items: [item("custom-art", { name: "Artwork", emoji: "<:Art:456>" }), item("bad-icon", { emoji: "<@999>" })], ids });
    expect(textOf(payload)).toContain("<:Art:456> Artwork");
    expect(textOf(payload)).not.toContain("<@999>");
    expectDiscordLimits(payload);
  });

  it("keeps worst-case names, descriptions, and notices within Discord component limits", () => {
    const items = Array.from({ length: 30 }, (_, index) => item(`custom-${index}`, {
      name: "**@everyone**\n".repeat(30), description: "_[<@123>]_\n".repeat(100), price: 1_000_000, refund_percent: 100,
    }));
    const payload = renderShop({ items, ids, avatarUrl, notice: "*".repeat(500) });
    expectDiscordLimits(payload);
    expect(componentsOf(payload, ComponentType.Button).filter(button => button.custom_id.startsWith("test:buy:"))).toHaveLength(5);
    expect(textOf(payload)).not.toContain("@everyone");
    expect(textOf(payload)).not.toContain("<@123>");
  });
});

describe("staff shop list", () => {
  it("includes both enabled and paused listings with their exact terms and effective categories", () => {
    const payload = renderShopAdminList([
      item("swift", { name: "Swift", refund_percent: 100, category: "basic" }),
      item("sunset", { name: "Sunset", price: 50, role_id: "456", enabled: 0 }),
    ]);
    expectDiscordLimits(payload);
    expect(payload.components[0].type).toBe(ComponentType.Container);
    const rows = componentsOf(payload, ComponentType.TextDisplay).map(row => row.content);
    expect(rows).toContain("### Swift\n`swift` · <@&123> · Basic icons\n**10 points** · 100% refund · **Enabled**");
    expect(rows).toContain("### Sunset\n`sunset` · <@&456> · Name colours\n**50 points** · 0% refund · **Paused**");
    expect(rows.at(-1)).toContain("Page 1 of 1 · 2 listings");
  });

  it("keeps eight full Unicode names and IDs visible per page and accepts a one-based page number", () => {
    const name = "😀".repeat(80);
    const rows = Object.freeze(Array.from({ length: 9 }, (_, i) => Object.freeze(item(`${"a".repeat(31)}${i}`, {
      name, role_id: "1234567890123456789", price: 1_000_000, refund_percent: 100,
    }))));
    const first = renderShopAdminList(rows);
    const second = renderShopAdminList(rows, "2");
    expectDiscordLimits(first);
    expectDiscordLimits(second);
    expect(textOf(first).isWellFormed()).toBe(true);
    expect(textOf(first).split(name)).toHaveLength(9);
    for (const row of rows.slice(0, 8)) expect(textOf(first)).toContain(`\`${row.item_id}\``);
    expect(textOf(first)).not.toContain(rows[8].item_id);
    expect(textOf(second)).toContain(rows[8].item_id);
    expect(textOf(second)).toContain("Page 2 of 2 · 9 listings");
    for (const page of [0, -1, 3, "oops", 1.5]) {
      expect(() => renderShopAdminList(rows, page)).toThrow("Choose a page from 1 to 2.");
    }
  });

  it("escapes custom listing names and provides a useful empty page", () => {
    const panel = renderShopAdminList([item("odd", { name: "**@everyone**\n<@&789>" })]);
    expectDiscordLimits(panel);
    expect(textOf(panel)).not.toContain("@everyone");
    expect(textOf(panel)).not.toContain("<@&789>");
    expect(textOf(panel)).toContain("Other items");
    const empty = renderShopAdminList([]);
    expectDiscordLimits(empty);
    expect(textOf(empty)).toContain("No listings yet");
    expect(textOf(empty)).toContain("Page 1 of 1 · 0 listings");
  });
});

describe("public collection panels", () => {
  it("shows stackable goods as inventory items with quantities and one-copy refund terms", () => {
    const listing = item("sunset", { name: "Raffle Ticket", role_id: null, price: 10, refund_percent: 50 });
    const held = { ...listing, state: "owned", quantity: 4, refundable_quantity: 2, lot_id: "321" };
    expect(categoryForItem(listing)).toBe("other");
    expect(categoryForItem({ ...listing, category: "premium" })).toBe("premium");
    const shop = renderShop({ items: [listing], ids });
    expect(textOf(shop)).toContain("Adds one copy to your inventory");
    expect(componentsOf(shop, ComponentType.Button).find(b => b.custom_id === "test:buy:sunset").label).toBe("Buy 1 · 10 points");
    expect(textOf(renderShopAdminList([listing]))).toContain("Inventory item · Other items");
    const inv = renderInventory({ purchases: [purchase(), held], ids });
    expectDiscordLimits(inv);
    expect(textOf(inv)).toContain("Quantity: **4**");
    expect(textOf(inv)).toContain("2 refundable · Next copy refunds **5 points**");
    const buttons = componentsOf(inv, ComponentType.Button);
    expect(buttons.some(b => b.custom_id === "test:equip:lightning")).toBe(true);
    expect(buttons.some(b => b.custom_id === "test:equip:sunset" || b.custom_id === "test:retry:sunset")).toBe(false);
    expect(refundablePurchases([{ ...held, lot_id: null, refundable_quantity: 0 }])).toEqual([]);
    const picker = renderRefundPicker({ purchases: [held], ids });
    expect(componentsOf(picker, ComponentType.StringSelect)[0].options[0].description).toBe("1 copy · 5 points back · 2 refundable");
    const confirm = renderRefundConfirmation({ purchase: held, ids });
    expect(textOf(confirm)).toContain("removes one copy");
    expect(textOf(confirm)).not.toContain("cosmetic role");
  });

  it("shows wallet balance, worn style, pending delivery, and original refund terms", () => {
    const purchases = [purchase(), purchase("crown", { name: "Crown", role_id: "456", price: 25, refund_percent: 50 }), purchase("sparkle", { state: "pending", price: 10 })];
    const payload = renderInventory({ purchases, balance: 125, equippedRoleIds: new Set(["123"]), displayName: ".dkns", ids, avatarUrl });
    expectDiscordLimits(payload);
    expect(payload.components[0].accent_color).toBe(0xf0ca67);
    expect(textOf(payload)).toContain(".dkns’s inventory");
    expect(textOf(payload)).toContain("Wallet balance: **125 points**");
    expect(textOf(payload)).toContain("**Equipped**");
    expect(textOf(payload)).toContain("**Refund: 12 points**");
    expect(textOf(payload)).toContain("Full cancellation available");
    const buttons = componentsOf(payload, ComponentType.Button);
    expect(buttons.find(button => button.custom_id === "test:unequip:lightning")).toMatchObject({ label: "Unequip", disabled: false, style: ButtonStyle.Secondary });
    expect(buttons.find(button => button.custom_id === "test:retry:sparkle")).toMatchObject({ label: "Retry purchase", disabled: false });
    expect(buttons.find(button => button.custom_id === "test:clear")).toMatchObject({ label: "Hide all styles", disabled: false });
  });

  it("offers independent Unequip controls for multiple worn styles and Equip for the others", () => {
    const purchases = [
      purchase("team-tppc", { role_id: "123" }),
      purchase("sunset", { role_id: "456" }),
      purchase("crown", { role_id: "789" }),
      purchase("pending", { role_id: "111", state: "pending" }),
      purchase("refunding", { role_id: "222", state: "refunding" }),
    ];
    const payload = renderInventory({ purchases, equippedRoleIds: new Set(["123", "456", "111", "222"]), ids });
    expectDiscordLimits(payload);
    const buttons = componentsOf(payload, ComponentType.Button);
    for (const itemId of ["team-tppc", "sunset"]) {
      expect(buttons.find(button => button.custom_id === `test:unequip:${itemId}`))
        .toMatchObject({ label: "Unequip", disabled: false, style: ButtonStyle.Secondary });
    }
    expect(buttons.find(button => button.custom_id === "test:equip:crown"))
      .toMatchObject({ label: "Equip", disabled: false, style: ButtonStyle.Primary });
    expect(buttons.find(button => button.custom_id === "test:retry:pending"))
      .toMatchObject({ label: "Retry purchase", disabled: false });
    expect(buttons.find(button => button.custom_id === "test:equip:refunding"))
      .toMatchObject({ label: "Refund pending", disabled: true });
  });

  it("offers an empty collection path to the shop and disables unavailable actions", () => {
    const payload = renderInventory({ ids });
    expectDiscordLimits(payload);
    expect(textOf(payload)).toContain("Your collection is empty");
    const buttons = componentsOf(payload, ComponentType.Button);
    expect(buttons.find(button => button.custom_id === "test:shop")).toBeDefined();
    expect(buttons.find(button => button.custom_id === "test:clear").disabled).toBe(true);
    expect(buttons.find(button => button.custom_id === "test:refund").disabled).toBe(true);
  });
});

describe("private refund selection and confirmation", () => {
  it("offers only refundable saved receipts and always allows full pending cancellation", () => {
    const purchases = [purchase(), purchase("crown", { price: 25, refund_percent: 50 }), purchase("sparkle", { state: "pending" }), purchase("aurora", { state: "refunding", price: 50, refund_percent: 100 })];
    expect(refundablePurchases(purchases).map(row => row.item_id)).toEqual(["crown", "sparkle", "aurora"]);
    expect(refundAmount(purchases[1])).toBe(12);
    expect(refundAmount(purchases[2])).toBe(10);
    const payload = renderRefundPicker({ purchases, ids });
    expectDiscordLimits(payload);
    expect(textOf(payload)).toContain("Only you can see this panel");
    const select = componentsOf(payload, ComponentType.StringSelect)[0];
    expect(select.custom_id).toBe("test:refund_select");
    expect(select.options.map(option => option.value)).toEqual(["crown", "sparkle", "aurora"]);
    expect(select.options[0].description).toContain("12 points back");
  });

  it("paginates eligible purchases at the select menu's 25-option limit", () => {
    const purchases = Array.from({ length: 31 }, (_, index) => purchase(`item-${index}`, { refund_percent: 100 }));
    const first = renderRefundPicker({ purchases, ids });
    const second = renderRefundPicker({ purchases, ids, page: 1 });
    expectDiscordLimits(first);
    expectDiscordLimits(second);
    expect(componentsOf(first, ComponentType.StringSelect)[0].options).toHaveLength(25);
    expect(componentsOf(second, ComponentType.StringSelect)[0].options).toHaveLength(6);
    expect(textOf(second)).toContain("Page 2 of 2");
  });

  it("clearly shows the saved amount and role removal before an explicit private refund", () => {
    const payload = renderRefundConfirmation({ purchase: purchase("crown", { name: "Crown", price: 25, refund_percent: 50 }), ids });
    expectDiscordLimits(payload);
    expect(textOf(payload)).toContain("You receive **12 points**");
    expect(textOf(payload)).toContain("saved refund policy: **50%**");
    expect(textOf(payload)).toContain("removes <@&123> and this purchase from your collection");
    expect(componentsOf(payload, ComponentType.Button)).toEqual([
      expect.objectContaining({ custom_id: "test:refund_cancel", label: "Cancel" }),
      expect.objectContaining({ custom_id: "test:refund_confirm:crown", label: "Refund 12 points", style: ButtonStyle.Danger }),
    ]);
    const pending = renderRefundConfirmation({ purchase: purchase("sparkle", { state: "pending" }), ids });
    expect(textOf(pending)).toContain("100% refund");
    expect(textOf(pending)).toContain("You receive **10 points**");
  });

  it("disables stale non-refundable confirmations and explains an empty refund list", () => {
    const confirmation = renderRefundConfirmation({ purchase: purchase(), ids });
    const picker = renderRefundPicker({ purchases: [purchase()], ids });
    expectDiscordLimits(confirmation);
    expectDiscordLimits(picker);
    expect(componentsOf(confirmation, ComponentType.Button).find(button => button.custom_id.startsWith("test:refund_confirm:")).disabled).toBe(true);
    expect(textOf(confirmation)).toContain("not refundable");
    expect(textOf(picker)).toContain("no refundable purchases");
    expect(componentsOf(picker, ComponentType.StringSelect)).toEqual([]);
  });
});
