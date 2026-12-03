import { describe, expect, it } from "vitest";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";
import {
  categoryForItem, inventoryPage, refundablePurchases, refundAmount,
  renderInventory, renderRefundConfirmation, renderRefundPicker, renderShop,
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

  it("clamps pages and filters categories while preserving catalogue order", () => {
    const items = Array.from({ length: 13 }, (_, index) => item(`test-${index}`));
    expect(shopPage(items, "all", 0).items).toHaveLength(5);
    expect(shopPage(items, "all", 900)).toMatchObject({ page: 2, pages: 3, total: 13 });
    expect(shopPage(items, "invalid", -1)).toMatchObject({ page: 0, category: "all" });
    expect(shopPage([item(), item("crown")], "premium", 0).items.map(row => row.item_id)).toEqual(["crown"]);
    expect(inventoryPage([], 10)).toEqual({ items: [], page: 0, pages: 1, total: 0 });
  });
});

describe("native public shop panel", () => {
  it("pairs each item and exact points price with its own green Buy button", () => {
    const payload = renderShop({ items: [item(), item("crown", { name: "Crown icon", price: 25 })], ids, avatarUrl });
    expectDiscordLimits(payload);
    expect(payload.components[0].accent_color).toBe(0x7765e8);
    expect(textOf(payload)).toContain("Spectreon’s cosmetic shop");
    expect(textOf(payload)).toContain("**Price: 10 points**");
    expect(textOf(payload)).toContain("**Price: 25 points**");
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
    expect(textOf(payload)).toContain("no styles here yet");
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

describe("private collection panels", () => {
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
    expect(buttons.find(button => button.custom_id === "test:equip:lightning")).toMatchObject({ label: "Equipped", disabled: true });
    expect(buttons.find(button => button.custom_id === "test:retry:sparkle")).toMatchObject({ label: "Retry purchase", disabled: false });
    expect(buttons.find(button => button.custom_id === "test:clear").disabled).toBe(false);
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
